import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { createRepository, DuplicateAgentUrlError } from "@/db/repository";
import type { DbClient } from "@/db/client";
import { chats, events } from "@/db/schema";
import { createTestDbHandle, type TestDbHandle } from "@/test/db";

describe("repository", () => {
  let testDb: TestDbHandle;
  let db: DbClient;

  beforeEach(async () => {
    testDb = await createTestDbHandle();
    db = testDb.db;
  });

  afterEach(async () => {
    await testDb.close();
  });

  it("only lets the claim's own holder release it", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Claimed Agent",
      baseUrl: "https://claimed.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Claimed",
      pendingUserMessage: "Run this once",
    });
    const first = await repository.claimSessionCreate(chat.id, 60_000);
    expect(first?.token).toMatch(/^claim_[a-f0-9]{16}$/);
    expect(first?.inheritedUnconfirmed).toBe(false);
    // A live claim is nobody else's to take, however short the lease the
    // contender would have asked for.
    await expect(repository.claimSessionCreate(chat.id, 1)).resolves.toBeNull();

    // A claim whose own deadline has passed is what a handler that is gone
    // leaves behind.
    await repository.releaseSessionCreateClaim(chat.id, first!.token);
    const expired = await repository.claimSessionCreate(chat.id, -1_000);
    expect(expired?.token).not.toBe(first!.token);
    const second = await repository.claimSessionCreate(chat.id, 60_000);
    expect(second?.token).not.toBe(expired!.token);

    // The displaced holder must not be able to drop the claim that replaced
    // its own, which would admit a third create.
    await repository.releaseSessionCreateClaim(chat.id, expired!.token);
    const stillClaimed = await repository.getChat(chat.id);
    expect(stillClaimed?.sessionCreateClaimToken).toBe(second!.token);
    expect(stillClaimed?.sessionCreateClaimExpiresAt).toBeInstanceOf(Date);

    await repository.releaseSessionCreateClaim(chat.id, second!.token);
    const released = await repository.getChat(chat.id);
    expect(released?.sessionCreateClaimToken).toBeNull();
    expect(released?.sessionCreateClaimExpiresAt).toBeNull();
    // Releasing a claim never clears what only proof may clear.
    expect(released?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);
  });

  it("lets only the chat's live session move its cursor, and only forward", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Cursor Agent",
      baseUrl: "https://cursor.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({ agentConnectionId: agent.id, title: "Cursor" });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_new", streamIndex: 4 }, "active");
    const line = (sessionId: string, at: number, status?: "failed") => ({
      chatId: chat.id,
      sessionId,
      line: at,
      events: [{ type: "turn.settled", lineIndex: 0, payload: { type: "turn.settled" } }],
      sessionState: { state: { sessionId, streamIndex: at + 1 }, ...(status ? { status } : {}) },
    });

    // A stream of the replaced session ends late, reporting its failure.
    await repository.appendStreamLine(line("ses_old", 9, "failed"));
    // A read that started behind the live cursor stores an older line.
    await repository.appendStreamLine(line("ses_new", 1));

    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionState).toEqual({ sessionId: "ses_new", streamIndex: 4 });
    expect(stored?.status).toBe("active");

    await repository.appendStreamLine(line("ses_new", 4));
    expect((await repository.getChat(chat.id))?.sessionState).toEqual({
      sessionId: "ses_new",
      streamIndex: 5,
    });
  });

  it("reactivates a chat only for its live, unended session", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Active Agent",
      baseUrl: "https://active.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({ agentConnectionId: agent.id, title: "Active" });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_live", streamIndex: 7 }, "failed");

    await repository.markSessionActive(chat.id, "ses_replaced");
    expect((await repository.getChat(chat.id))?.status).toBe("failed");

    await repository.markSessionActive(chat.id, "ses_live");
    const active = await repository.getChat(chat.id);
    expect(active?.status).toBe("active");
    expect(active?.sessionState).toEqual({ sessionId: "ses_live", streamIndex: 7 });

    await repository.markSessionEnded(chat.id, "ses_live");
    await repository.markSessionActive(chat.id, "ses_live");
    expect((await repository.getChat(chat.id))?.status).toBe("failed");
  });

  it("keeps a displaced create from persisting over the claim that replaced it", async () => {
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Displaced Agent",
      baseUrl: "https://displaced.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Displaced",
      pendingUserMessage: "Run this once",
    });

    const displaced = await repository.claimSessionCreate(chat.id, -1_000);
    const holder = await repository.claimSessionCreate(chat.id, 60_000);
    expect(holder?.token).not.toBe(displaced!.token);

    // The displaced handler's answer arrives after the takeover. Neither what
    // it learned nor what it created is the chat's state any more.
    await expect(
      repository.commitSessionCreate(chat.id, displaced!.token, {
        sessionId: "ses_late",
        streamIndex: 0,
      }),
    ).resolves.toBeNull();
    await expect(
      repository.failSessionCreate(chat.id, displaced!.token, { clearUnconfirmed: true }),
    ).resolves.toBeNull();
    const untouched = await repository.getChat(chat.id);
    expect(untouched?.sessionState).toBeNull();
    expect(untouched?.sessionCreateClaimToken).toBe(holder!.token);
    expect(untouched?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);
    expect(untouched?.status).toBe("active");

    const committed = await repository.commitSessionCreate(chat.id, holder!.token, {
      sessionId: "ses_holder",
      streamIndex: 0,
    });
    expect(committed).toMatchObject({
      sessionState: { sessionId: "ses_holder", streamIndex: 0 },
      status: "active",
    });
    expect(committed?.sessionCreateClaimToken).toBeNull();
    expect(committed?.sessionCreateUnconfirmedAt).toBeNull();
  });

  it("keeps the mark an earlier attempt left when a later claim is taken", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Marked Agent",
      baseUrl: "https://marked.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Marked",
      pendingUserMessage: "Run this once",
    });

    // The first attempt ends without a verdict: its mark stays behind.
    const first = await repository.claimSessionCreate(chat.id, 60_000);
    await repository.failSessionCreate(chat.id, first!.token);
    const marked = await repository.getChat(chat.id);
    const markedAt = marked?.sessionCreateUnconfirmedAt;
    expect(markedAt).toBeInstanceOf(Date);
    expect(marked?.sessionCreateClaimToken).toBeNull();
    expect(marked?.status).toBe("failed");

    // The retry finds that mark and reports it as not its own to clear; the
    // timestamp it carries is the first attempt's, not the retry's.
    const retry = await repository.claimSessionCreate(chat.id, 60_000);
    expect(retry?.inheritedUnconfirmed).toBe(true);
    expect((await repository.getChat(chat.id))?.sessionCreateUnconfirmedAt).toEqual(markedAt);

    // A refusal of the retry settles only the retry.
    await repository.failSessionCreate(chat.id, retry!.token, { clearUnconfirmed: false });
    const still = await repository.getChat(chat.id);
    expect(still?.sessionCreateUnconfirmedAt).toEqual(markedAt);
    expect(still?.sessionCreateClaimToken).toBeNull();

    // Only a session commits the mark away.
    const last = await repository.claimSessionCreate(chat.id, 60_000);
    const committed = await repository.commitSessionCreate(chat.id, last!.token, {
      sessionId: "ses_committed",
      streamIndex: 0,
    });
    expect(committed?.sessionCreateUnconfirmedAt).toBeNull();
    expect(committed?.sessionEndedAt).toBeNull();
  });

  it("marks a turn failure only on the chat's live, active session", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Failure Agent",
      baseUrl: "https://failure.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({ agentConnectionId: agent.id, title: "Failure" });
    const claim = await repository.claimSessionCreate(chat.id, 60_000);
    await repository.commitSessionCreate(chat.id, claim!.token, {
      sessionId: "ses_live",
      streamIndex: 0,
    });

    // A late failure about a session the chat has replaced records nothing.
    await repository.markSessionTurnFailed(chat.id, "ses_replaced");
    expect((await repository.getChat(chat.id))?.status).toBe("active");

    await repository.markSessionTurnFailed(chat.id, "ses_live");
    expect((await repository.getChat(chat.id))?.status).toBe("failed");

    await repository.updateChatSessionState(chat.id, { sessionId: "ses_live", streamIndex: 3 }, "completed");
    await repository.markSessionTurnFailed(chat.id, "ses_live");
    expect((await repository.getChat(chat.id))?.status).toBe("completed");
  });

  it("records the stored session as ended only while the chat still holds it", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Ended Agent",
      baseUrl: "https://ended.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Ended",
      pendingUserMessage: "Run this once",
    });
    const claim = await repository.claimSessionCreate(chat.id, 60_000);
    await repository.commitSessionCreate(chat.id, claim!.token, {
      sessionId: "ses_gone",
      streamIndex: 0,
    });

    // News about a session the chat never held records nothing.
    await repository.markSessionEnded(chat.id, "ses_other");
    await expect(repository.hasSessionEnded(chat.id, "ses_gone")).resolves.toBe(false);
    expect((await repository.getChat(chat.id))?.sessionEndedAt).toBeNull();

    await repository.markSessionEnded(chat.id, "ses_gone");
    const ended = await repository.getChat(chat.id);
    expect(ended?.sessionEndedAt).toBeInstanceOf(Date);
    expect(ended?.status).toBe("failed");
    expect(ended?.sessionState).toEqual({ sessionId: "ses_gone", streamIndex: 0 });
    await expect(repository.hasSessionEnded(chat.id, "ses_gone")).resolves.toBe(true);

    // The replacement names exactly the ended session, and starts clean.
    await expect(repository.claimSessionCreate(chat.id, 60_000)).resolves.toBeNull();
    const replacement = await repository.claimSessionCreate(chat.id, 60_000, "ses_gone");
    const committed = await repository.commitSessionCreate(chat.id, replacement!.token, {
      sessionId: "ses_next",
      streamIndex: 0,
    });
    expect(committed?.sessionEndedAt).toBeNull();
    expect(committed?.status).toBe("active");
  });

  it("marks the session ended when its stream stores a terminal event", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Terminal Agent",
      baseUrl: "https://terminal.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Terminal",
      pendingUserMessage: "Run this once",
    });
    const claim = await repository.claimSessionCreate(chat.id, 60_000);
    await repository.commitSessionCreate(chat.id, claim!.token, {
      sessionId: "ses_terminal",
      streamIndex: 0,
    });

    await repository.appendEvent({
      chatId: chat.id,
      sessionId: "ses_terminal",
      streamIndex: 0,
      type: "session.failed",
      payload: { type: "session.failed", data: { error: "boom" } },
      sessionState: {
        state: { sessionId: "ses_terminal", streamIndex: 1 },
        status: "failed",
      },
    });

    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionEndedAt).toBeInstanceOf(Date);
    expect(stored?.status).toBe("failed");
  });

  it("creates and lists agent connections", async () => {
    const repository = createRepository(db);

    const created = await repository.createAgentConnection({
      name: "Support Agent",
      baseUrl: "https://support.example.com",
      authType: "none",
    });

    expect(created).toMatchObject({
      name: "Support Agent",
      baseUrl: "https://support.example.com",
      authType: "none",
      authConfigEncrypted: null,
      status: "unknown",
    });
    expect(created.id).toMatch(/^agent_[a-f0-9]{16}$/);
    expect(created.createdAt).toBeInstanceOf(Date);
    expect(created.updatedAt).toBeInstanceOf(Date);

    const listed = await repository.listAgentConnections();
    expect(listed).toEqual([created]);
  });

  it("rejects duplicate agent URLs", async () => {
    const repository = createRepository(db);
    const baseUrl = "https://duplicate.example.com";

    await repository.createAgentConnection({
      name: "First Agent",
      baseUrl,
      authType: "none",
    });

    await expect(
      repository.createAgentConnection({
        name: "Second Agent",
        baseUrl,
        authType: "bearer",
        authConfigEncrypted: "encrypted-token",
      }),
    ).rejects.toThrow();
    await expect(repository.listAgentConnections()).resolves.toHaveLength(1);
  });

  it("returns null for a missing agent connection", async () => {
    const repository = createRepository(db);

    await expect(repository.getAgentConnection("agent_missing")).resolves.toBeNull();
  });

  it("updates agent connection details without changing its identity", async () => {
    const repository = createRepository(db);
    const created = await repository.createAgentConnection({
      name: "Old Agent",
      baseUrl: "https://old.example.com",
      authType: "none",
    });
    await repository.updateAgentHealth(created.id, {
      status: "healthy",
      lastCheckedAt: new Date("2026-07-14T01:00:00.000Z"),
    });

    const updated = await repository.updateAgentConnection(created.id, {
      name: "New Agent",
      baseUrl: "https://new.example.com",
      authType: "bearer",
      authConfigEncrypted: "encrypted-token",
    });

    expect(updated).toMatchObject({
      id: created.id,
      name: "New Agent",
      baseUrl: "https://new.example.com",
      authType: "bearer",
      authConfigEncrypted: "encrypted-token",
      status: "unknown",
      lastCheckedAt: null,
      createdAt: created.createdAt,
    });
  });

  it("rejects an update to another agent URL", async () => {
    const repository = createRepository(db);
    const first = await repository.createAgentConnection({
      name: "First",
      baseUrl: "https://first.example.com",
      authType: "none",
    });
    await repository.createAgentConnection({
      name: "Second",
      baseUrl: "https://second.example.com",
      authType: "none",
    });

    await expect(
      repository.updateAgentConnection(first.id, {
        name: "First",
        baseUrl: "https://second.example.com",
        authType: "none",
        authConfigEncrypted: null,
      }),
    ).rejects.toBeInstanceOf(DuplicateAgentUrlError);
  });

  it("returns missing results for unknown agent mutations", async () => {
    const repository = createRepository(db);

    await expect(
      repository.updateAgentConnection("agent_missing", {
        name: "Missing",
        baseUrl: "https://missing.example.com",
        authType: "none",
        authConfigEncrypted: null,
      }),
    ).resolves.toBeNull();
    await expect(repository.deleteAgentConnection("agent_missing")).resolves.toBe(false);
  });

  it("deletes an agent connection and cascades its chat data", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Disposable",
      baseUrl: "https://disposable.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Delete me",
    });
    await repository.appendEvent({
      chatId: chat.id,
      eventIndex: 0,
      type: "message.completed",
      payload: { message: "gone" },
    });
    await expect(repository.deleteAgentConnection(agent.id)).resolves.toBe(true);
    await expect(repository.getAgentConnection(agent.id)).resolves.toBeNull();
    await expect(db.select().from(chats)).resolves.toEqual([]);
    await expect(db.select().from(events)).resolves.toEqual([]);
  });

  it("updates agent health independently of connection details", async () => {
    const repository = createRepository(db);
    const created = await repository.createAgentConnection({
      name: "Billing Agent",
      baseUrl: "https://billing.example.com",
      authType: "bearer",
      authConfigEncrypted: "encrypted-token",
    });
    const checkedAt = new Date("2026-07-09T10:11:12.000Z");

    const updated = await repository.updateAgentHealth(created.id, {
      status: "healthy",
      lastCheckedAt: checkedAt,
    });

    expect(updated).toMatchObject({
      id: created.id,
      name: "Billing Agent",
      baseUrl: "https://billing.example.com",
      authType: "bearer",
      authConfigEncrypted: "encrypted-token",
      status: "healthy",
      lastCheckedAt: checkedAt,
    });
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());

    await expect(repository.updateAgentHealth(created.id, { status: "unreachable", lastCheckedAt: null })).resolves.toMatchObject({
      id: created.id,
      status: "unreachable",
      lastCheckedAt: null,
    });
  });

  it("throws when updating missing records", async () => {
    const repository = createRepository(db);

    await expect(repository.updateAgentHealth("agent_missing", { status: "healthy" })).rejects.toThrow(
      "Agent connection not found",
    );
    await expect(
      repository.updateChatSessionState("chat_missing", { sessionId: "session-123" }),
    ).rejects.toThrow("Chat not found");
  });

  it("stores chat session state separately from raw Eve event history", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Support Agent",
      baseUrl: "https://support.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({ agentConnectionId: agent.id, title: "Help me" });

    expect(chat).toMatchObject({
      agentConnectionId: agent.id,
      title: "Help me",
      sessionState: null,
      status: "active",
    });

    const firstEvent = await repository.appendEvent({
      chatId: chat.id,
      eventIndex: 0,
      type: "message.received",
      payload: { type: "message.received", data: { message: "Hello" } },
    });
    const secondEvent = await repository.appendEvent({
      chatId: chat.id,
      eventIndex: 1,
      type: "message.completed",
      payload: { type: "message.completed", data: { message: "Hi there" } },
    });

    const state = { sessionId: "session-123", continuationToken: "obsolete", streamIndex: 2 };
    const updatedChat = await repository.updateChatSessionState(chat.id, state);
    const normalizedState = { sessionId: "session-123", streamIndex: 2 };

    expect(updatedChat.sessionState).toEqual(normalizedState);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      id: chat.id,
      sessionState: normalizedState,
    });
    await expect(repository.listEvents(chat.id)).resolves.toEqual([firstEvent, secondEvent]);
  });

  it("isolates chats by principal, realm, and Eveland project", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Identity Agent",
      baseUrl: "https://identity.example.com",
      authType: "none",
      evelandProjectId: "project_support",
    });
    const owned = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Owned conversation",
      ownerIdentityPrincipalId: "ipr_user_1",
      ownerIdentityRealmId: "irl_account_1",
      evelandProjectId: "project_support",
    });
    await repository.createChat({
      agentConnectionId: agent.id,
      title: "Other realm",
      ownerIdentityPrincipalId: "ipr_user_1",
      ownerIdentityRealmId: "irl_account_2",
      evelandProjectId: "project_support",
    });
    await repository.createChat({
      agentConnectionId: agent.id,
      title: "Legacy owner-null",
    });

    const scope = {
      principalId: "ipr_user_1",
      realmId: "irl_account_1",
      projectId: "project_support",
    };
    await expect(repository.listChatsForIdentity(scope)).resolves.toEqual([owned]);
    await expect(repository.getChatForIdentity(owned.id, scope)).resolves.toEqual(owned);
    await expect(
      repository.getChatForIdentity(owned.id, { ...scope, principalId: "ipr_user_2" }),
    ).resolves.toBeNull();
    await expect(
      repository.getChatForIdentity(owned.id, { ...scope, realmId: "irl_account_2" }),
    ).resolves.toBeNull();
    await expect(
      repository.getChatForIdentity(owned.id, { ...scope, projectId: "project_other" }),
    ).resolves.toBeNull();
  });

  it("upserts managed Catalog Agents by issuer and Project while preserving history", async () => {
    const repository = createRepository(db);
    const first = await repository.upsertCatalogAgent({
      identityIssuer: "https://eveland.example.com",
      evelandProjectId: "project_support",
      name: "Support",
      description: "Answers support questions.",
      baseUrl: "https://support-v1.agents.example.com",
    });
    const chat = await repository.createChat({
      agentConnectionId: first.id,
      title: "Keep this history",
      ownerIdentityIssuer: "https://eveland.example.com",
      ownerIdentityPrincipalId: "ipr_user_1",
      ownerIdentityRealmId: "irl_account_1",
      evelandProjectId: "project_support",
    });
    const updated = await repository.upsertCatalogAgent({
      identityIssuer: "https://eveland.example.com",
      evelandProjectId: "project_support",
      name: "Support Agent",
      description: "Updated description.",
      baseUrl: "https://support-v2.agents.example.com",
    });

    expect(updated).toMatchObject({
      id: first.id,
      source: "managed",
      identityIssuer: "https://eveland.example.com",
      evelandProjectId: "project_support",
      baseUrl: "https://support-v2.agents.example.com",
    });

    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      id: chat.id,
      title: "Keep this history",
    });
  });

  it("lists historical chats by app identity after Catalog availability changes", async () => {
    const repository = createRepository(db);
    const agent = await repository.upsertCatalogAgent({
      identityIssuer: "https://eveland.example.com",
      evelandProjectId: "project_support",
      name: "Support",
      description: null,
      baseUrl: "https://support.agents.example.com",
    });
    const owned = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Historical conversation",
      ownerIdentityIssuer: "https://eveland.example.com",
      ownerIdentityPrincipalId: "ipr_user_1",
      ownerIdentityRealmId: "irl_account_1",
      evelandProjectId: "project_support",
    });

    await expect(
      repository.listChatsForAppIdentity({
        issuer: "https://eveland.example.com",
        principalId: "ipr_user_1",
        realmId: "irl_account_1",
      }),
    ).resolves.toEqual([owned]);
    await expect(
      repository.listChatsForAppIdentity({
        issuer: "https://other.example.com",
        principalId: "ipr_user_1",
        realmId: "irl_account_1",
      }),
    ).resolves.toEqual([]);
  });

  it("keeps pre-App-Token chat history readable for the configured issuer", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Legacy Support",
      baseUrl: "https://legacy-support.example.com",
      authType: "none",
      evelandProjectId: "project_support",
    });
    const legacy = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Before App Tokens",
      ownerIdentityPrincipalId: "ipr_user_1",
      ownerIdentityRealmId: "irl_account_1",
      evelandProjectId: "project_support",
    });

    await expect(
      repository.listChatsForAppIdentity({
        issuer: "https://eveland.example.com",
        principalId: "ipr_user_1",
        realmId: "irl_account_1",
      }),
    ).resolves.toEqual([legacy]);
  });

  it("reads a capped text-event tail for many chats in one pass", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Tail Agent",
      baseUrl: "https://tail.example.com",
      authType: "none",
    });
    const first = await repository.createChat({
      agentConnectionId: agent.id,
      title: "First",
    });
    const second = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Second",
    });
    for (const chat of [first, second]) {
      for (let index = 0; index < 5; index += 1) {
        await repository.appendEvent({
          chatId: chat.id,
          eventIndex: index * 2,
          type: "message.completed",
          payload: { type: "message.completed", data: { message: `${chat.title} ${index}` } },
        });
        // Interleaved non-text events must not consume the tail budget.
        await repository.appendEvent({
          chatId: chat.id,
          eventIndex: index * 2 + 1,
          type: "step.started",
          payload: { type: "step.started", data: { stepIndex: index } },
        });
      }
    }

    const tails = await repository.listMessageTailEvents([first.id, second.id], 2);

    expect([...tails.keys()].sort()).toEqual([first.id, second.id].sort());
    expect(tails.get(first.id)?.map((event) => event.eventIndex)).toEqual([6, 8]);
    expect(tails.get(second.id)?.map((event) => event.type)).toEqual([
      "message.completed",
      "message.completed",
    ]);
    await expect(repository.listMessageTailEvents([], 32)).resolves.toEqual(new Map());
  });

  it("deduplicates replayed remote events by session cursor", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Support Agent",
      baseUrl: "https://support.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({ agentConnectionId: agent.id, title: "Replay" });
    const eventInput = {
      chatId: chat.id,
      sessionId: "ses_1",
      streamIndex: 0,
      type: "message.received",
      payload: { type: "message.received", data: { message: "First" } },
    } as const;

    const first = await repository.appendEvent(eventInput);
    const replay = await repository.appendEvent(eventInput);

    expect(replay).toEqual(first);
    await expect(repository.listEvents(chat.id)).resolves.toEqual([first]);
  });

  it("fails fast on corrupted stored chat session state", async () => {
    const repository = createRepository(db);
    const agent = await repository.createAgentConnection({
      name: "Support Agent",
      baseUrl: "https://support.example.com",
      authType: "none",
    });
    const chat = await repository.createChat({ agentConnectionId: agent.id, title: "Corrupt state" });

    await db
      .update(chats)
      .set({ sessionStateJson: JSON.stringify({ streamIndex: 1 }) })
      .where(eq(chats.id, chat.id));

    await expect(repository.getChat(chat.id)).rejects.toThrow("Stored chat session state is invalid");
  });
});
