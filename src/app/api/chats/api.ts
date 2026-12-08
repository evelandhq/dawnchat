import type { ClientSessionState } from "eve/client";
import type { UserContent } from "ai";

import {
  applyAppBrowserSession,
  resolveAppBrowserSession,
  type AppBrowserSession,
} from "@/app-session";
import { createRepository, type Chat, type EveEvent } from "@/db/repository";
import { getDbClient } from "@/db/provider";
import { chatHistory } from "@/eve/chat-history";
import { collectExchanges } from "@/eve/session-handoff";
import {
  deserializePendingUserContent,
  serializePendingUserContent,
  userContentText,
} from "@/lib/chat-messages";
import { createChatSchema } from "@/lib/validation";
import {
  CallerTokenError,
  callerTokenErrorResponse,
  getCallerTokenVerifier,
  type AppIdentity,
} from "@/identity/server";
import { resolveEvelandConfig } from "@/identity/config";

export type ChatResponse = {
  id: string;
  agentConnectionId: string;
  title: string;
  status: Chat["status"];
  /** The Eveland Project behind a managed chat; the browser derives its Caller Token flow from it. */
  evelandProjectId: string | null;
  /**
   * The browser-safe, ID-addressed Eve session cursor. `null` once Eve has
   * said the stored session is over: there is nothing left to continue, and
   * the next message creates a session in its place.
   */
  sessionState: ClientSessionState | null;
  /**
   * A session-create request was issued for this chat and never proved what
   * the Agent did with it. The initial message stays, and only an explicit
   * retry may send it again.
   */
  sessionCreateUnconfirmed: boolean;
  /**
   * A create request holds this chat's claim and has not settled yet. Its
   * outcome belongs to that request, so another reader waits for it rather
   * than starting a second create or offering a retry that could only
   * conflict.
   */
  sessionCreateInProgress: boolean;
  pendingUserMessage: UserContent | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * How many trailing text-bearing events a preview reads per chat. A turn
 * spans one event per step, so this covers the last message many times over.
 */
const CHAT_PREVIEW_EVENT_LIMIT = 32;

export type ChatSummaryResponse = Omit<
  ChatResponse,
  "pendingUserMessage" | "sessionState"
> & {
  agentName: string;
  lastMessage: string | null;
  pendingUserMessage: string | null;
};

export function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return Response.json(body, init);
}

export async function listChats(request: Request): Promise<Response> {
  try {
    const access = await resolveChatAccess(request);
    const repository = createRepository(getDbClient());
    const clientChats = await repository.listChatsForClient(
      access.session.clientId,
    );
    const identityChats = access.identity
      ? await repository.listChatsForAppIdentity(
          appIdentityScope(access.identity),
        )
      : [];
    const chats = uniqueChats([...identityChats, ...clientChats]);
    const [agents, messageTails, liveClaims] = await Promise.all([
      repository.listAgentConnections(),
      repository.listMessageTailEvents(
        chats.map((chat) => chat.id),
        CHAT_PREVIEW_EVENT_LIMIT,
      ),
      repository.liveSessionCreateClaims(chats.map((chat) => chat.id)),
    ]);
    const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
    const summaries = chats.map((chat) =>
      chatSummaryResponse(
        chat,
        agentNames,
        messageTails.get(chat.id) ?? [],
        liveClaims.has(chat.id),
      ),
    );
    return applyAppBrowserSession(
      jsonResponse({ chats: summaries }),
      access.session,
    );
  } catch (error) {
    if (error instanceof CallerTokenError) return callerTokenErrorResponse(error);
    return jsonResponse({ error: "Internal server error" }, { status: 500 });
  }
}

export async function claimChats(request: Request): Promise<Response> {
  try {
    const access = await resolveChatAccess(request);
    if (!access.identity) {
      return jsonResponse(
        { error: "Eveland Identity is required to claim chats" },
        { status: 401 },
      );
    }
    const repository = createRepository(getDbClient());
    const claimed = await repository.claimChatsForClient(
      access.session.clientId,
      appIdentityScope(access.identity),
    );
    return applyAppBrowserSession(jsonResponse({ claimed }), access.session);
  } catch (error) {
    if (error instanceof CallerTokenError) return callerTokenErrorResponse(error);
    return jsonResponse({ error: "Internal server error" }, { status: 500 });
  }
}

export async function createChatWithFirstMessage(
  request: Request,
  body: unknown,
): Promise<Response> {
  const parsed = createChatSchema.safeParse(body);
  if (!parsed.success) {
    return jsonResponse({ error: "Invalid chat request" }, { status: 400 });
  }

  try {
    const repository = createRepository(getDbClient());
    const agent = await repository.getAgentConnection(parsed.data.agentId);
    if (!agent) {
      return jsonResponse({ error: "Agent connection not found" }, { status: 404 });
    }
    const access = await resolveChatAccess(request);
    if (agent.status === "unreachable") {
      return jsonResponse({ error: "Agent connection is unreachable" }, { status: 409 });
    }
    const messageText = userContentText(parsed.data.message);
    const firstFile = Array.isArray(parsed.data.message)
      ? parsed.data.message.find((part) => part.type === "file")
      : undefined;
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: (messageText || firstFile?.filename || "New chat").slice(0, 80),
      pendingUserMessage: serializePendingUserContent(parsed.data.message),
      ownerClientId: access.session.clientId,
      ownerIdentityIssuer: access.identity?.issuer,
      ownerIdentityPrincipalId: access.identity?.principalId,
      ownerIdentityRealmId: access.identity?.realmId,
      evelandProjectId: agent.evelandProjectId,
    });
    return applyAppBrowserSession(
      // A chat this request just created cannot be under a create claim yet.
      jsonResponse({ chat: chatResponse(chat, false) }, { status: 201 }),
      access.session,
    );
  } catch (error) {
    if (error instanceof CallerTokenError) return callerTokenErrorResponse(error);
    return jsonResponse({ error: "Internal server error" }, { status: 500 });
  }
}

export async function getChatWithEvents(
  request: Request,
  chatId: string,
): Promise<Response> {
  try {
    const access = await resolveChatAccess(request);
    const repository = createRepository(getDbClient());
    const clientChat = await repository.getChatForClient(
      chatId,
      access.session.clientId,
    );
    const chat =
      clientChat ??
      (access.identity
        ? await repository.getChatForAppIdentity(
            chatId,
            appIdentityScope(access.identity),
          )
        : null);
    if (!chat) return jsonResponse({ error: "Chat not found" }, { status: 404 });
    const [agent, events] = await Promise.all([
      repository.getAgentConnection(chat.agentConnectionId),
      repository.listEvents(chat.id),
    ]);
    if (!agent) {
      return jsonResponse({ error: "Chat not found" }, { status: 404 });
    }
    const liveClaims = await repository.liveSessionCreateClaims([chat.id]);
    const response = chatResponse(chat, liveClaims.has(chat.id));
    const history = chatHistory(events, response.sessionState?.sessionId ?? null);
    return applyAppBrowserSession(
      jsonResponse({
        chat: {
          ...response,
          sessionState: response.sessionState && {
            ...response.sessionState,
            streamIndex: history.streamIndex,
          },
          agentName: agent.name,
        },
        events: history.events,
        historyMessages: history.messages,
      }),
      access.session,
    );
  } catch (error) {
    if (error instanceof CallerTokenError) return callerTokenErrorResponse(error);
    return jsonResponse({ error: "Internal server error" }, { status: 500 });
  }
}

function chatResponse(chat: Chat, createInProgress: boolean): ChatResponse {
  return {
    id: chat.id,
    agentConnectionId: chat.agentConnectionId,
    title: chat.title,
    status: chat.status,
    evelandProjectId: chat.evelandProjectId,
    sessionState: chat.sessionState && chat.sessionEndedAt === null
      ? {
          sessionId: chat.sessionState.sessionId,
          streamIndex: chat.sessionState.streamIndex ?? 0,
        }
      : null,
    sessionCreateUnconfirmed: chat.sessionCreateUnconfirmedAt !== null,
    sessionCreateInProgress: createInProgress,
    pendingUserMessage: deserializePendingUserContent(chat.pendingUserMessage),
    createdAt: chat.createdAt.toISOString(),
    updatedAt: chat.updatedAt.toISOString(),
  };
}

/** Takes the preview from the last text exchange in a chat's text-bearing tail. */
function chatSummaryResponse(
  chat: Chat,
  agentNames: Map<string, string>,
  messageTail: EveEvent[],
  createInProgress: boolean,
): ChatSummaryResponse {
  const agentName = agentNames.get(chat.agentConnectionId);
  if (agentName === undefined) {
    throw new Error(`Agent connection not found for chat ${chat.id}`);
  }
  const lastMessage = collectExchanges(messageTail).at(-1)?.text ?? null;
  const { sessionState: _sessionState, ...summary } = chatResponse(chat, createInProgress);
  return {
    ...summary,
    agentName,
    lastMessage,
    pendingUserMessage: summary.pendingUserMessage
      ? userContentText(summary.pendingUserMessage).trim() || null
      : null,
  };
}

async function resolveChatAccess(request: Request): Promise<{
  identity: AppIdentity | null;
  session: AppBrowserSession;
}> {
  const session = resolveAppBrowserSession(request);
  const authorization = request.headers.get("authorization");
  if (!authorization) {
    return { identity: null, session };
  }
  const identity = await getCallerTokenVerifier().verifyAppAuthorization(
    authorization,
    resolveEvelandConfig().returnTarget,
  );
  return { identity, session };
}

function appIdentityScope(identity: AppIdentity) {
  return {
    issuer: identity.issuer,
    principalId: identity.principalId,
    realmId: identity.realmId,
  };
}

function uniqueChats(chats: Chat[]): Chat[] {
  return [
    ...new Map(chats.map((chat) => [chat.id, chat])).values(),
  ].sort(
    (left, right) =>
      right.createdAt.getTime() - left.createdAt.getTime() ||
      right.id.localeCompare(left.id),
  );
}
