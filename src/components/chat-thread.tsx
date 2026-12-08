"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UserContent } from "ai";
import {
  ClientError,
  SessionFailedError,
  SessionNotActiveError,
  TurnFailedError,
  type ClientSessionState,
  type PrepareSend,
  type SessionStreamEvent,
} from "eve/client";
import {
  activeTurn,
  idle,
  openInteractions,
  type Answer,
  type DeliveryOutcome,
  type SessionView,
} from "eve/events";
import {
  type EveMessage,
  type EveMessagePart,
  useEveAgent,
} from "eve/react";
import { AlertCircleIcon, MessageCircleIcon } from "lucide-react";
import { nanoid } from "nanoid";

import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import {
  PromptInput,
  PromptInputFooter,
  type PromptInputMessage,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputAttachments,
} from "@/components/ai-elements/prompt-input";
import {
  ChatAttachmentButton,
  ChatComposerAttachments,
} from "@/components/chat-composer-attachments";
import {
  ChatSteerQueue,
  type QueuedDelivery,
  type QueuedTurn,
} from "@/components/chat-steer-queue";
import { EveMessageView, type InteractionControls } from "@/components/eve-message";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { formatEveErrorMessage } from "@/eve/error-observability";
import {
  isAmbiguousSessionCreateStatus,
  isSessionEndedRefusal,
  SESSION_CREATE_NOT_ATTEMPTED_CODE,
  UNSUPPORTED_EVE_VERSION_CODE,
} from "@/eve/proxy-contract";
import { EvelandIdentityError } from "@/identity/client";
import {
  CHAT_ATTACHMENT_MAX_FILES,
  CHAT_ATTACHMENT_MAX_FILE_SIZE,
  promptMessageToUserContent,
  toMessageContent,
  userContentText,
} from "@/lib/chat-messages";

/** One outbound turn: a user message, or answers to open interactions. */
type TurnPayload = Parameters<PrepareSend>[0];

type UpdateQueuedTurns = (
  update: (current: QueuedTurn[]) => QueuedTurn[],
) => void;

/**
 * Supported Eve generations use `turnPolicy: "steer"` by default. Dawn uses
 * queue for ordinary turns, including the local FIFO above the composer, and
 * opts into steer only when the user presses that queued message's Steer
 * action. A racing second tab therefore still waits instead of destroying the
 * running turn.
 */
const TURN_POLICY = "queue" as const;

export type ChatThreadSummary = {
  id: string;
  agentConnectionId: string;
  agentName: string;
  title: string;
  status: "active" | "completed" | "failed";
  sessionState: ClientSessionState | null;
  /** A create request for this chat never proved what the Agent did with it. */
  sessionCreateUnconfirmed?: boolean;
  /** A create request holds this chat's claim and has not settled yet. */
  sessionCreateInProgress?: boolean;
  createdAt: string;
  updatedAt: string;
};

/**
 * Where the initial message's session creation stands.
 *
 * - `settled`: the chat has a session, or carries no initial message.
 * - `pending`: an attempt is in flight — this page's own, or the one another
 *   request holds this chat's create claim for — or none has run yet.
 * - `unconfirmed`: an attempt ended without proving what Eve did with it. A
 *   resend risks a second session replaying the same first message, so only
 *   the user may ask for one.
 * - `rejected`: an attempt ended with proof that no session exists, so the
 *   composer is usable again.
 */
type InitialCreateState = "settled" | "pending" | "unconfirmed" | "rejected";

/**
 * How often a thread whose create another request owns re-reads the chat. The
 * winner persists its session at some point inside its own attempt, and no
 * event reaches this page when it does.
 */
const CREATE_WATCH_INTERVAL_MS = 1_000;

type ChatThreadProps = {
  chat: ChatThreadSummary;
  /** The live session's stored events: the prefix its store resumes from. */
  events: SessionStreamEvent[];
  /** Messages of the chat's earlier Eve sessions, rendered above the live ones. */
  historyMessages: EveMessage[];
  pendingUserMessage?: UserContent | null;
  getAccessToken?: () => Promise<string>;
  getCallerToken?: () => Promise<string>;
  respondToAuthenticationChallenge?: (
    header: string | null,
  ) => Promise<string | null>;
  readOnly?: boolean;
  /** Called when a turn completes, so the app can re-read what it changed. */
  onTurnFinished?: () => void;
  /**
   * Called when the server says this chat's state is no longer what the thread
   * was handed — another request owns its session create, or already made it.
   */
  onChatStale?: () => void;
};

export function ChatThread({
  chat,
  events,
  historyMessages,
  pendingUserMessage = null,
  getAccessToken,
  getCallerToken,
  respondToAuthenticationChallenge,
  readOnly = false,
  onTurnFinished,
  onChatStale,
}: ChatThreadProps): React.ReactElement {
  const pendingSentRef = useRef(false);
  const challengeInFlightRef = useRef(false);
  const authenticationAttemptedRef = useRef(false);
  // The draft lives above the session boundary: a re-read that remounts the
  // store below — an adopted session, or one Eve reported gone — must not
  // take the message the user was typing with it.
  const [composerText, setComposerText] = useState("");
  const [queuedTurnState, setQueuedTurnState] = useState<{
    chatId: string | null;
    turns: QueuedTurn[];
  }>({ chatId: null, turns: [] });
  const queuedTurns =
    queuedTurnState.chatId === chat.id ? queuedTurnState.turns : [];
  const updateQueuedTurns = useCallback<UpdateQueuedTurns>(
    (update) => {
      setQueuedTurnState((current) => ({
        chatId: chat.id,
        turns: update(current.chatId === chat.id ? current.turns : []),
      }));
    },
    [chat.id],
  );
  const [authentication, setAuthentication] = useState<{
    revision: number;
    mode: "app" | "caller";
    sourceSessionId: string | null;
    events: SessionStreamEvent[];
    session?: ClientSessionState;
    retryInput?: TurnPayload;
    retryQueuedTurnId?: string;
  }>({
    revision: 0,
    mode: "app",
    sourceSessionId: chat.sessionState?.sessionId ?? null,
    events,
  });

  const handleAuthenticationError = async (
    error: ClientError,
    retryInput: TurnPayload,
    currentEvents: SessionStreamEvent[],
    currentSession: ClientSessionState | undefined,
    queuedTurnId?: string,
  ): Promise<void> => {
    if (
      error.status !== 401 ||
      !respondToAuthenticationChallenge ||
      !getCallerToken ||
      challengeInFlightRef.current ||
      authenticationAttemptedRef.current
    ) {
      return;
    }
    challengeInFlightRef.current = true;
    try {
      const token = await respondToAuthenticationChallenge(
        error.headers["www-authenticate"] ?? null,
      );
      if (!token) return;
      authenticationAttemptedRef.current = true;
      pendingSentRef.current = true;
      setAuthentication((current) => ({
        revision: current.revision + 1,
        mode: "caller",
        sourceSessionId: chat.sessionState?.sessionId ?? null,
        events: currentEvents,
        session: currentSession,
        retryInput,
        retryQueuedTurnId: queuedTurnId,
      }));
    } finally {
      challengeInFlightRef.current = false;
    }
  };

  useEffect(() => {
    setQueuedTurnState({
      chatId: chat.id,
      turns: readQueuedTurns(chat.id),
    });
  }, [chat.id]);

  useEffect(() => {
    if (queuedTurnState.chatId !== chat.id) return;
    writeQueuedTurns(chat.id, queuedTurnState.turns);
  }, [chat.id, queuedTurnState]);

  // The Caller Token survives adopting a session, but the captured events and
  // retry belong to the store that received the challenge. A new server
  // session snapshot must seed its own history, and must not replay
  // a challenged create as a continuation of the session another caller made.
  const useAuthenticationSnapshot =
    authentication.mode === "caller" &&
    authentication.sourceSessionId === (chat.sessionState?.sessionId ?? null);

  return (
    <ChatThreadSession
      // The eve store reads its session once, at mount. A re-read that brings
      // back a session this thread never had — the one a create it lost
      // finally committed — has to reach the store as a fresh mount.
      key={`${authentication.revision}:${chat.sessionState?.sessionId ?? ""}`}
      chat={chat}
      composerText={composerText}
      setComposerText={setComposerText}
      events={useAuthenticationSnapshot ? authentication.events : events}
      historyMessages={historyMessages}
      initialSession={useAuthenticationSnapshot ? authentication.session : undefined}
      pendingUserMessage={pendingUserMessage}
      pendingSentRef={pendingSentRef}
      getAccessToken={
        authentication.mode === "caller" ? getCallerToken : getAccessToken
      }
      getCallerToken={getCallerToken}
      onAuthenticationError={handleAuthenticationError}
      onChatStale={onChatStale}
      onTurnFinished={onTurnFinished}
      queuedTurns={queuedTurns}
      readOnly={readOnly}
      retryInput={useAuthenticationSnapshot ? authentication.retryInput : undefined}
      retryQueuedTurnId={useAuthenticationSnapshot ? authentication.retryQueuedTurnId : undefined}
      updateQueuedTurns={updateQueuedTurns}
    />
  );
}

function ChatThreadSession({
  chat,
  composerText,
  setComposerText,
  events,
  historyMessages,
  initialSession,
  pendingUserMessage,
  pendingSentRef,
  getAccessToken,
  getCallerToken,
  onAuthenticationError,
  onChatStale,
  onTurnFinished,
  queuedTurns,
  readOnly,
  retryInput,
  retryQueuedTurnId,
  updateQueuedTurns,
}: ChatThreadProps & {
  composerText: string;
  setComposerText: React.Dispatch<React.SetStateAction<string>>;
  initialSession?: ClientSessionState;
  pendingSentRef: React.MutableRefObject<boolean>;
  onAuthenticationError(
    error: ClientError,
    retryInput: TurnPayload,
    events: SessionStreamEvent[],
    session: ClientSessionState | undefined,
    queuedTurnId?: string,
  ): Promise<void>;
  queuedTurns: QueuedTurn[];
  retryInput?: TurnPayload;
  retryQueuedTurnId?: string;
  updateQueuedTurns: UpdateQueuedTurns;
}): React.ReactElement {
  const agentRef = useRef<ReturnType<typeof useEveAgent> | null>(null);
  // The parent re-creates this callback on every render, and a watch timer
  // that restarted with it would never reach its own deadline.
  const onChatStaleRef = useRef(onChatStale);
  onChatStaleRef.current = onChatStale;
  const drainQueuedTurnRef = useRef<(() => void) | null>(null);
  const latestInputRef = useRef<TurnPayload | null>(null);
  const retrySentRef = useRef(false);
  const [localError, setLocalError] = useState<string | null>(null);
  // What a create attempt in this page's lifetime settled at. `null` defers to
  // the stored chat, which is all a fresh page load has.
  const [liveInitialCreate, setLiveInitialCreate] = useState<Exclude<
    InitialCreateState,
    "settled"
  > | null>(null);
  // The ref mirrors the drafts so callbacks read the latest value instead of a
  // stale render's.
  const draftsRef = useRef<ReadonlyMap<string, Answer>>(new Map());
  const [drafts, setDraftsState] = useState<ReadonlyMap<string, Answer>>(draftsRef.current);
  const [showPendingUserMessage, setShowPendingUserMessage] = useState(
    Boolean(pendingUserMessage) &&
      !events.some((event) => event.type === "delivery.consumed") &&
      !historyMessages.some((message) => message.role === "user"),
  );
  const queuedTurnsRef = useRef(queuedTurns);
  queuedTurnsRef.current = queuedTurns;
  const activeQueuedTurnIdRef = useRef<string | null>(
    retryQueuedTurnId ??
      queuedTurns.find((turn) => turn.status === "sending")?.id ??
      null,
  );

  // Eve names each accepted delivery; a queued row leaves the queue when the
  // delivery it was sent as is consumed, whatever its text or send order.
  const queuedDeliveriesRef = useRef(new Map<string, string>());
  const reportedSettledTurnsRef = useRef(settledTurnCount(events));
  const consumedDeliveriesRef = useRef(
    new Set(
      events.flatMap((event) =>
        event.type === "delivery.consumed" ? [event.data.deliveryId] : [],
      ),
    ),
  );
  // Deliveries Eve settled without reading, with the reason to show.
  const unreadDeliveriesRef = useRef(
    new Map(events.flatMap((event) => {
      const reason = unreadDeliveryReason(event);
      return reason === undefined || event.type !== "delivery.settled"
        ? []
        : [[event.data.deliveryId, reason] as const];
    })),
  );
  // The queued row whose send has not yet returned Eve's receipt.
  const queuedSendRef = useRef<string | null>(null);
  const reReadEndedSessionRef = useRef<string | null>(null);
  // Set from `onEvent`, so a drain that `onFinish` starts in the same line
  // already sees it.
  const sessionEndedRef = useRef(events.some((event) => event.type === "session.ended"));

  const removeQueuedTurn = useCallback(
    (id: string): void => {
      queuedTurnsRef.current = queuedTurnsRef.current.filter((turn) => turn.id !== id);
      updateQueuedTurns((current) => current.filter((turn) => turn.id !== id));
      if (activeQueuedTurnIdRef.current === id) {
        activeQueuedTurnIdRef.current = null;
      }
    },
    [updateQueuedTurns],
  );

  const failQueuedTurn = useCallback(
    (id: string, error: unknown): void => {
      const message = errorMessage(error);
      updateQueuedTurns((current) =>
        current.map((turn) =>
          turn.id === id
            ? {
                ...turn,
                delivery: undefined,
                dispatchPolicy: undefined,
                error: message,
                status: "failed",
              }
            : turn,
        ),
      );
      if (activeQueuedTurnIdRef.current === id) {
        activeQueuedTurnIdRef.current = null;
      }
    },
    [updateQueuedTurns],
  );

  /**
   * Applies what Eve already said about a delivery to the row it was sent as.
   * Consumption wins over any settle. Returns whether the row is done.
   */
  const reconcileQueuedDelivery = useCallback(
    (id: string, deliveryId: string): boolean => {
      if (consumedDeliveriesRef.current.has(deliveryId)) {
        queuedDeliveriesRef.current.delete(deliveryId);
        removeQueuedTurn(id);
        return true;
      }
      const reason = unreadDeliveriesRef.current.get(deliveryId);
      if (reason === undefined) return false;
      queuedDeliveriesRef.current.delete(deliveryId);
      failQueuedTurn(id, new Error(reason));
      setLocalError(reason);
      return true;
    },
    [failQueuedTurn, removeQueuedTurn],
  );

  const trackQueuedDelivery = useCallback(
    (id: string, delivery: QueuedDelivery): void => {
      if (reconcileQueuedDelivery(id, delivery.deliveryId)) return;
      queuedDeliveriesRef.current.set(delivery.deliveryId, id);
      activeQueuedTurnIdRef.current ??= id;
      updateQueuedTurns((current) =>
        current.map((turn) =>
          turn.id === id && turn.delivery?.deliveryId !== delivery.deliveryId
            ? { ...turn, delivery: { sessionId: delivery.sessionId, deliveryId: delivery.deliveryId } }
            : turn,
        ),
      );
    },
    [reconcileQueuedDelivery, updateQueuedTurns],
  );

  const setDrafts = (next: ReadonlyMap<string, Answer>): void => {
    draftsRef.current = next;
    setDraftsState(next);
  };

  const session = initialSession ?? chat.sessionState ?? undefined;
  const agent = useEveAgent({
    baseUrl: `/api/chats/${chat.id}/agent`,
    auth: getAccessToken ? { bearer: getAccessToken } : undefined,
    initialEvents: events,
    initialSession: session,
    // Catch-up reads what the stored events miss, and tells a session Eve no
    // longer serves from one it does.
    resume: session !== undefined,
    followWhile: followsOpenWork,
    prepareSend(input) {
      latestInputRef.current = input;
      return input;
    },
    onError(error) {
      const current = agentRef.current;
      // Eve took the submission but this deployment cannot report on it, so
      // nothing here may offer to send it again.
      if (acceptedByIncompatibleDeployment(error)) {
        const queuedTurnId = queuedSendRef.current;
        if (queuedTurnId) removeQueuedTurn(queuedTurnId);
        return;
      }
      // A send that failed before this chat holds a session was a create; the
      // store reports it here before the send's promise rejects.
      if (pendingUserMessage && !current?.session) {
        const outcome = initialCreateFromFailure(error);
        if (outcome) setLiveInitialCreate(outcome);
      }
      // A 409 means the chat this thread is looking at is behind the server's:
      // another request owns its create, or has already made the session. The
      // read it asks for is the first of however many the watch below needs.
      // Eve refusing to continue the session this store holds is the same
      // kind of news: the proxy recorded that session as over, and the
      // re-read hands this thread a store with no session, whose next send
      // creates one in its place.
      const retry = latestInputRef.current;
      // Eveland refusing to route to the session any more (its idle TTL
      // passed: 410 `session_expired`) is the same news from the other side,
      // and so is Eve refusing a session another eve version built
      // (`session_stranded`); the proxy recorded the session as over in the
      // same way.
      if (
        sessionEndedByEve(error) ||
        (ClientError.is(error) && error.status === 409 && !current?.session)
      ) {
        // The remount that re-read brings takes the store's failed delivery
        // with it, so the message goes back to the composer, which outlives
        // the store. Attachments do not survive the round trip.
        const text = retry?.message !== undefined ? userContentText(retry.message) : "";
        if (text) setComposerText((draft) => draft || text);
        onChatStaleRef.current?.();
      }
      // A queued row fails only through its own send's rejection: this
      // callback also reports turn and stream errors that say nothing about
      // a row Eve has already accepted.
      const queuedTurnId = queuedSendRef.current ?? undefined;
      if (ClientError.is(error) && current && retry) {
        void onAuthenticationError(
          error,
          retry,
          [...current.events],
          current.session,
          queuedTurnId,
        ).catch((authenticationError: unknown) => {
          setLocalError(errorMessage(authenticationError));
        });
      }
    },
    onEvent(event) {
      if (event.type === "delivery.consumed") {
        setShowPendingUserMessage(false);
        consumedDeliveriesRef.current.add(event.data.deliveryId);
      }
      const reason = unreadDeliveryReason(event);
      if (reason !== undefined && event.type === "delivery.settled") {
        unreadDeliveriesRef.current.set(event.data.deliveryId, reason);
      }
      if (event.type === "delivery.consumed" || event.type === "delivery.settled") {
        const queuedTurnId = queuedDeliveriesRef.current.get(event.data.deliveryId);
        if (queuedTurnId) reconcileQueuedDelivery(queuedTurnId, event.data.deliveryId);
      }
      if (event.type === "session.ended") {
        sessionEndedRef.current = true;
        for (const queuedTurnId of queuedDeliveriesRef.current.values()) {
          failQueuedTurn(queuedTurnId, new Error(UNREAD_DELIVERY_MESSAGE));
        }
        queuedDeliveriesRef.current.clear();
      }
    },
    onFinish(snapshot) {
      reportedSettledTurnsRef.current = settledTurnCount(snapshot.events);
      if (snapshot.error === undefined) {
        // Finishing a turn is the authoritative queue-drain trigger. The
        // idle-state effect below remains useful for restored queues, but its
        // deferred timer can be cancelled by an unrelated parent refresh.
        // Dispatch here before that refresh so a queued message cannot strand
        // every later composer submission behind it.
        drainQueuedTurnRef.current?.();
        onTurnFinished?.();
      }
    },
  });
  agentRef.current = agent;

  const liveSessionId = agent.session?.sessionId;
  const sessionEnded = useMemo(
    () => agent.events.some((event) => event.type === "session.ended"),
    [agent.events],
  );

  // The proxy records the end; one re-read per ended session brings the
  // chat's new status and a store without the session. It waits for the
  // catch-up read, which may be where the end shows up.
  const endedSessionId = sessionEnded ? liveSessionId : undefined;
  useEffect(() => {
    if (!endedSessionId || agent.status === "resuming" || chat.status !== "active") return;
    if (reReadEndedSessionRef.current === endedSessionId) return;
    reReadEndedSessionRef.current = endedSessionId;
    onChatStaleRef.current?.();
  }, [agent.status, chat.status, endedSessionId]);

  // Eve reports only the turns it watched settle live. A turn that settled
  // inside a catch-up read, such as a fast reply to a send, still changes the
  // chat list and frees the queue.
  const settledTurns = useMemo(() => settledTurnCount(agent.events), [agent.events]);
  useEffect(() => {
    if (agent.status === "resuming" || settledTurns <= reportedSettledTurnsRef.current) return;
    reportedSettledTurnsRef.current = settledTurns;
    drainQueuedTurnRef.current?.();
    onTurnFinished?.();
  }, [agent.status, onTurnFinished, settledTurns]);
  // A row restored from storage may name a delivery Eve already accepted; it
  // must wait for that delivery, never be sent a second time.
  useEffect(() => {
    for (const turn of queuedTurns) {
      if (!turn.delivery || queuedDeliveriesRef.current.has(turn.delivery.deliveryId)) continue;
      if (turn.delivery.sessionId === liveSessionId) {
        trackQueuedDelivery(turn.id, turn.delivery);
        if (queuedDeliveriesRef.current.has(turn.delivery.deliveryId)) {
          agentRef.current?.follow(turn.delivery);
        }
      } else if (turn.status === "sending") {
        failQueuedTurn(turn.id, new Error(UNREAD_DELIVERY_MESSAGE));
      }
    }
  }, [failQueuedTurn, liveSessionId, queuedTurns, trackQueuedDelivery]);

  const isResuming = agent.status === "resuming";
  const isBusy = isAgentBusy(agent);
  // A create another request holds the claim for is still running, whatever
  // this page last saw of its own attempt, so it outranks both. Otherwise a
  // stored chat can only say whether its last create is unconfirmed, while an
  // attempt made in this page's lifetime is classified from its failure.
  const createInProgress = Boolean(chat.sessionCreateInProgress) && !agent.session;
  const initialCreate: InitialCreateState =
    !pendingUserMessage || agent.session
      ? "settled"
      : createInProgress
        ? "pending"
        : (liveInitialCreate ??
          (chat.sessionCreateUnconfirmed
            ? "unconfirmed"
            : chat.status === "failed"
              ? "rejected"
              : "pending"));
  const createUnconfirmed = initialCreate === "unconfirmed";
  // Retry is offered for every settled create failure, and while an attempt
  // that left no verdict — a challenge nothing answered — sits in error. Not
  // while another request is still making the create, though: that retry
  // could only collide with it, and the watch below is what ends the wait.
  // An incompatible deployment may have taken the create already, so a retry
  // could start a second session.
  const incompatibleDeployment =
    ClientError.is(agent.error) && agent.error.code === UNSUPPORTED_EVE_VERSION_CODE;
  const canRetryInitialMessage =
    !createInProgress &&
    !incompatibleDeployment &&
    (createUnconfirmed ||
      initialCreate === "rejected" ||
      (initialCreate === "pending" && agent.error !== undefined));
  const composerDisabled =
    readOnly || chat.status === "completed" || isResuming || incompatibleDeployment ||
    initialCreate === "pending" || initialCreate === "unconfirmed";
  const projectedMessages = queuedTurns.some(
    (turn) => turn.status === "sending" || turn.status === "failed",
  )
    ? agent.messages.filter((message) => !message.metadata?.optimistic)
    : agent.messages;
  const visibleMessages = [
    ...historyMessages,
    ...(showPendingUserMessage && pendingUserMessage
      ? [
          pendingUserContentMessage(chat.id, pendingUserMessage),
          ...projectedMessages.filter((message) => !message.metadata?.optimistic),
        ]
      : projectedMessages),
  ];

  const dispatchQueuedTurn = useCallback(
    (id: string, requestedPolicy: "queue" | "steer"): void => {
      if (composerDisabled || activeQueuedTurnIdRef.current) return;
      const turn = queuedTurnsRef.current.find(
        (candidate) => candidate.id === id && candidate.status !== "sending",
      );
      const currentAgent = agentRef.current;
      if (!turn || !currentAgent) return;
      if (currentAgent.status === "resuming") return;
      // A session that ended reads no more messages; the re-read replaces it.
      if (sessionEndedRef.current) return;

      // If the active turn settles in the same frame as the click, Steer
      // degrades to a normal queued turn instead of cancelling nothing.
      const busy = isAgentBusy(currentAgent);
      const dispatchPolicy = requestedPolicy === "steer" && busy ? "steer" : "queue";
      activeQueuedTurnIdRef.current = id;
      queuedSendRef.current = id;
      updateQueuedTurns((current) =>
        current.map((candidate) =>
          candidate.id === id
            ? {
                ...candidate,
                dispatchPolicy,
                error: undefined,
                status: "sending",
              }
            : candidate,
        ),
      );
      setLocalError(null);
      void currentAgent
        .send(toMessageContent(promptMessageToUserContent(turn.message)), {
          turnPolicy: dispatchPolicy,
        })
        .then((delivery) => trackQueuedDelivery(id, delivery))
        .catch((error: unknown) => {
          if (activeQueuedTurnIdRef.current !== id) return;
          failQueuedTurn(id, error);
          setLocalError(errorMessage(error));
        })
        .finally(() => {
          if (queuedSendRef.current === id) queuedSendRef.current = null;
        });
    },
    [composerDisabled, failQueuedTurn, trackQueuedDelivery, updateQueuedTurns],
  );

  const drainQueuedTurn = useCallback(
    (): void => {
      if (composerDisabled || activeQueuedTurnIdRef.current) return;
      const next = queuedTurnsRef.current[0];
      if (!next || next.status !== "queued") return;
      dispatchQueuedTurn(next.id, "queue");
    },
    [composerDisabled, dispatchQueuedTurn],
  );
  drainQueuedTurnRef.current = drainQueuedTurn;

  // Both mount-time sends below are deferred one tick. StrictMode's simulated
  // remount runs this component's cleanup right after its first effects pass;
  // that cleanup detaches the eve store, aborting a turn already in flight,
  // and the sent-once ref would then swallow the message for good. A timer
  // scheduled in the first pass is cleared by that same cleanup before it can
  // send, so only the surviving pass sends — after the abort window has
  // closed. A real unmount clears the timer the same way.
  useEffect(() => {
    if (!retryInput || retrySentRef.current || agent.status !== "idle") {
      return;
    }
    const timer = setTimeout(() => {
      if (agentRef.current?.status !== "idle") return;
      retrySentRef.current = true;
      setLocalError(null);
      if (retryQueuedTurnId) {
        activeQueuedTurnIdRef.current = retryQueuedTurnId;
        queuedSendRef.current = retryQueuedTurnId;
        updateQueuedTurns((current) =>
          current.map((turn) =>
            turn.id === retryQueuedTurnId
              ? { ...turn, error: undefined, status: "sending" }
              : turn,
          ),
        );
      }
      void sendTurn(agent, retryInput)
        .then((delivery) => {
          if (retryQueuedTurnId) trackQueuedDelivery(retryQueuedTurnId, delivery);
        })
        .catch((error: unknown) => {
          retrySentRef.current = false;
          if (retryQueuedTurnId) {
            failQueuedTurn(retryQueuedTurnId, error);
          }
          setLocalError(errorMessage(error));
        })
        .finally(() => {
          if (queuedSendRef.current === retryQueuedTurnId) queuedSendRef.current = null;
        });
    }, 0);
    return () => clearTimeout(timer);
  }, [
    agent,
    failQueuedTurn,
    retryInput,
    retryQueuedTurnId,
    trackQueuedDelivery,
    updateQueuedTurns,
  ]);

  // Watching, not asking once: the request that holds the claim persists its
  // session at some point inside its own attempt, and nothing tells this page
  // when. Each re-read that still finds the claim held schedules the next, so
  // the watch ends with the claim — on a session to adopt, or on a mark only
  // the user can settle.
  useEffect(() => {
    if (!createInProgress) return;
    const timer = setTimeout(() => onChatStaleRef.current?.(), CREATE_WATCH_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [chat, createInProgress]);

  // Only a create whose outcome is still open may be sent without the user
  // asking: an unconfirmed one could duplicate a session Eve already runs, a
  // rejected one belongs to the composer, and one another request is still
  // making is not this page's to repeat.
  useEffect(() => {
    if (
      readOnly ||
      retryInput ||
      !pendingUserMessage ||
      createInProgress ||
      initialCreate !== "pending" ||
      pendingSentRef.current ||
      agent.status !== "idle"
    ) {
      return;
    }
    const timer = setTimeout(() => {
      if (agentRef.current?.status !== "idle") return;
      pendingSentRef.current = true;
      setLocalError(null);
      void agent
        .send(toMessageContent(pendingUserMessage), { turnPolicy: TURN_POLICY }).catch((error: unknown) => {
        pendingSentRef.current = false;
        setLocalError(errorMessage(error));
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [
    agent,
    createInProgress,
    initialCreate,
    pendingUserMessage,
    readOnly,
    retryInput,
    pendingSentRef,
  ]);

  useEffect(() => {
    if (
      composerDisabled ||
      sessionEnded ||
      (retryInput && !retrySentRef.current) ||
      (pendingUserMessage && !pendingSentRef.current) ||
      isBusy ||
      activeQueuedTurnIdRef.current
    ) {
      return;
    }
    const next = queuedTurns[0];
    if (!next || next.status !== "queued") return;

    const timer = setTimeout(() => {
      const current = agentRef.current;
      if (!current || current.status === "resuming" || isAgentBusy(current)) {
        return;
      }
      drainQueuedTurn();
    }, 0);
    return () => clearTimeout(timer);
  }, [
    agent.status,
    composerDisabled,
    drainQueuedTurn,
    isBusy,
    pendingSentRef,
    pendingUserMessage,
    queuedTurns,
    retryInput,
    sessionEnded,
  ]);

  const handleSubmit = async (message: PromptInputMessage): Promise<void> => {
    const text = message.text.trim();
    if ((text.length === 0 && message.files.length === 0) || composerDisabled) {
      return;
    }

    if (isBusy || queuedTurnsRef.current.length > 0) {
      updateQueuedTurns((current) => [
        ...current,
        {
          id: nanoid(),
          message: { files: message.files, text },
          status: "queued",
        },
      ]);
      setComposerText("");
      return;
    }

    setLocalError(null);
    setComposerText("");
    try {
      await agent.send(toMessageContent(promptMessageToUserContent(message)), {
        turnPolicy: TURN_POLICY,
      });
    } catch (error) {
      setComposerText((current) => current || message.text);
      setLocalError(errorMessage(error));
      throw error;
    }
  };

  /**
   * A turn's open interactions are answered together, in one delivery, so a
   * turn that asked several questions reaches the model with every answer at
   * once. Answers are held as drafts until each open interaction of the turn
   * has one; a send that fails keeps them.
   */
  const handleAnswer = async (answer: Answer): Promise<void> => {
    const current = agentRef.current;
    if (!current) return;
    const open = openInteractions(current.view);
    const target = open.find(
      (interaction) => interaction.interactionId === answer.interactionId,
    );
    if (!target || target.answer) return;

    const nextDrafts = new Map(draftsRef.current).set(answer.interactionId, answer);
    setDrafts(nextDrafts);
    const batch = open.filter(
      (interaction) =>
        interaction.turnId === target.turnId &&
        interaction.request.kind !== "sign-in" &&
        !interaction.answer,
    );
    const answers = batch.flatMap((interaction) => {
      const draft = nextDrafts.get(interaction.interactionId);
      return draft ? [draft] : [];
    });
    if (answers.length < batch.length) return;

    setLocalError(null);
    try {
      await current.respond(answers);
      const answered = new Set(batch.map((interaction) => interaction.interactionId));
      setDrafts(new Map([...draftsRef.current].filter(([id]) => !answered.has(id))));
    } catch (error) {
      setLocalError(errorMessage(error));
    }
  };

  const interactionControls: InteractionControls = {
    canRespond: !composerDisabled,
    drafts,
    respond: handleAnswer,
  };

  /**
   * Eve's durable `cancel()` waits for the in-flight turn to start, POSTs
   * `{ turnId }` to this chat's proxy, and keeps the stream attached until the
   * turn settles, so the proxy still persists the cancellation.
   */
  const handleStop = (): void => {
    void agent.cancel().catch((error: unknown) => {
      // The turn keeps running when the cancel never reached Eve, so this
      // failure is worth surfacing.
      setLocalError(errorMessage(error));
    });
  };

  /**
   * Resends the initial message on the user's word. The proxy keeps naming the
   * same create operation, so an Agent that already committed one answers with
   * that session instead of starting a second.
   */
  const handleRetryPendingMessage = (): void => {
    const current = agentRef.current;
    if (!pendingUserMessage || !current || current.status !== "idle" || !canRetryInitialMessage) {
      return;
    }
    pendingSentRef.current = true;
    setLiveInitialCreate("pending");
    setLocalError(null);
    void current
      .send(toMessageContent(pendingUserMessage), { turnPolicy: TURN_POLICY })
      .catch((error: unknown) => {
        pendingSentRef.current = false;
        setLocalError(errorMessage(error));
      });
  };

  const displayedError =
    localError ??
    (agent.error
      ? formatEveErrorMessage(agent.error.message, recordedErrorId(agent.error))
      : createUnconfirmed
        ? "The previous session creation result could not be confirmed."
        : initialCreate === "rejected"
          // A stored refusal: the message is still shown, still unsent, and
          // the only way it goes anywhere is the retry beside this.
          ? "The Agent did not accept this message."
          : null);

  return (
    <TooltipProvider>
      <section className="flex h-full min-h-0 flex-col bg-background">
        <Conversation className="min-h-0 flex-1">
          <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-8 sm:px-6">
            {visibleMessages.length === 0 ? (
              <ConversationEmptyState
                description={`Send a message to ${chat.agentName}.`}
                icon={<MessageCircleIcon className="size-6" />}
                title="Start this conversation"
              />
            ) : (
              visibleMessages.map((message, index) => (
                <EveMessageView
                  interactions={
                    index < historyMessages.length ? EARLIER_SESSION_CONTROLS : interactionControls
                  }
                  isStreaming={
                    message.metadata?.status === "streaming" &&
                    index === visibleMessages.length - 1
                  }
                  key={message.id}
                  message={message}
                />
              ))
            )}
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>

        <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-5 sm:px-6">
          {displayedError ? (
            <div className="mb-2 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm">
              <AlertCircleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
              <p className="min-w-0 flex-1" role="alert">{displayedError}</p>
              {canRetryInitialMessage ? (
                <Button
                  disabled={isBusy || isResuming}
                  onClick={handleRetryPendingMessage}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Retry message
                </Button>
              ) : null}
            </div>
          ) : null}
          <PromptInput
            className="rounded-xl bg-background/90 shadow-sm backdrop-blur-sm"
            maxFileSize={CHAT_ATTACHMENT_MAX_FILE_SIZE}
            maxFiles={CHAT_ATTACHMENT_MAX_FILES}
            multiple
            onError={(error) => setLocalError(error.message)}
            onSubmit={handleSubmit}
          >
            <ChatSteerQueue
              dispatchBlocked={
                composerDisabled ||
                queuedTurns.some((turn) => turn.status === "sending")
              }
              onDelete={removeQueuedTurn}
              onDispatch={(id) => dispatchQueuedTurn(id, "steer")}
              turns={queuedTurns}
            />
            <ChatComposerAttachments />
            <PromptInputTextarea
              aria-label="Message"
              disabled={composerDisabled}
              onChange={(event) => setComposerText(event.currentTarget.value)}
              placeholder={
                readOnly
                  ? "This Agent is currently unavailable"
                  : composerPlaceholder(chat.status)
              }
              value={composerText}
            />
            <PromptInputFooter>
              <PromptInputTools>
                <ChatAttachmentButton disabled={composerDisabled} />
              </PromptInputTools>
              <ChatComposerAction
                composerDisabled={composerDisabled}
                composerText={composerText}
                hasError={agent.error !== undefined}
                isBusy={isBusy}
                isStreaming={visibleMessages.at(-1)?.metadata?.status === "streaming"}
                onStop={handleStop}
              />
            </PromptInputFooter>
          </PromptInput>
        </div>
      </section>
    </TooltipProvider>
  );
}

function ChatComposerAction({
  composerDisabled,
  composerText,
  hasError,
  isBusy,
  isStreaming,
  onStop,
}: {
  composerDisabled: boolean;
  composerText: string;
  hasError: boolean;
  isBusy: boolean;
  isStreaming: boolean;
  onStop: () => void;
}): React.ReactElement {
  const attachments = usePromptInputAttachments();
  const hasDraft = composerText.trim().length > 0 || attachments.files.length > 0;
  const action = isBusy ? (hasDraft ? "queue" : "stop") : "send";
  const status =
    action === "stop"
      ? isStreaming
        ? "streaming"
        : "submitted"
      : hasError
        ? "error"
        : "ready";

  return (
    <PromptInputSubmit
      aria-label={
        action === "stop"
          ? "Stop generating"
          : action === "queue"
            ? "Queue message"
            : "Send message"
      }
      disabled={composerDisabled && action !== "stop"}
      onStop={onStop}
      status={status}
    />
  );
}

/**
 * Replays one captured turn. The payload the hook handed to `prepareSend`
 * decides whether `send(message)` or `respond(answers)` re-issues it.
 */
async function sendTurn(agent: EveAgent, input: TurnPayload): Promise<QueuedDelivery> {
  if (input.answers !== undefined) {
    const { answers, ...options } = input;
    return agent.respond(answers, options);
  }
  const { message, ...options } = input;
  return agent.send(message, { ...options, turnPolicy: TURN_POLICY });
}

type EveAgent = ReturnType<typeof useEveAgent>;

const UNREAD_DELIVERY_MESSAGE = "The session ended before the Agent read this message.";

function settledTurnCount(events: readonly SessionStreamEvent[]): number {
  return events.reduce((count, event) => (event.type === "turn.settled" ? count + 1 : count), 0);
}

const UNCONFIRMED_SEND_MESSAGE =
  "The page closed before the Agent confirmed this message. Check the chat before sending it again.";

/** Outcomes that end a delivery no turn consumed, with the reason shown for each. */
const UNREAD_DELIVERY_REASONS: Partial<Record<DeliveryOutcome, string>> = {
  failed: "The Agent did not accept this message.",
  ignored: "The Agent did not read this message.",
  refused: "The Agent did not accept this message.",
};

function unreadDeliveryReason(event: SessionStreamEvent): string | undefined {
  if (event.type !== "delivery.settled") return undefined;
  const fallback = UNREAD_DELIVERY_REASONS[event.data.outcome];
  return fallback === undefined ? undefined : (event.data.reason ?? fallback);
}

/** An earlier session is over: its open interactions can no longer be answered. */
const EARLIER_SESSION_CONTROLS: InteractionControls = {
  canRespond: false,
  drafts: new Map(),
  respond: () => undefined,
  sessionOver: true,
};

/** A turn paused on an interaction is idle to Eve: a plain message goes straight to it. */
function isAgentBusy(agent: EveAgent): boolean {
  return agent.status === "busy";
}

/**
 * Keeps the stream open while the session has work in progress or an open
 * turn, so an idle chat holds no connection.
 */
function followsOpenWork(view: SessionView): boolean {
  return !idle(view) || activeTurn(view) !== undefined;
}

/**
 * Eve refused the session this store holds: it is over, and the proxy has
 * recorded it so. `409 session_not_active` reaches the client as its own
 * error class rather than a `ClientError`.
 */
function acceptedByIncompatibleDeployment(error: unknown): boolean {
  return ClientError.is(error) && error.code === UNSUPPORTED_EVE_VERSION_CODE && error.status === 409;
}

function sessionEndedByEve(error: unknown): boolean {
  if (SessionNotActiveError.is(error)) return error.code === "session_not_active";
  return ClientError.is(error) && isSessionEndedRefusal(error.status, error.code);
}

function recordedErrorId(error: Error): string | undefined {
  return TurnFailedError.is(error) || SessionFailedError.is(error) ? error.info.id : undefined;
}

function pendingUserContentMessage(
  chatId: string,
  content: UserContent,
): EveMessage {
  const parts: EveMessagePart[] =
    typeof content === "string"
      ? [{ state: "done", text: content, type: "text" }]
      : content.flatMap((part): EveMessagePart[] => {
          if (part.type === "text") {
            return [{ state: "done", text: part.text, type: "text" }];
          }
          if (part.type === "file") {
            return [
              {
                filename: part.filename,
                mediaType: part.mediaType,
                type: "file",
                url: typeof part.data === "string" ? part.data : undefined,
              },
            ];
          }
          return [];
        });

  return {
    id: `pending:${chatId}:user`,
    metadata: { optimistic: true, status: "submitted" },
    parts,
    role: "user",
  };
}

function queuedTurnsStorageKey(chatId: string): string {
  return `dawn:queued-turns:${chatId}`;
}

function readQueuedTurns(chatId: string): QueuedTurn[] {
  if (typeof window === "undefined") return [];
  try {
    const value = JSON.parse(
      window.sessionStorage.getItem(queuedTurnsStorageKey(chatId)) ?? "[]",
    ) as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((candidate): QueuedTurn[] => {
      if (
        typeof candidate !== "object" ||
        candidate === null ||
        !("id" in candidate) ||
        typeof candidate.id !== "string" ||
        !("message" in candidate) ||
        typeof candidate.message !== "object" ||
        candidate.message === null ||
        !("text" in candidate.message) ||
        typeof candidate.message.text !== "string" ||
        !("files" in candidate.message) ||
        !Array.isArray(candidate.message.files) ||
        !candidate.message.files.every(isStoredFilePart)
      ) {
        return [];
      }
      const failed = "status" in candidate && candidate.status === "failed";
      const delivery =
        !failed && "delivery" in candidate ? storedDelivery(candidate.delivery) : undefined;
      return [
        {
          id: candidate.id,
          message: {
            files: candidate.message.files,
            text: candidate.message.text,
          },
          status: failed ? "failed" : delivery ? "sending" : "queued",
          ...(delivery ? { delivery } : {}),
          error:
            failed && "error" in candidate && typeof candidate.error === "string"
              ? candidate.error
              : undefined,
        },
      ];
    });
  } catch {
    return [];
  }
}

function storedDelivery(value: unknown): QueuedDelivery | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { sessionId, deliveryId } = value as Record<string, unknown>;
  return typeof sessionId === "string" && typeof deliveryId === "string"
    ? { sessionId, deliveryId }
    : undefined;
}

function isStoredFilePart(value: unknown): value is PromptInputMessage["files"][number] {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "file" &&
    "url" in value &&
    typeof value.url === "string"
  );
}

function writeQueuedTurns(chatId: string, turns: QueuedTurn[]): void {
  if (typeof window === "undefined") return;
  try {
    const key = queuedTurnsStorageKey(chatId);
    if (turns.length === 0) {
      window.sessionStorage.removeItem(key);
      return;
    }
    window.sessionStorage.setItem(
      key,
      JSON.stringify(
        // A send without Eve's receipt may still have reached Eve, so a
        // reload must not send it again on its own.
        turns.map(({ dispatchPolicy: _dispatchPolicy, ...turn }) =>
          turn.status === "sending" && !turn.delivery
            ? { ...turn, error: UNCONFIRMED_SEND_MESSAGE, status: "failed" }
            : turn,
        ),
      ),
    );
  } catch {
    // A large data-URL attachment may exceed the browser's storage quota. The
    // in-memory queue remains fully functional for the current page lifetime.
  }
}

/**
 * What a failed create proves, or `null` when the failure carries no verdict
 * on it. A 401 is an Eveland challenge this thread answers by retrying with a
 * Caller Token, and only that retry settles the create. A 409 means another
 * request owns this chat's create — its outcome, not this one's, decides.
 *
 * Otherwise, a refusal the Agent issued itself rules a session out, while a
 * 5xx, a request timeout, or a transport failure with no status at all can
 * each follow a workflow Eve has already persisted.
 */
function initialCreateFromFailure(
  error: unknown,
): "unconfirmed" | "rejected" | null {
  // An identity failure happens while the request's headers are still being
  // resolved, before anything leaves the browser: no verdict, and no reason
  // to lock the composer behind one.
  if (error instanceof EvelandIdentityError) return null;
  if (!ClientError.is(error)) return "unconfirmed";
  if (error.code === SESSION_CREATE_NOT_ATTEMPTED_CODE) return "rejected";
  if (error.status === 401 || error.status === 409) return null;
  return isAmbiguousSessionCreateStatus(error.status) ? "unconfirmed" : "rejected";
}

function composerPlaceholder(status: ChatThreadSummary["status"]): string {
  if (status === "completed") {
    return "This chat is completed";
  }
  if (status === "failed") {
    return "Try sending your message again";
  }
  return "Message this agent…";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unable to continue.";
}
