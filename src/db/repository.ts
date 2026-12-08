import { and, asc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { DatabaseError } from "pg";
import { z } from "zod";

import { createId } from "@/lib/ids";
import {
  agentConnections,
  chats,
  events,
  type AgentConnectionStatus,
  type AuthType,
  type ChatStatus,
  schema,
} from "@/db/schema";

export type RepositoryDb = NodePgDatabase<typeof schema>;

export type SessionState = z.infer<typeof sessionStateSchema>;

const sessionStateSchema = z.object({
  sessionId: z.string().min(1),
  streamIndex: z.number().int().nonnegative().optional(),
});

export type AgentConnection = typeof agentConnections.$inferSelect;
export type Chat = Omit<typeof chats.$inferSelect, "sessionStateJson"> & {
  sessionState: SessionState | null;
};
export type EveEvent = Omit<typeof events.$inferSelect, "payloadJson"> & {
  payload: unknown;
};

/** The claim one create request holds for a chat, from `claimSessionCreate`. */
export type SessionCreateClaim = {
  token: string;
  /**
   * The chat was already marked unconfirmed by an earlier attempt when this
   * claim was taken. What this attempt learns settles this attempt only: an
   * Agent refusing the retry outright says nothing about the request that
   * went unanswered before it, so that mark is not this claim's to clear.
   */
  inheritedUnconfirmed: boolean;
};

/** What settling a create claim may record besides releasing it. */
export type SessionCreateOutcome = {
  /**
   * The Agent refused this attempt itself, proof it created nothing. Clears
   * the unconfirmed mark only when this attempt set it.
   */
  clearUnconfirmed?: boolean;
};

export type CreateAgentConnectionInput = {
  name: string;
  baseUrl: string;
  authType: AuthType;
  authConfigEncrypted?: string | null;
  evelandProjectId?: string | null;
};

export type UpsertCatalogAgentInput = {
  identityIssuer: string;
  evelandProjectId: string;
  name: string;
  description: string | null;
  baseUrl: string;
};

export type UpdateAgentConnectionInput = {
  name: string;
  baseUrl: string;
  authType: AuthType;
  authConfigEncrypted: string | null;
  evelandProjectId?: string | null;
};

export type UpdateAgentHealthInput = {
  status: AgentConnectionStatus;
  lastCheckedAt?: Date | null;
};

export type CreateChatInput = {
  agentConnectionId: string;
  title: string;
  pendingUserMessage?: string | null;
  ownerClientId?: string | null;
  ownerIdentityIssuer?: string | null;
  ownerIdentityPrincipalId?: string | null;
  ownerIdentityRealmId?: string | null;
  evelandProjectId?: string | null;
};

export type ChatIdentityScope = {
  principalId: string;
  realmId: string;
  projectId: string;
};

export type AppIdentityScope = {
  issuer: string;
  principalId: string;
  realmId: string;
};

export type AppendEventInput = {
  chatId: string;
  type: string;
  payload: unknown;
  /**
   * Session cursor to persist atomically with the insert, applied only when
   * the event row is newly inserted — a replayed event recomputes the same
   * cursor, so skipping it changes nothing and saves the write.
   */
  sessionState?: { state: SessionState; status?: ChatStatus };
} & (
  | {
      eventIndex: number;
      sessionId?: never;
      streamIndex?: never;
      streamLineIndex?: never;
    }
  | {
      eventIndex?: never;
      sessionId: string;
      streamIndex: number;
      streamLineIndex?: number;
    }
  // An app-owned event has no Eve stream coordinates and lands at the tail.
  | {
      eventIndex?: never;
      sessionId?: never;
      streamIndex?: never;
      streamLineIndex?: never;
    }
);

/**
 * One stored line of a version 27 stream: every known event it holds, in
 * order, and the chat state it leaves behind.
 */
export type AppendStreamLineInput = {
  chatId: string;
  sessionId: string;
  line: number;
  events: ReadonlyArray<{ type: string; lineIndex: number; payload: unknown }>;
  sessionState: { state: SessionState; status?: ChatStatus };
};

export type Repository = {
  createAgentConnection(input: CreateAgentConnectionInput): Promise<AgentConnection>;
  upsertCatalogAgent(input: UpsertCatalogAgentInput): Promise<AgentConnection>;
  listAgentConnections(): Promise<AgentConnection[]>;
  getAgentConnection(id: string): Promise<AgentConnection | null>;
  updateAgentConnection(id: string, input: UpdateAgentConnectionInput): Promise<AgentConnection | null>;
  deleteAgentConnection(id: string): Promise<boolean>;
  updateAgentHealth(id: string, input: UpdateAgentHealthInput): Promise<AgentConnection>;
  createChat(input: CreateChatInput): Promise<Chat>;
  listChats(): Promise<Chat[]>;
  getChat(id: string): Promise<Chat | null>;
  listChatsForClient(clientId: string): Promise<Chat[]>;
  getChatForClient(id: string, clientId: string): Promise<Chat | null>;
  listChatsForIdentity(scope: ChatIdentityScope): Promise<Chat[]>;
  getChatForIdentity(id: string, scope: ChatIdentityScope): Promise<Chat | null>;
  listChatsForAppIdentity(scope: AppIdentityScope): Promise<Chat[]>;
  getChatForAppIdentity(id: string, scope: AppIdentityScope): Promise<Chat | null>;
  /**
   * Adopt the browser session's identity-less chats into the given identity.
   * Chats that already belong to an identity are never re-owned.
   */
  claimChatsForClient(clientId: string, scope: AppIdentityScope): Promise<number>;
  appendEvent(input: AppendEventInput): Promise<EveEvent>;
  /**
   * Stores a line's events together, so a reader never sees half of a line.
   * Events already stored at their position are skipped, and the chat state
   * is written only when the line added something.
   */
  appendStreamLine(input: AppendStreamLineInput): Promise<void>;
  listEvents(chatId: string): Promise<EveEvent[]>;
  /**
   * The tail of each chat's text-bearing events, newest turns last, capped per
   * chat. One query for every chat, so a chat list never replays whole streams.
   */
  listMessageTailEvents(
    chatIds: string[],
    perChatLimit: number,
  ): Promise<Map<string, EveEvent[]>>;
  clearPendingUserMessage(chatId: string): Promise<Chat>;
  /**
   * Records the session a continued turn ran on. A continuation holds no
   * create claim, so this leaves the create columns alone: clearing them here
   * would drop a claim another request is working under.
   */
  updateChatSessionState(chatId: string, state: SessionState, status?: ChatStatus): Promise<Chat>;
  /**
   * Marks the chat active after Eve accepted a turn on `sessionId`, only while
   * that session is still the chat's live one. The cursor stays the stream's.
   */
  markSessionActive(chatId: string, sessionId: string): Promise<void>;
  /**
   * Marks the chat failed after a turn on `sessionId` could not reach Eve,
   * only while that session is still the chat's live, active one. A late
   * failure about a session the chat has moved on from records nothing.
   */
  markSessionTurnFailed(chatId: string, sessionId: string): Promise<void>;
  /**
   * Claims the one session create a chat may have in flight, and records in
   * the same write that its outcome is not yet known. Returns the claim's
   * token, or `null` when another request holds the claim or the chat already
   * has a session — the caller must not then reach the Agent.
   *
   * The claim expires `leaseMs` from now by the database's clock, which is the
   * only reason a claim is not simply held until it is released: a process
   * that dies mid-create would otherwise lock the chat out for good. The
   * deadline is stored rather than recomputed by whoever reads it, so a
   * claimant that bounds its attempt more generously than a contender would is
   * still read as alive. Callers must bound their attempt well inside their
   * own lease, so an expired claim always means a handler that is gone.
   */
  claimSessionCreate(
    chatId: string,
    leaseMs: number,
    replaceSessionId?: string,
  ): Promise<SessionCreateClaim | null>;
  /**
   * Whether the session is over by Eve's own word: a stored terminal event
   * from its stream, or Eve having answered a request naming it with "no
   * longer active" or "not found" (see `markSessionEnded`). A chat may only
   * replace a session it can prove is over.
   */
  hasSessionEnded(chatId: string, sessionId: string): Promise<boolean>;
  /**
   * Records Eve's answer that `sessionId` is gone, so a create may replace
   * it. Fenced on the stored session: a late answer about a session the chat
   * has already moved on from records nothing. A completed chat is left as it
   * is; nothing is replaced there.
   */
  markSessionEnded(chatId: string, sessionId: string): Promise<void>;
  /**
   * Stores the session a create committed and settles the claim that produced
   * it. Returns `null` when `token` no longer holds the claim: a handler that
   * woke past its own deadline may not overwrite the state of the request that
   * replaced it, however late its own answer arrives.
   */
  commitSessionCreate(
    chatId: string,
    token: string,
    state: SessionState,
  ): Promise<Chat | null>;
  /**
   * Which of `chatIds` still have an unexpired create claim, decided by the
   * database's clock — the same one the claim was written against. An app
   * server comparing the stored deadline to its own clock would disagree with
   * what a takeover actually does whenever the two have drifted.
   */
  liveSessionCreateClaims(chatIds: string[]): Promise<Set<string>>;
  /**
   * Records the create `token` holds the claim for as failed and releases the
   * claim in the same write. Returns `null` when the claim has moved on, so a
   * handler that woke past its own deadline cannot mark a chat failed over the
   * session its successor committed. The unconfirmed mark stays unless the
   * caller has proof the attempt created nothing (`clearUnconfirmed`), and
   * that proof only ever covers the mark this attempt set — see
   * `SessionCreateClaim.inheritedUnconfirmed`.
   */
  failSessionCreate(
    chatId: string,
    token: string,
    outcome?: SessionCreateOutcome,
  ): Promise<Chat | null>;
  /**
   * Releases the claim `token` names without recording a failure, for an
   * attempt that settled nothing — an authentication challenge the caller
   * answers by retrying. The unconfirmed mark is cleared only on the same
   * proof `failSessionCreate` requires. A token that no longer holds the claim
   * releases nothing.
   */
  releaseSessionCreateClaim(
    chatId: string,
    token: string,
    outcome?: SessionCreateOutcome,
  ): Promise<void>;
};

function parseSessionState(sessionStateJson: string | null): SessionState | null {
  if (sessionStateJson === null) {
    return null;
  }

  try {
    return sessionStateSchema.parse(JSON.parse(sessionStateJson));
  } catch {
    throw new Error("Stored chat session state is invalid");
  }
}

function mapChat(row: typeof chats.$inferSelect): Chat {
  const { sessionStateJson, ...rest } = row;
  return {
    ...rest,
    sessionState: parseSessionState(sessionStateJson),
  };
}

function parseEventPayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson);
  } catch {
    throw new Error("Stored Eve event payload is invalid");
  }
}

/**
 * Events that carry message text, in the stored formats before and after
 * stream version 27. `turn.settled` names which reply parts make up the turn.
 */
export const MESSAGE_TEXT_EVENT_TYPES = [
  "message.received",
  "message.completed",
  "delivery.consumed",
  "content.completed",
  "turn.settled",
] as const;

const eventColumns = {
  id: events.id,
  chatId: events.chatId,
  eventIndex: events.eventIndex,
  sessionId: events.sessionId,
  streamIndex: events.streamIndex,
  streamLineIndex: events.streamLineIndex,
  type: events.type,
  payloadJson: events.payloadJson,
  createdAt: events.createdAt,
};

function mapEvent(row: typeof events.$inferSelect): EveEvent {
  const { payloadJson, ...rest } = row;
  return {
    ...rest,
    payload: parseEventPayload(payloadJson),
  };
}

const duplicateAgentUrlConstraint = "agent_connections_external_base_url_unique";

export class DuplicateAgentUrlError extends Error {
  constructor(cause: unknown) {
    super("Agent URL already registered", { cause });
    this.name = "DuplicateAgentUrlError";
  }
}

function isDuplicateAgentUrlError(error: unknown): boolean {
  let current = error;

  while (current instanceof Error) {
    if (
      current instanceof DatabaseError &&
      current.code === "23505" &&
      current.constraint === duplicateAgentUrlConstraint
    ) {
      return true;
    }
    current = current.cause;
  }

  return false;
}

type RepositoryTransaction = Parameters<Parameters<RepositoryDb["transaction"]>[0]>[0];

/**
 * Moves the cursor of the session the chat holds, forward only. A stream that
 * outlived its session's replacement, or a read behind a newer one, writes
 * nothing.
 */
async function writeSessionState(
  tx: RepositoryTransaction,
  chatId: string,
  sessionState: { state: SessionState; status?: ChatStatus },
): Promise<void> {
  const { state, status } = sessionState;
  const current = sql`${chats.sessionStateJson}::json`;
  await tx
    .update(chats)
    .set({
      sessionStateJson: JSON.stringify(state),
      ...(status ? { status } : {}),
      // A terminal event is Eve's stream saying the session is over.
      ...(status === "completed" || status === "failed"
        ? { sessionEndedAt: sql`coalesce(${chats.sessionEndedAt}, now())` }
        : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(chats.id, chatId),
        or(
          isNull(chats.sessionStateJson),
          and(
            sql`(${current}->>'sessionId') = ${state.sessionId}`,
            sql`coalesce((${current}->>'streamIndex')::int, 0) <= ${state.streamIndex ?? 0}`,
          ),
        ),
      ),
    );
}

export function createRepository(db: RepositoryDb): Repository {
  /**
   * The one write every create outcome goes through. It is fenced on the
   * claim token — the row changes only while `token` still holds the claim —
   * and it releases the claim in the same statement, so a handler that woke
   * past its own deadline stores nothing over the request that replaced it,
   * and no outcome is ever recorded in one write and released in another.
   */
  async function updateHeldClaim(
    chatId: string,
    token: string,
    set: Partial<typeof chats.$inferInsert>,
  ): Promise<Chat | null> {
    const [updated] = await db
      .update(chats)
      .set({
        ...set,
        sessionCreateClaimExpiresAt: null,
        sessionCreateClaimToken: null,
        updatedAt: new Date(),
      })
      .where(and(eq(chats.id, chatId), eq(chats.sessionCreateClaimToken, token)))
      .returning();

    return updated ? mapChat(updated) : null;
  }

  return {
    async createAgentConnection(input) {
      const now = new Date();
      const record: typeof agentConnections.$inferInsert = {
        id: createId("agent"),
        name: input.name,
        baseUrl: input.baseUrl,
        authType: input.authType,
        authConfigEncrypted: input.authConfigEncrypted ?? null,
        evelandProjectId: input.evelandProjectId ?? null,
        status: "unknown",
        lastCheckedAt: null,
        createdAt: now,
        updatedAt: now,
      };

      try {
        const [created] = await db.insert(agentConnections).values(record).returning();
        return created;
      } catch (error) {
        if (isDuplicateAgentUrlError(error)) {
          throw new DuplicateAgentUrlError(error);
        }
        throw error;
      }
    },

    async upsertCatalogAgent(input) {
      const now = new Date();
      const [managed] = await db
        .select()
        .from(agentConnections)
        .where(
          and(
            eq(agentConnections.source, "managed"),
            eq(agentConnections.identityIssuer, input.identityIssuer),
            eq(agentConnections.evelandProjectId, input.evelandProjectId),
          ),
        )
        .limit(1);
      const [legacy] = managed
        ? []
        : await db
            .select()
            .from(agentConnections)
            .where(
              and(
                eq(agentConnections.evelandProjectId, input.evelandProjectId),
                isNull(agentConnections.identityIssuer),
                eq(agentConnections.authType, "none"),
                isNull(agentConnections.authConfigEncrypted),
              ),
            )
            .limit(1);
      const existing = managed ?? legacy;
      if (existing) {
        const [updated] = await db
          .update(agentConnections)
          .set({
            name: input.name,
            description: input.description,
            baseUrl: input.baseUrl,
            source: "managed",
            identityIssuer: input.identityIssuer,
            evelandProjectId: input.evelandProjectId,
            catalogLastSeenAt: now,
            updatedAt: now,
          })
          .where(eq(agentConnections.id, existing.id))
          .returning();
        if (!updated) throw new Error("Failed to update Catalog Agent.");
        return updated;
      }
      const [created] = await db
        .insert(agentConnections)
        .values({
          id: createId("agent"),
          name: input.name,
          description: input.description,
          baseUrl: input.baseUrl,
          source: "managed",
          authType: "none",
          authConfigEncrypted: null,
          identityIssuer: input.identityIssuer,
          evelandProjectId: input.evelandProjectId,
          catalogLastSeenAt: now,
          status: "unknown",
          lastCheckedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            agentConnections.identityIssuer,
            agentConnections.evelandProjectId,
          ],
          targetWhere: sql`${agentConnections.source} = 'managed'`,
          set: {
            name: input.name,
            description: input.description,
            baseUrl: input.baseUrl,
            catalogLastSeenAt: now,
            updatedAt: now,
          },
        })
        .returning();
      if (!created) throw new Error("Failed to create Catalog Agent.");
      return created;
    },

    async listAgentConnections() {
      return db.select().from(agentConnections).orderBy(asc(agentConnections.createdAt), asc(agentConnections.id));
    },

    async getAgentConnection(id) {
      const [agent] = await db.select().from(agentConnections).where(eq(agentConnections.id, id)).limit(1);
      return agent ?? null;
    },

    async updateAgentConnection(id, input) {
      try {
        const [updated] = await db
          .update(agentConnections)
          .set({
            name: input.name,
            baseUrl: input.baseUrl,
            authType: input.authType,
            authConfigEncrypted: input.authConfigEncrypted,
            evelandProjectId: input.evelandProjectId ?? null,
            status: "unknown",
            lastCheckedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(agentConnections.id, id))
          .returning();
        return updated ?? null;
      } catch (error) {
        if (isDuplicateAgentUrlError(error)) {
          throw new DuplicateAgentUrlError(error);
        }
        throw error;
      }
    },

    async deleteAgentConnection(id) {
      const deleted = await db
        .delete(agentConnections)
        .where(eq(agentConnections.id, id))
        .returning({ id: agentConnections.id });
      return deleted.length > 0;
    },

    async updateAgentHealth(id, input) {
      const hasLastCheckedAt = Object.hasOwn(input, "lastCheckedAt");
      const [updated] = await db
        .update(agentConnections)
        .set({
          status: input.status,
          lastCheckedAt: hasLastCheckedAt ? input.lastCheckedAt : new Date(),
          updatedAt: new Date(),
        })
        .where(eq(agentConnections.id, id))
        .returning();

      if (!updated) {
        throw new Error(`Agent connection not found: ${id}`);
      }

      return updated;
    },

    async createChat(input) {
      const now = new Date();
      const record: typeof chats.$inferInsert = {
        id: createId("chat"),
        agentConnectionId: input.agentConnectionId,
        title: input.title,
        ownerClientId: input.ownerClientId ?? null,
        ownerIdentityIssuer: input.ownerIdentityIssuer ?? null,
        ownerIdentityPrincipalId: input.ownerIdentityPrincipalId ?? null,
        ownerIdentityRealmId: input.ownerIdentityRealmId ?? null,
        evelandProjectId: input.evelandProjectId ?? null,
        sessionStateJson: null,
        pendingUserMessage: input.pendingUserMessage ?? null,
        status: "active" satisfies ChatStatus,
        createdAt: now,
        updatedAt: now,
      };

      const [created] = await db.insert(chats).values(record).returning();
      return mapChat(created);
    },

    async listChats() {
      const rows = await db.select().from(chats).orderBy(asc(chats.createdAt), asc(chats.id));
      return rows.map(mapChat);
    },

    async getChat(id) {
      const [row] = await db.select().from(chats).where(eq(chats.id, id)).limit(1);
      return row ? mapChat(row) : null;
    },

    async listChatsForClient(clientId) {
      const rows = await db
        .select()
        .from(chats)
        .where(eq(chats.ownerClientId, clientId))
        .orderBy(asc(chats.createdAt), asc(chats.id));
      return rows.map(mapChat);
    },

    async getChatForClient(id, clientId) {
      const [row] = await db
        .select()
        .from(chats)
        .where(
          and(
            eq(chats.id, id),
            eq(chats.ownerClientId, clientId),
          ),
        )
        .limit(1);
      return row ? mapChat(row) : null;
    },

    async listChatsForIdentity(scope) {
      const rows = await db
        .select()
        .from(chats)
        .where(
          and(
            eq(chats.ownerIdentityPrincipalId, scope.principalId),
            eq(chats.ownerIdentityRealmId, scope.realmId),
            eq(chats.evelandProjectId, scope.projectId),
          ),
        )
        .orderBy(asc(chats.createdAt), asc(chats.id));
      return rows.map(mapChat);
    },

    async getChatForIdentity(id, scope) {
      const [row] = await db
        .select()
        .from(chats)
        .where(
          and(
            eq(chats.id, id),
            eq(chats.ownerIdentityPrincipalId, scope.principalId),
            eq(chats.ownerIdentityRealmId, scope.realmId),
            eq(chats.evelandProjectId, scope.projectId),
          ),
        )
        .limit(1);
      return row ? mapChat(row) : null;
    },

    async listChatsForAppIdentity(scope) {
      const rows = await db
        .select()
        .from(chats)
        .where(
          and(
            or(
              eq(chats.ownerIdentityIssuer, scope.issuer),
              isNull(chats.ownerIdentityIssuer),
            ),
            eq(chats.ownerIdentityPrincipalId, scope.principalId),
            eq(chats.ownerIdentityRealmId, scope.realmId),
          ),
        )
        .orderBy(asc(chats.createdAt), asc(chats.id));
      return rows.map(mapChat);
    },

    async getChatForAppIdentity(id, scope) {
      const [row] = await db
        .select()
        .from(chats)
        .where(
          and(
            eq(chats.id, id),
            or(
              eq(chats.ownerIdentityIssuer, scope.issuer),
              isNull(chats.ownerIdentityIssuer),
            ),
            eq(chats.ownerIdentityPrincipalId, scope.principalId),
            eq(chats.ownerIdentityRealmId, scope.realmId),
          ),
        )
        .limit(1);
      return row ? mapChat(row) : null;
    },

    async claimChatsForClient(clientId, scope) {
      const claimed = await db
        .update(chats)
        .set({
          ownerIdentityIssuer: scope.issuer,
          ownerIdentityPrincipalId: scope.principalId,
          ownerIdentityRealmId: scope.realmId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(chats.ownerClientId, clientId),
            isNull(chats.ownerIdentityPrincipalId),
          ),
        )
        .returning({ id: chats.id });
      return claimed.length;
    },

    async appendEvent(input) {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.chatId}))`);

        if (input.sessionId !== undefined && input.streamIndex !== undefined) {
          const [existing] = await tx
            .select()
            .from(events)
            .where(
              and(
                eq(events.chatId, input.chatId),
                eq(events.sessionId, input.sessionId),
                eq(events.streamIndex, input.streamIndex),
                input.streamLineIndex === undefined
                  ? isNull(events.streamLineIndex)
                  : eq(events.streamLineIndex, input.streamLineIndex),
              ),
            )
            .limit(1);
          if (existing) {
            return mapEvent(existing);
          }
        }

        const eventIndex =
          input.eventIndex ??
          Number(
            (
              await tx
                .select({ value: sql<number>`coalesce(max(${events.eventIndex}), 0) + 1` })
                .from(events)
                .where(eq(events.chatId, input.chatId))
            )[0]?.value ?? 1,
          );
        const record: typeof events.$inferInsert = {
          id: createId("evt"),
          chatId: input.chatId,
          eventIndex,
          sessionId: input.sessionId,
          streamIndex: input.streamIndex,
          streamLineIndex: input.streamLineIndex,
          type: input.type,
          payloadJson: JSON.stringify(input.payload),
          createdAt: new Date(),
        };

        const [created] = await tx.insert(events).values(record).returning();

        if (input.sessionState) {
          await writeSessionState(tx, input.chatId, input.sessionState);
        }

        return mapEvent(created);
      });
    },

    async appendStreamLine(input) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.chatId}))`);
        const stored = await tx
          .select({ lineIndex: events.streamLineIndex })
          .from(events)
          .where(
            and(
              eq(events.chatId, input.chatId),
              eq(events.sessionId, input.sessionId),
              eq(events.streamIndex, input.line),
            ),
          );
        const storedIndexes = new Set(stored.map((row) => row.lineIndex));
        const missing = input.events.filter((event) => !storedIndexes.has(event.lineIndex));
        if (missing.length === 0) return;

        const [{ value: lastIndex } = { value: 0 }] = await tx
          .select({ value: sql<number>`coalesce(max(${events.eventIndex}), 0)` })
          .from(events)
          .where(eq(events.chatId, input.chatId));
        const createdAt = new Date();
        await tx.insert(events).values(
          missing.map((event, offset) => ({
            id: createId("evt"),
            chatId: input.chatId,
            eventIndex: Number(lastIndex) + offset + 1,
            sessionId: input.sessionId,
            streamIndex: input.line,
            streamLineIndex: event.lineIndex,
            type: event.type,
            payloadJson: JSON.stringify(event.payload),
            createdAt,
          })),
        );
        await writeSessionState(tx, input.chatId, input.sessionState);
      });
    },

    async listEvents(chatId) {
      const rows = await db
        .select()
        .from(events)
        .where(eq(events.chatId, chatId))
        .orderBy(asc(events.eventIndex), asc(events.id));
      return rows.map(mapEvent);
    },

    async listMessageTailEvents(chatIds, perChatLimit) {
      const byChat = new Map<string, EveEvent[]>();
      if (chatIds.length === 0 || perChatLimit <= 0) return byChat;

      const ranked = db
        .select({
          ...eventColumns,
          tailRank:
            sql<number>`row_number() over (partition by ${events.chatId} order by ${events.eventIndex} desc, ${events.id} desc)`.as(
              "tail_rank",
            ),
        })
        .from(events)
        .where(
          and(
            inArray(events.chatId, chatIds),
            inArray(events.type, MESSAGE_TEXT_EVENT_TYPES),
          ),
        )
        .as("ranked");

      const rows = await db
        .select({
          id: ranked.id,
          chatId: ranked.chatId,
          eventIndex: ranked.eventIndex,
          sessionId: ranked.sessionId,
          streamIndex: ranked.streamIndex,
          streamLineIndex: ranked.streamLineIndex,
          type: ranked.type,
          payloadJson: ranked.payloadJson,
          createdAt: ranked.createdAt,
        })
        .from(ranked)
        .where(lte(ranked.tailRank, perChatLimit))
        .orderBy(asc(ranked.chatId), asc(ranked.eventIndex), asc(ranked.id));

      for (const row of rows) {
        const existing = byChat.get(row.chatId);
        if (existing) existing.push(mapEvent(row));
        else byChat.set(row.chatId, [mapEvent(row)]);
      }
      return byChat;
    },

    async clearPendingUserMessage(chatId) {
      const [updated] = await db
        .update(chats)
        .set({ pendingUserMessage: null, updatedAt: new Date() })
        .where(eq(chats.id, chatId))
        .returning();

      if (!updated) {
        throw new Error(`Chat not found: ${chatId}`);
      }

      return mapChat(updated);
    },

    async updateChatSessionState(chatId, state, status) {
      const [updated] = await db
        .update(chats)
        .set({
          sessionStateJson: JSON.stringify(state),
          ...(status ? { status } : {}),
          updatedAt: new Date(),
        })
        .where(eq(chats.id, chatId))
        .returning();

      if (!updated) {
        throw new Error(`Chat not found: ${chatId}`);
      }

      return mapChat(updated);
    },

    async markSessionTurnFailed(chatId, sessionId) {
      await db
        .update(chats)
        .set({ status: "failed", updatedAt: new Date() })
        .where(
          and(
            eq(chats.id, chatId),
            sql`(${chats.sessionStateJson}::json->>'sessionId') = ${sessionId}`,
            eq(chats.status, "active"),
          ),
        );
    },

    async claimSessionCreate(chatId, leaseMs, replaceSessionId) {
      const now = new Date();
      const token = createId("claim");
      const [claimed] = await db
        .update(chats)
        .set({
          // Both the deadline and the test against it are the database's own
          // clock, so neither a contender's configuration nor a skewed app
          // server decides when someone else's claim is over.
          sessionCreateClaimExpiresAt: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
          sessionCreateClaimToken: token,
          // A mark an earlier attempt left is still waiting for proof about
          // that attempt; this one adds nothing to it and must not restart it.
          sessionCreateUnconfirmedAt: sql`coalesce(${chats.sessionCreateUnconfirmedAt}, ${now.toISOString()}::timestamptz)`,
          updatedAt: now,
        })
        .where(
          and(
            eq(chats.id, chatId),
            // A chat creates a session only while it has none, or in place of
            // exactly the one the caller decided may be replaced: a session
            // this write does not recognise may still be running, and a
            // second one would run beside it.
            replaceSessionId === undefined
              ? isNull(chats.sessionStateJson)
              : or(
                  isNull(chats.sessionStateJson),
                  sql`(${chats.sessionStateJson}::json->>'sessionId') = ${replaceSessionId}`,
                ),
            or(
              isNull(chats.sessionCreateClaimExpiresAt),
              lt(chats.sessionCreateClaimExpiresAt, sql`now()`),
            ),
          ),
        )
        .returning({ unconfirmedAt: chats.sessionCreateUnconfirmedAt });

      if (!claimed) return null;
      // The mark this write found is the one it kept; only a mark written by
      // this write reads back as this attempt's own timestamp.
      const inheritedUnconfirmed =
        claimed.unconfirmedAt?.getTime() !== now.getTime();
      return { token, inheritedUnconfirmed };
    },

    async hasSessionEnded(chatId, sessionId) {
      const [marked] = await db
        .select({ id: chats.id })
        .from(chats)
        .where(
          and(
            eq(chats.id, chatId),
            sql`(${chats.sessionStateJson}::json->>'sessionId') = ${sessionId}`,
            sql`${chats.sessionEndedAt} is not null`,
          ),
        )
        .limit(1);
      if (marked) return true;

      // A terminal event persisted before the ended mark existed still counts.
      const [row] = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.chatId, chatId),
            eq(events.sessionId, sessionId),
            inArray(events.type, ["session.ended", "session.failed", "session.completed"]),
          ),
        )
        .limit(1);

      return row !== undefined;
    },

    async markSessionActive(chatId, sessionId) {
      await db
        .update(chats)
        .set({ status: "active", updatedAt: new Date() })
        .where(
          and(
            eq(chats.id, chatId),
            sql`(${chats.sessionStateJson}::json->>'sessionId') = ${sessionId}`,
            isNull(chats.sessionEndedAt),
          ),
        );
    },

    async markSessionEnded(chatId, sessionId) {
      await db
        .update(chats)
        .set({
          sessionEndedAt: sql`coalesce(${chats.sessionEndedAt}, now())`,
          status: "failed",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(chats.id, chatId),
            sql`(${chats.sessionStateJson}::json->>'sessionId') = ${sessionId}`,
            sql`${chats.status} <> 'completed'`,
          ),
        );
    },

    async commitSessionCreate(chatId, token, state) {
      return updateHeldClaim(chatId, token, {
        sessionStateJson: JSON.stringify(state),
        sessionEndedAt: null,
        status: "active",
        // A stored session ID is the proof the unconfirmed mark was waiting
        // for, and this claim has nothing left to do.
        sessionCreateUnconfirmedAt: null,
      });
    },

    async liveSessionCreateClaims(chatIds) {
      if (chatIds.length === 0) return new Set();
      const rows = await db
        .select({ id: chats.id })
        .from(chats)
        .where(
          and(
            inArray(chats.id, chatIds),
            gt(chats.sessionCreateClaimExpiresAt, sql`now()`),
          ),
        );

      return new Set(rows.map((row) => row.id));
    },

    async failSessionCreate(chatId, token, outcome = {}) {
      return updateHeldClaim(chatId, token, {
        status: "failed",
        ...(outcome.clearUnconfirmed ? { sessionCreateUnconfirmedAt: null } : {}),
      });
    },

    async releaseSessionCreateClaim(chatId, token, outcome = {}) {
      await updateHeldClaim(
        chatId,
        token,
        outcome.clearUnconfirmed ? { sessionCreateUnconfirmedAt: null } : {},
      );
    },
  };
}
