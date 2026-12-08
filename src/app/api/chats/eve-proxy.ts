import { createHash } from "node:crypto";

import type { SessionStreamEvent } from "eve/client";

import { resolveAppBrowserSession } from "@/app-session";
import {
  createRepository,
  type Chat,
  type Repository,
  type SessionCreateClaim,
  type SessionState,
} from "@/db/repository";
import { getDbClient } from "@/db/provider";
import { createEveClientForConnection } from "@/eve/client";
import { formatEveErrorMessage, readEveErrorId } from "@/eve/error-observability";
import {
  isAmbiguousSessionCreateStatus,
  isSessionEndedRefusal,
  SESSION_CREATE_NOT_ATTEMPTED_CODE,
  UNSUPPORTED_EVE_VERSION_CODE,
} from "@/eve/proxy-contract";
import {
  buildSessionHandoff,
  stripSessionHandoff,
  withSessionHandoff,
} from "@/eve/session-handoff";
import {
  eventsOfCommit,
  EVE_STREAM_VERSION,
  isStoredLine,
  parseStreamRecord,
} from "@/eve/stream-lines";
import {
  CallerTokenError,
  callerTokenErrorResponse,
  getCallerTokenVerifier,
} from "@/identity/server";
import { resolveEvelandConfig } from "@/identity/config";

const NDJSON_CONTENT_TYPE = "application/x-ndjson; charset=utf-8";
const SESSION_NOT_ACTIVE_RETRY_DELAYS_MS = [250, 500, 1_000] as const;
/**
 * How long a stream Eve does not find is asked for again before the session
 * counts as gone, with the backoff Eve's own client uses. A session can be
 * briefly unknown to the route serving it right after it is created.
 */
const STREAM_NOT_FOUND_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;
/** Query parameters of Eve's stream route the browser's client may send. */
const FORWARDED_STREAM_PARAMS = ["startIndex", "includeTailIndex", "follow"] as const;
/** Response headers of Eve's stream route the browser's client reads. */
const FORWARDED_STREAM_HEADERS = [
  "x-eve-session-id",
  "x-eve-stream-format",
  "x-eve-stream-tail-index",
] as const;

/**
 * How long one create attempt may take before Dawn abandons it. Eve waits on
 * the Agent's command hook for 30s, so a real attempt answers inside this;
 * past it, nothing is learned by waiting longer.
 */
const DEFAULT_CREATE_ATTEMPT_TIMEOUT_MS = 45_000;

/** Eve's exact refusal to accept an operation from the principal it resolved. */
const OPERATION_ID_PRINCIPAL_REFUSAL = "operationid requires an authenticated principal";

function createAttemptTimeoutMs(): number {
  const configured = Number(process.env.EVE_CREATE_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_CREATE_ATTEMPT_TIMEOUT_MS;
}

/**
 * How long this process asks to hold a claim. The attempt it guards is
 * abandoned at half of it, so the two windows cannot overlap and no attempt
 * outlives its own claim. The lease is stored as a deadline rather than read
 * back as an age, so a process configured for a longer attempt is not judged
 * dead by one configured for a shorter one.
 */
function createClaimLeaseMs(): number {
  return createAttemptTimeoutMs() * 2;
}

type ProxyContext = {
  chat: Chat;
  repository: Repository;
  client: ReturnType<typeof createEveClientForConnection>;
  /**
   * Present when a credential Dawn holds could authenticate a principal for
   * this connection, which is the condition Eve requires before it will
   * honour an `operationId` at all.
   */
  sessionCreateOperationId?: string;
};

export async function proxyCreateEveSession(request: Request, chatId: string): Promise<Response> {
  const resolved = await resolveProxyContext(request, chatId);
  if (resolved instanceof Response) {
    return resolved;
  }

  if (resolved.chat.status === "completed") {
    return errorResponse("Chat is completed", 409);
  }
  // A stored session is replaceable only once Eve itself has said it is over:
  // its stream reported the end, or it answered a request naming the session
  // with "no longer active" or "not found". A `failed` status alone does
  // not: a turn that failed on the transport leaves the session it failed on
  // running, and a second one would run beside it.
  const storedSessionId = resolved.chat.sessionState?.sessionId;
  if (storedSessionId) {
    let ended: boolean;
    try {
      ended =
        resolved.chat.sessionEndedAt !== null ||
        (await resolved.repository.hasSessionEnded(resolved.chat.id, storedSessionId));
    } catch (error) {
      return createNotAttemptedResponse(resolved.chat.id, error);
    }
    if (!ended) {
      return errorResponse("Chat already has an Eve session", 409);
    }
  }

  return proxyTurnRequest(request, resolved, undefined, storedSessionId);
}

export async function proxyContinueEveSession(
  request: Request,
  chatId: string,
  sessionId: string,
): Promise<Response> {
  const resolved = await resolveProxyContext(request, chatId);
  if (resolved instanceof Response) {
    return resolved;
  }

  if (resolved.chat.status === "completed") {
    return errorResponse("Chat is completed", 409);
  }
  if (resolved.chat.sessionState?.sessionId !== sessionId) {
    return errorResponse("Eve session does not belong to this chat", 409);
  }

  return proxyTurnRequest(request, resolved, sessionId);
}

export async function proxyCancelEveTurn(
  request: Request,
  chatId: string,
  sessionId: string,
): Promise<Response> {
  const resolved = await resolveProxyContext(request, chatId);
  if (resolved instanceof Response) {
    return resolved;
  }
  if (resolved.chat.sessionState?.sessionId !== sessionId) {
    return errorResponse("Eve session does not belong to this chat", 409);
  }

  const input = await readOptionalObjectBody(request);
  if (input instanceof Response) {
    return input;
  }
  const turnId = stringValue(input.turnId);

  let remote: Response;
  try {
    remote = await resolved.client.fetch(
      `/eve/v1/session/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(turnId ? { turnId } : {}),
        signal: request.signal,
      },
    );
  } catch (error) {
    console.error("Unable to cancel the Eve turn", {
      chatId,
      sessionId,
      ...eveFailureDetails(error),
    });
    return errorResponse("Unable to cancel the Eve turn", 502);
  }
  if (!remote.ok) {
    return forwardErrorResponse(remote, chatId);
  }
  return new Response(await remote.text(), {
    status: remote.status,
    headers: {
      "cache-control": "no-store",
      "content-type": remote.headers.get("content-type") ?? "application/json; charset=utf-8",
    },
  });
}

export async function proxyEveSessionStream(
  request: Request,
  chatId: string,
  sessionId: string,
): Promise<Response> {
  const resolved = await resolveProxyContext(request, chatId);
  if (resolved instanceof Response) {
    return resolved;
  }

  const session = resolved.chat.sessionState;
  if (session?.sessionId !== sessionId) {
    return errorResponse("Eve session does not belong to this chat", 409);
  }

  const requestUrl = new URL(request.url);
  const startIndex = parseStartIndex(requestUrl.searchParams.get("startIndex"));
  if (startIndex === null) {
    return errorResponse("Invalid stream startIndex", 400);
  }
  const query = new URLSearchParams();
  for (const name of FORWARDED_STREAM_PARAMS) {
    const value = requestUrl.searchParams.get(name);
    if (value !== null) query.set(name, value);
  }
  const path = `/eve/v1/session/${encodeURIComponent(sessionId)}/stream${
    query.size > 0 ? `?${query}` : ""
  }`;

  let upstream: Response;
  try {
    upstream = await openUpstreamStream(resolved, path, request.signal);
  } catch (error) {
    console.error("Unable to open the Eve session stream", {
      chatId,
      sessionId,
      ...eveFailureDetails(error),
    });
    return errorResponse("Unable to reach Eve agent", 502);
  }

  if (!upstream.ok) {
    const code = await readErrorCode(upstream);
    if (upstream.status === 404 || isSessionEndedRefusal(upstream.status, code)) {
      await resolved.repository
        .markSessionEnded(resolved.chat.id, sessionId)
        .catch((markError: unknown) => {
          console.error(`Failed to record the ended session for ${chatId}:`, markError);
        });
    }
    if (upstream.status === 404) {
      // Asked again past the window a new session can be unknown in: the
      // session is gone. Answered the way Eve answers a stream whose history
      // expired, so the browser's client stops retrying and asks for the
      // re-read that drops it.
      return Response.json(
        { code: "session_expired", error: "Session not found.", ok: false },
        { status: 410, headers: { "cache-control": "no-store" } },
      );
    }
    return forwardErrorResponse(upstream, chatId);
  }

  const streamVersion = upstream.headers.get("x-eve-stream-version");
  if (streamVersion !== EVE_STREAM_VERSION || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    console.error("The Eve agent sent an unsupported session stream", {
      chatId,
      sessionId,
      streamVersion,
    });
    // Not retryable for Eve's client, and not a session that is over: the
    // same session reads again once its Agent runs a supported eve.
    return Response.json(
      {
        code: UNSUPPORTED_EVE_VERSION_CODE,
        error: "This Agent runs an eve version before 1.0. Upgrade its deployment to eve 1.0 or newer to continue this chat.",
      },
      { status: 422, headers: { "cache-control": "no-store" } },
    );
  }

  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": NDJSON_CONTENT_TYPE,
    "x-eve-stream-version": EVE_STREAM_VERSION,
  });
  for (const name of FORWARDED_STREAM_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  return new Response(
    createPersistedLineStream({
      body: upstream.body,
      chat: resolved.chat,
      repository: resolved.repository,
      sessionId,
      signal: request.signal,
      startIndex,
    }),
    { status: 200, headers },
  );
}

async function openUpstreamStream(
  context: ProxyContext,
  path: string,
  signal: AbortSignal,
): Promise<Response> {
  for (let retryIndex = 0; ; retryIndex += 1) {
    const response = await context.client.fetch(path, { cache: "no-store", signal });
    const retryDelay = STREAM_NOT_FOUND_RETRY_DELAYS_MS[retryIndex];
    if (response.status !== 404 || retryDelay === undefined) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    await waitForSessionRetry(retryDelay, signal);
  }
}

async function proxyTurnRequest(
  request: Request,
  context: ProxyContext,
  sessionId?: string,
  replaceSessionId?: string,
): Promise<Response> {
  const input = await readObjectBody(request);
  if (input instanceof Response) {
    return input;
  }

  const body = { ...input };
  // The browser never names the operation: a caller-chosen id could make one
  // chat's create adopt the session another chat committed.
  delete body.operationId;
  if (sessionId !== undefined) {
    return forwardTurn(request, context, sessionId, body);
  }

  // A replacement session starts from the chat's stored conversation: Eve
  // cannot seed durable history from outside, so it rides in the first
  // message and the stream tap strips it from the echo (see session-handoff).
  if (replaceSessionId !== undefined && body.message !== undefined) {
    const handoff = buildSessionHandoff(await context.repository.listEvents(context.chat.id));
    if (handoff) {
      body.message = withSessionHandoff(body.message as never, handoff);
      console.info("Starting a replacement Eve session with a conversation handoff", {
        chatId: context.chat.id,
        previousSessionId: replaceSessionId,
        handoffChars: handoff.length,
      });
    }
  }

  if (context.sessionCreateOperationId) {
    body.operationId = context.sessionCreateOperationId;
  }
  // Eve persists the workflow before it waits for the command hook, so a
  // create that never answers — the 30s wait elapsing into a 500, a dropped
  // connection, this handler dying — can still leave a session that runs
  // later. Resolving the chat, finding it has no session, and recording the
  // attempt are separate reads, so two requests could each pass that check
  // against a stale row and both cross a boundary neither can take back. The
  // claim collapses the check and the mark into one conditional write.
  let claim: SessionCreateClaim | null;
  try {
    claim = await context.repository.claimSessionCreate(
      context.chat.id,
      createClaimLeaseMs(),
      replaceSessionId,
    );
  } catch (error) {
    // Nothing reached the Agent, and no mark was written: the browser may
    // treat this like any refusal rather than lock the composer behind it.
    return createNotAttemptedResponse(context.chat.id, error);
  }
  if (!claim) {
    return errorResponse("A session create for this chat is already in progress", 409);
  }

  const settlement = { settled: false };
  try {
    // The attempt is bounded so it cannot still be running when its claim
    // becomes takeable. Both attempts of an operation-id fallback share this
    // deadline, and the caller going away still ends it early.
    return await forwardTurn(
      request,
      context,
      undefined,
      body,
      AbortSignal.any([request.signal, AbortSignal.timeout(createAttemptTimeoutMs())]),
      { ...claim, settlement },
    );
  } finally {
    // Every outcome `forwardTurn` reaches releases the claim in the write that
    // records it. This covers the request dying on the way there — a throw
    // before any outcome — and only while this request still holds the claim:
    // the unconfirmed mark it left is for proof to clear, and a claim that
    // has already passed to another request is not this one's to drop.
    if (!settlement.settled) {
      await context.repository
        .releaseSessionCreateClaim(context.chat.id, claim.token)
        .catch((error: unknown) => {
          console.error(`Failed to release the create claim for ${context.chat.id}:`, error);
        });
    }
  }
}

/**
 * The claim a create runs under, plus whether it has been settled: every
 * outcome writes and releases in one statement, and this is how the request's
 * own `finally` knows there is nothing left for it to release.
 */
type HeldCreateClaim = SessionCreateClaim & {
  settlement: { settled: boolean };
};

function createNotAttemptedResponse(chatId: string, error: unknown): Response {
  console.error(`Unable to record a session create for ${chatId}:`, error);
  return Response.json(
    {
      code: SESSION_CREATE_NOT_ATTEMPTED_CODE,
      error: "Unable to start the Eve session right now",
    },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

async function forwardTurn(
  request: Request,
  context: ProxyContext,
  sessionId: string | undefined,
  body: Record<string, unknown>,
  signal: AbortSignal = request.signal,
  claim?: HeldCreateClaim,
): Promise<Response> {
  const isCreate = sessionId === undefined;
  const currentSession = context.chat.sessionState;
  // A create's failure is only this request's to record while it still holds
  // the claim. A successor that already committed a session must not be left
  // reading as failed, and a continuation owns no claim to check.
  //
  // Proof that the Agent created nothing — a refusal it issued itself —
  // clears the unconfirmed mark only when this attempt set it. A mark left by
  // an earlier, unanswered attempt is about that attempt, and a refusal of
  // the retry says nothing about what the first request may have started.
  const recordFailure = async (options: { refused?: boolean } = {}): Promise<void> => {
    if (claim) {
      await context.repository.failSessionCreate(context.chat.id, claim.token, {
        clearUnconfirmed: Boolean(options.refused) && !claim.inheritedUnconfirmed,
      });
      claim.settlement.settled = true;
      return;
    }
    if (sessionId !== undefined) {
      await context.repository.markSessionTurnFailed(context.chat.id, sessionId);
    }
  };

  const logUnreachable = (error: unknown): void => {
    console.error("Unable to reach the Eve agent", {
      chatId: context.chat.id,
      ...(sessionId ? { sessionId } : {}),
      ...eveFailureDetails(error),
    });
  };

  let remote: Response;
  try {
    remote = await postTurn(context, sessionId, body, signal);
  } catch (error) {
    logUnreachable(error);
    await recordFailure();
    return errorResponse("Unable to reach Eve agent", 502);
  }

  if (!remote.ok && isCreate && (await rejectsOperationId(remote, body))) {
    // Eve accepts `operationId` only for an authenticated principal, and an
    // Agent whose Eve channel configures no authenticator resolves every
    // caller as anonymous however Dawn holds its credential. The rejection is
    // issued before any session work, so this retry replaces a request that
    // provably created nothing; it costs idempotency, which that Agent could
    // not have offered anyway.
    delete body.operationId;
    try {
      remote = await postTurn(context, sessionId, body, signal);
    } catch (error) {
      logUnreachable(error);
      await recordFailure();
      return errorResponse("Unable to reach Eve agent", 502);
    }
  }

  if (!remote.ok) {
    const refused = isCreate && !isAmbiguousSessionCreateStatus(remote.status);
    if (remote.status === 401 && claim) {
      // An Eveland challenge is answered by retrying with a Caller Token, so
      // it is not a failure to record — but it did refuse this attempt before
      // any session work, which settles the mark this attempt set.
      await context.repository.releaseSessionCreateClaim(context.chat.id, claim.token, {
        clearUnconfirmed: !claim.inheritedUnconfirmed,
      });
      claim.settlement.settled = true;
    } else if (remote.status !== 401) {
      await recordFailure({ refused });
    }
    const errorCode = isCreate ? undefined : await readErrorCode(remote);
    if (!isCreate && isSessionEndedRefusal(remote.status, errorCode)) {
      // Eve's own word that the session it was asked to continue is gone —
      // past the activation retries `postTurn` already spent on it, or
      // stranded because another eve version built its owner — or
      // Eveland's, once the session's idle TTL passed and its gateway answers
      // 410 `session_expired` without reaching the Agent. Recording that is
      // what lets a create replace the session instead of leaving the chat
      // stuck behind one nothing can reach.
      await context.repository
        .markSessionEnded(context.chat.id, sessionId)
        .catch((error: unknown) => {
          console.error(`Failed to record the ended session for ${context.chat.id}:`, error);
        });
      if (remote.status === 410) {
        console.info("Eve session expired; the chat will continue in a replacement session", {
          chatId: context.chat.id,
          sessionId,
        });
      } else if (errorCode === "session_stranded") {
        console.info(
          "Eve session was built by another eve version; the chat will continue in a replacement session",
          { chatId: context.chat.id, sessionId },
        );
      }
    }
    return forwardErrorResponse(remote, context.chat.id);
  }

  // Eve answered 2xx from here on, so an unreadable body or a missing session
  // ID leaves a create unconfirmed rather than refuted.
  const payload = await readResponseObject(remote);
  if (payload instanceof Response) {
    await recordFailure();
    return payload;
  }

  const resolvedSessionId =
    stringValue(payload.sessionId) ?? remote.headers.get("x-eve-session-id")?.trim() ?? sessionId;
  if (!resolvedSessionId) {
    await recordFailure();
    return errorResponse("Eve response did not include a session id", 502);
  }

  const isContinuing = currentSession?.sessionId === resolvedSessionId;
  const nextSession: SessionState = {
    sessionId: resolvedSessionId,
    streamIndex: isContinuing ? (currentSession?.streamIndex ?? 0) : 0,
  };
  if (claim) {
    // Nothing about this chat is this request's to write once its claim has
    // moved on: whoever holds it now owns the outcome, and the session this
    // one just created is reachable again through the same operation ID.
    const committed = await context.repository.commitSessionCreate(
      context.chat.id,
      claim.token,
      nextSession,
    );
    claim.settlement.settled = true;
    if (!committed) {
      console.error(
        `Discarded session ${resolvedSessionId} for ${context.chat.id}: the create claim was taken over`,
      );
      return errorResponse("A session create for this chat is already in progress", 409);
    }
  } else if (isContinuing) {
    await context.repository.markSessionActive(context.chat.id, resolvedSessionId);
  } else {
    await context.repository.updateChatSessionState(context.chat.id, nextSession, "active");
  }
  await context.repository.clearPendingUserMessage(context.chat.id);

  // The POST already succeeded. Preserve the session before reporting
  // incompatibility; never retry or invent a delivery identity.
  // Eve's client follows every message and answer by its delivery, and fails
  // one without it after the Agent has already taken it.
  if ((body.message !== undefined || body.answers !== undefined) && !stringValue(payload.deliveryId)) {
    return Response.json(
      {
        code: UNSUPPORTED_EVE_VERSION_CODE,
        accepted: true,
        error: "This Agent cannot reliably continue chats. Upgrade its deployment to eve 1.0 or newer, then start a new chat. This message was already accepted and may still be running; do not resend it.",
      },
      { status: 409, headers: { "cache-control": "no-store" } },
    );
  }

  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  headers.set("x-eve-session-id", resolvedSessionId);
  return new Response(JSON.stringify(payload), {
    status: remote.status,
    headers,
  });
}

async function postTurn(
  context: ProxyContext,
  sessionId: string | undefined,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  const path = sessionId
    ? `/eve/v1/session/${encodeURIComponent(sessionId)}`
    : "/eve/v1/session";
  const requestBody = JSON.stringify(body);
  const retrySessionActivation =
    sessionId !== undefined && "message" in body && !("answers" in body);

  for (let retryIndex = 0; ; retryIndex += 1) {
    const response = await context.client.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody,
      signal,
    });
    const retryDelay = SESSION_NOT_ACTIVE_RETRY_DELAYS_MS[retryIndex];
    if (
      !retrySessionActivation ||
      retryDelay === undefined ||
      !(await isSessionNotActiveResponse(response))
    ) {
      return response;
    }
    await waitForSessionRetry(retryDelay, signal);
  }
}

async function isSessionNotActiveResponse(response: Response): Promise<boolean> {
  return response.status === 409 && (await readErrorCode(response)) === "session_not_active";
}

/** The stable `code` an Eve error body carries, read without consuming it. */
async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.clone().json()) as unknown;
    const code =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as { code?: unknown }).code
        : undefined;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a failed Eve call is logged with. An Agent's answer is logged by its
 * status and code only, like `forwardErrorResponse`, never its message; any
 * other failure by its message and cause, since a refused connection surfaces
 * only as the cause of fetch's "fetch failed".
 */
function eveFailureDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { error: String(error) };
  }
  const cause = error.cause instanceof Error ? error.cause.message : undefined;
  return { error: error.message, ...(cause ? { cause } : {}) };
}

function waitForSessionRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("The operation was aborted", "AbortError"),
    );
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      reject(
        signal.reason ?? new DOMException("The operation was aborted", "AbortError"),
      );
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function resolveProxyContext(
  request: Request,
  chatId: string,
): Promise<ProxyContext | Response> {
  const resolved = await resolveProxyChat(request, chatId);
  if (resolved instanceof Response) {
    return resolved;
  }
  const { chat, repository, callerToken } = resolved;

  const agent = await repository.getAgentConnection(chat.agentConnectionId);
  if (!agent) {
    return errorResponse("Agent connection not found", 404);
  }
  if (agent.evelandProjectId !== chat.evelandProjectId) {
    return errorResponse("Chat not found", 404);
  }
  if (agent.status === "unreachable") {
    return errorResponse("Agent connection is unreachable", 409);
  }

  try {
    return {
      chat,
      repository,
      client: createEveClientForConnection(agent, callerToken),
      // Any credential may authenticate a principal: a custom header is
      // opaque to Dawn but not to the Agent's auth function, which can
      // resolve it exactly like a bearer token. Only the browser session
      // alone reaches Eve as an anonymous principal, and Eve refuses an
      // operationId from one — a refusal `rejectsOperationId` falls back on
      // when a credential turns out not to authenticate anything either.
      ...((callerToken || agent.authType !== "none")
        ? { sessionCreateOperationId: createSessionOperationId(chat.id) }
        : {}),
    };
  } catch {
    return errorResponse("Agent authentication configuration is invalid", 500);
  }
}


/**
 * Eve's own refusal to accept an `operationId` from the principal it resolved,
 * matched as that whole message and nothing else. Every other 400 — including
 * one that merely mentions the field — is a deterministic failure to forward:
 * retrying it without the operation would trade a visible error for a second
 * session.
 */
async function rejectsOperationId(
  response: Response,
  body: Record<string, unknown>,
): Promise<boolean> {
  if (response.status !== 400 || body.operationId === undefined) {
    return false;
  }
  try {
    const value = (await response.clone().json()) as unknown;
    const error =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as { error?: unknown }).error
        : undefined;
    if (typeof error !== "string") return false;
    const message = error.trim().toLowerCase().replace(/\s+/g, " ").replace(/\.$/, "");
    return message === OPERATION_ID_PRINCIPAL_REFUSAL;
  } catch {
    return false;
  }
}

function createSessionOperationId(chatId: string): string {
  const digest = createHash("sha256")
    .update("dawnchat:create-session:v1\0")
    .update(chatId)
    .digest("hex");
  return `dawnchat-create-${digest}`;
}

/**
 * Resolves the chat a request may act on, honouring every credential the chat
 * routes accept: the anonymous browser session, an App Token, and a Caller
 * Token issued after an Eveland challenge.
 */
async function resolveProxyChat(
  request: Request,
  chatId: string,
): Promise<{ chat: Chat; repository: Repository; callerToken?: string } | Response> {
  const repository = createRepository(getDbClient());
  const candidate = await repository.getChat(chatId);
  if (!candidate) {
    return errorResponse("Chat not found", 404);
  }

  let chat: Chat | null = null;
  let callerToken: string | undefined;
  try {
    const authorization = request.headers.get("authorization");
    const browserSession = resolveAppBrowserSession(request);
    const clientChat = await repository.getChatForClient(
      chatId,
      browserSession.clientId,
    );
    chat = clientChat;

    if (authorization) {
      let appIdentity;
      try {
        appIdentity = await getCallerTokenVerifier().verifyAppAuthorization(
          authorization,
          resolveEvelandConfig().returnTarget,
        );
      } catch (appError) {
        if (!candidate.evelandProjectId) throw appError;
        const identity = await getCallerTokenVerifier().verifyAuthorization(
          authorization,
          candidate.evelandProjectId,
        );
        if (
          candidate.ownerIdentityIssuer &&
          candidate.ownerIdentityIssuer !== identity.issuer
        ) {
          return errorResponse("Chat not found", 404);
        }
        const candidateAgent = await repository.getAgentConnection(
          candidate.agentConnectionId,
        );
        if (candidateAgent?.source === "managed") {
          if (!identity.agentUrl) {
            return errorResponse(
              "Caller Token is not bound to a Catalog endpoint",
              409,
            );
          }
          if (identity.agentUrl !== candidateAgent.baseUrl) {
            await repository.upsertCatalogAgent({
              identityIssuer: identity.issuer,
              evelandProjectId: identity.projectId,
              name: candidateAgent.name,
              description: candidateAgent.description,
              baseUrl: identity.agentUrl,
            });
          }
        }
        chat =
          clientChat ??
          (await repository.getChatForIdentity(chatId, {
            principalId: identity.principalId,
            realmId: identity.realmId,
            projectId: identity.projectId,
          }));
        callerToken = authorization.startsWith("Bearer ")
          ? authorization.slice("Bearer ".length)
          : "";
      }
      if (appIdentity) {
        chat =
          clientChat ??
          (await repository.getChatForAppIdentity(chatId, {
            issuer: appIdentity.issuer,
            principalId: appIdentity.principalId,
            realmId: appIdentity.realmId,
          }));
      }
    } else if (!clientChat) {
      await getCallerTokenVerifier().verifyAppAuthorization(
        null,
        resolveEvelandConfig().returnTarget,
      );
    }
  } catch (error) {
    if (error instanceof CallerTokenError) return callerTokenErrorResponse(error);
    return errorResponse("Unable to verify Eveland identity", 503);
  }
  if (!chat) {
    return errorResponse("Chat not found", 404);
  }

  return { chat, repository, callerToken };
}

/**
 * Relays Eve's stream line by line. Each commit line's events are stored, with
 * the cursor past that line, before the line reaches the browser; progress
 * lines (streamed text, tool input, preliminary output) and transport records
 * pass through untouched. Both readers count the same stored lines from the
 * same start, so the browser's cursor and the stored one agree.
 */
function createPersistedLineStream(input: {
  body: ReadableStream<Uint8Array>;
  chat: Chat;
  repository: Repository;
  sessionId: string;
  /** The browser's request: its close ends the relay, which is not a failure. */
  signal: AbortSignal;
  startIndex: number;
}): ReadableStream<Uint8Array> {
  const reader = input.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = "";
  let line = input.startIndex;
  let cancelled = false;

  const relay = async (text: string): Promise<string> => {
    const record = parseStreamRecord(text);
    if (record.kind === "transport") {
      if (record.next !== undefined) line = Math.max(line, record.next);
      return text;
    }
    const position = line;
    if (isStoredLine(record)) line += 1;
    if (record.kind !== "commit") {
      return text;
    }

    const facts = record.facts.map((fact) => stripSessionHandoff(fact));
    const changed = facts.some((fact, index) => fact !== record.facts[index]);
    const events = eventsOfCommit({ ...record, facts }, position);
    if (events.length > 0) {
      const status = chatStatusFromEvents(events);
      await input.repository.appendStreamLine({
        chatId: input.chat.id,
        sessionId: input.sessionId,
        line: position,
        events: events.map((event) => ({
          type: event.type,
          lineIndex: event.meta.position.index,
          payload: event,
        })),
        sessionState: {
          state: { sessionId: input.sessionId, streamIndex: position + 1 },
          ...(status ? { status } : {}),
        },
      });
      logSessionFailure(input.chat.id, input.sessionId, events);
    }
    return changed ? JSON.stringify({ at: record.at, facts }) : text;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const newline = buffered.indexOf("\n");
          if (newline >= 0) {
            const text = buffered.slice(0, newline).trim();
            buffered = buffered.slice(newline + 1);
            if (text.length === 0) continue;
            controller.enqueue(encoder.encode(`${await relay(text)}\n`));
            return;
          }
          const chunk = await reader.read();
          if (chunk.done) {
            buffered += decoder.decode();
            const rest = buffered.trim();
            buffered = "";
            if (rest.length > 0) {
              controller.enqueue(encoder.encode(`${await relay(rest)}\n`));
            }
            controller.close();
            return;
          }
          buffered += decoder.decode(chunk.value, { stream: true });
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        if (cancelled) return;
        if (input.signal.aborted) {
          controller.close();
          return;
        }
        console.error("The Eve session stream failed", {
          chatId: input.chat.id,
          sessionId: input.sessionId,
          ...eveFailureDetails(error),
        });
        controller.error(error);
      }
    },
    async cancel() {
      cancelled = true;
      await reader.cancel().catch(() => {});
    },
  });
}

function chatStatusFromEvents(
  events: readonly SessionStreamEvent[],
): Chat["status"] | undefined {
  for (const event of events) {
    if (event.type !== "session.ended") continue;
    return event.data.outcome === "failed" ? "failed" : "completed";
  }
  return undefined;
}

function logSessionFailure(
  chatId: string,
  sessionId: string,
  events: readonly SessionStreamEvent[],
): void {
  for (const event of events) {
    if (event.type !== "session.ended" || event.data.outcome !== "failed") continue;
    const errorId = readEveErrorId(event.data.error?.id);
    console.error("Eve agent session failed", {
      chatId,
      sessionId,
      ...(event.data.error?.code ? { code: event.data.error.code } : {}),
      ...(errorId ? { errorId } : {}),
    });
  }
}

function parseStartIndex(value: string | null): number | null {
  if (value === null || value === "") return 0;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function readObjectBody(request: Request): Promise<Record<string, unknown> | Response> {
  try {
    const value = (await request.json()) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : errorResponse("Invalid Eve request body", 400);
  } catch {
    return errorResponse("Invalid JSON", 400);
  }
}

async function readOptionalObjectBody(
  request: Request,
): Promise<Record<string, unknown> | Response> {
  const text = await request.text();
  if (!text.trim()) {
    return {};
  }
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : errorResponse("Invalid Eve request body", 400);
  } catch {
    return errorResponse("Invalid JSON", 400);
  }
}

async function readResponseObject(response: Response): Promise<Record<string, unknown> | Response> {
  try {
    const value = (await response.json()) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : errorResponse("Eve returned an invalid response", 502);
  } catch {
    return errorResponse("Eve returned an invalid response", 502);
  }
}

async function forwardErrorResponse(response: Response, chatId: string): Promise<Response> {
  const body = await response.text();
  const forwarded = prepareEveError(body);
  if (response.status !== 401) {
    console.error("Eve agent request failed", {
      chatId,
      status: response.status,
      ...(forwarded.errorId ? { errorId: forwarded.errorId } : {}),
    });
  }
  const headers = new Headers();
  for (const name of ["cache-control", "content-type", "www-authenticate"]) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(forwarded.body || JSON.stringify({ error: "Eve request failed" }), {
    status: response.status,
    headers,
  });
}

function prepareEveError(body: string): { body: string; errorId?: string } {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return { body };
    const errorBody = value as Record<string, unknown>;
    const errorId = readEveErrorId(errorBody.errorId);
    if (!errorId) return { body };
    const message =
      typeof errorBody.error === "string" && errorBody.error.trim()
        ? errorBody.error.trim()
        : "Eve request failed.";
    return {
      body: JSON.stringify({
        ...errorBody,
        error: formatEveErrorMessage(message, errorId),
      }),
      errorId,
    };
  } catch {
    return { body };
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function errorResponse(error: string, status: number): Response {
  return Response.json({ error }, { status });
}
