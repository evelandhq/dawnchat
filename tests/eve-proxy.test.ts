import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveAppBrowserSession } from "@/app-session";
import { setDbClientForTests } from "@/db/provider";
import { createRepository } from "@/db/repository";
import { chats } from "@/db/schema";
import { Client } from "eve/client";

import {
  EXPIRED_SESSION_HISTORY_BODY,
  startFakeEveServer,
  STRANDED_SESSION_BODY,
  type FakeEveServer,
} from "@/eve/fake-eve-server.test-helper";
import {
  CallerTokenError,
  setCallerTokenVerifierForTests,
  type CallerTokenVerifier,
} from "@/identity/server";
import { createTestDbHandle, type TestDbHandle } from "@/test/db";
import {
  completedTurn,
  modelStarted,
  replyText,
  sessionEnded,
  sessionStarted,
  textDelta,
  userMessage,
} from "@/eve/fake-eve-stream.test-helper";
import { encryptAuthConfig } from "@/eve/auth";

type RouteContext<TParams extends Record<string, string>> = {
  params: Promise<TParams>;
};

type PostRoute<TParams extends Record<string, string>> = (
  request: Request,
  context: RouteContext<TParams>,
) => Promise<Response>;

type GetRoute<TParams extends Record<string, string>> = (
  request: Request,
  context: RouteContext<TParams>,
) => Promise<Response>;

type SessionOperationRoute = (
  request: Request,
  context: {
    params: Promise<{ chatId: string; sessionPath: string[] }>;
  },
) => Promise<Response>;

async function loadProxyRoutes(): Promise<{
  createSession: PostRoute<{ chatId: string }>;
  continueSession: PostRoute<{ chatId: string; sessionId: string }>;
  cancelSession: PostRoute<{ chatId: string; sessionId: string }>;
  streamSession: GetRoute<{ chatId: string; sessionId: string }>;
}> {
  const modules = await Promise.all([
    loadRouteModule("../src/app/api/chats/[chatId]/agent/eve/v1/session/route.ts"),
    loadRouteModule("../src/app/api/chats/[chatId]/agent/eve/v1/session/[...sessionPath]/route.ts"),
  ]);

  expect(
    modules.every(Boolean),
    "the create-session and catch-all session operation routes should exist",
  ).toBe(true);
  const [createModule, sessionOperationModule] = modules;
  if (!createModule || !sessionOperationModule) {
    throw new Error("Per-chat Eve proxy routes are missing");
  }
  const postSessionOperation =
    sessionOperationModule.POST as SessionOperationRoute;
  const getSessionOperation =
    sessionOperationModule.GET as SessionOperationRoute;

  return {
    createSession: createModule.POST as PostRoute<{ chatId: string }>,
    continueSession: (request, context) =>
      context.params.then(({ chatId, sessionId }) =>
        postSessionOperation(request, {
          params: Promise.resolve({ chatId, sessionPath: [sessionId] }),
        }),
      ),
    cancelSession: (request, context) =>
      context.params.then(({ chatId, sessionId }) =>
        postSessionOperation(request, {
          params: Promise.resolve({
            chatId,
            sessionPath: [sessionId, "cancel"],
          }),
        }),
      ),
    streamSession: (request, context) =>
      context.params.then(({ chatId, sessionId }) =>
        getSessionOperation(request, {
          params: Promise.resolve({
            chatId,
            sessionPath: [sessionId, "stream"],
          }),
        }),
      ),
  };
}

async function loadRouteModule(relativePath: string): Promise<Record<string, unknown> | null> {
  try {
    return (await import(/* @vite-ignore */ new URL(relativePath, import.meta.url).href)) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && /Cannot find|Unknown file extension|Failed to load/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}

describe("per-chat Eve protocol proxy", () => {
  const servers: FakeEveServer[] = [];
  let testDb: TestDbHandle;

  beforeEach(async () => {
    testDb = await createTestDbHandle();
    setDbClientForTests(testDb.db);
    setCallerTokenVerifierForTests(testVerifier);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setDbClientForTests(null);
    setCallerTokenVerifierForTests(null);
    await testDb.close();
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  /**
   * Waits for the in-flight create to hold its claim, then expires and re-takes
   * it — what a request meets when the handler before it stalled past its own
   * deadline. Returns the successor's token.
   */
  async function takeOverCreateClaim(
    repository: ReturnType<typeof createRepository>,
    chatId: string,
  ): Promise<string> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const current = await repository.getChat(chatId);
      if (current?.sessionCreateClaimToken) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await testDb.db
      .update(chats)
      .set({ sessionCreateClaimExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(chats.id, chatId));
    const claim = await repository.claimSessionCreate(chatId, 60_000);
    if (!claim) throw new Error(`No create claim to take over for ${chatId}`);
    return claim.token;
  }

  async function fakeServer(options?: Parameters<typeof startFakeEveServer>[0]): Promise<FakeEveServer> {
    const server = await startFakeEveServer(options);
    servers.push(server);
    return server;
  }

  it("proxies an anonymous browser-session chat without an Eveland token", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Public Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const session = resolveAppBrowserSession(
      new Request("http://localhost/api/chats"),
    );
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Hello",
      pendingUserMessage: "Hello",
      ownerClientId: session.clientId,
      evelandProjectId: "project_support",
    });
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: {
          cookie: session.setCookie!.split(";")[0]!,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: "Hello",
          operationId: "untrusted-browser-operation",
        }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(202);
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.requests[0]?.body).toEqual({ message: "Hello" });
  });

  it("reuses one stable operation id when an authenticated create is retried", async () => {
    const server = await fakeServer({ failFirstCreateResponseAfterCommit: true });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Recoverable Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Recover create",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    const routes = await loadProxyRoutes();

    const createRequest = () =>
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          message: "Run this once",
          operationId: "untrusted-browser-operation",
        }),
      });

    const ambiguous = await routes.createSession(
      createRequest(),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(ambiguous.status).toBe(500);
    await expect(ambiguous.json()).resolves.toMatchObject({
      errorId: "err_ambiguous_session_create",
      ok: false,
    });
    const ambiguousChat = await repository.getChat(chat.id);
    expect(ambiguousChat).toMatchObject({
      pendingUserMessage: "Run this once",
      sessionState: null,
      status: "failed",
    });
    // The 500 says nothing about the workflow Eve committed, so the chat
    // stays marked and only an explicit retry may send the message again.
    expect(ambiguousChat?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);

    const recovered = await routes.createSession(
      createRequest(),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(recovered.status).toBe(202);
    await expect(recovered.json()).resolves.toMatchObject({ sessionId: "ses_1" });
    const creates = server.requests.filter(
      (request) => request.method === "POST" && request.path === "/eve/v1/session",
    );
    expect(creates).toHaveLength(2);
    const operationIds = creates.map(
      (request) => (request.body as { operationId?: unknown }).operationId,
    );
    expect(operationIds[0]).toEqual(expect.any(String));
    expect(operationIds[0]).not.toBe("untrusted-browser-operation");
    expect(operationIds[0]).not.toContain(chat.id);
    expect(operationIds[1]).toBe(operationIds[0]);
    expect(creates.map((request) => request.body)).toEqual([
      { message: "Run this once", operationId: operationIds[0] },
      { message: "Run this once", operationId: operationIds[0] },
    ]);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      pendingUserMessage: null,
      sessionCreateUnconfirmedAt: null,
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
      status: "active",
    });
  });

  it("lets only one concurrent create for a chat reach the Agent", async () => {
    // An anonymous chat has no operationId to fall back on, so nothing but
    // the claim stands between two concurrent creates and two sessions.
    const server = await fakeServer({ createSessionDelayMs: 60 });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Public Eve",
      baseUrl: server.baseUrl,
      authType: "none",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const session = resolveAppBrowserSession(
      new Request("http://localhost/api/chats"),
    );
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Concurrent create",
      pendingUserMessage: "Run this once",
      ownerClientId: session.clientId,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();
    const create = () =>
      routes.createSession(
        new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
          method: "POST",
          headers: {
            cookie: session.setCookie!.split(";")[0]!,
            "content-type": "application/json",
          },
          body: JSON.stringify({ message: "Run this once" }),
        }),
        { params: Promise.resolve({ chatId: chat.id }) },
      );

    const [first, second] = await Promise.all([create(), create()]);

    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([202, 409]);
    const refused = first.status === 409 ? first : second;
    await expect(refused.json()).resolves.toEqual({
      error: "A session create for this chat is already in progress",
    });
    const creates = server.requests.filter(
      (request) => request.method === "POST" && request.path === "/eve/v1/session",
    );
    expect(creates).toHaveLength(1);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      pendingUserMessage: null,
      sessionCreateClaimExpiresAt: null,
      sessionCreateUnconfirmedAt: null,
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
      status: "active",
    });
  });

  it("names the same operation for a custom-header Agent across an ambiguous create", async () => {
    // A custom auth function resolves `X-Agent-Key` into a named principal,
    // so Eve honours an operationId for it exactly like a bearer token.
    const server = await fakeServer({
      authenticatedHeader: "x-agent-key",
      failFirstCreateResponseAfterCommit: true,
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Header Eve",
      baseUrl: server.baseUrl,
      authType: "header",
      authConfigEncrypted: encryptAuthConfig({
        headerName: "X-Agent-Key",
        headerValue: "agent-key",
      }),
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const session = resolveAppBrowserSession(
      new Request("http://localhost/api/chats"),
    );
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Header create",
      pendingUserMessage: "Run this once",
      ownerClientId: session.clientId,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();
    const create = () =>
      routes.createSession(
        new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
          method: "POST",
          headers: {
            cookie: session.setCookie!.split(";")[0]!,
            "content-type": "application/json",
          },
          body: JSON.stringify({ message: "Run this once" }),
        }),
        { params: Promise.resolve({ chatId: chat.id }) },
      );

    const ambiguous = await create();

    expect(ambiguous.status).toBe(500);
    const marked = await repository.getChat(chat.id);
    expect(marked?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);
    expect(marked?.sessionCreateClaimExpiresAt).toBeNull();

    const recovered = await create();

    expect(recovered.status).toBe(202);
    const creates = server.requests.filter(
      (request) => request.method === "POST" && request.path === "/eve/v1/session",
    );
    expect(creates).toHaveLength(2);
    const operationIds = creates.map(
      (request) => (request.body as { operationId?: unknown }).operationId,
    );
    expect(operationIds[0]).toEqual(expect.any(String));
    expect(operationIds[1]).toBe(operationIds[0]);
    // One committed operation, so the retry adopts its session instead of
    // running the first message a second time.
    await expect(recovered.json()).resolves.toMatchObject({ sessionId: "ses_1" });
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      pendingUserMessage: null,
      sessionCreateClaimExpiresAt: null,
      sessionCreateUnconfirmedAt: null,
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
      status: "active",
    });
  });

  it("refuses to create a second session for a chat whose turn failed", async () => {
    const server = await fakeServer({ failContinueSession: true });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Failing turn Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Failed turn",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();
    const body = JSON.stringify({ message: "Run this once" });
    const create = () =>
      routes.createSession(
        new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
          method: "POST",
          headers: callerHeaders({ "content-type": "application/json" }),
          body,
        }),
        { params: Promise.resolve({ chatId: chat.id }) },
      );

    expect((await create()).status).toBe(202);

    // A continuation that fails leaves the chat failed while it still owns
    // ses_1, which used to make the create route eligible again.
    const continued = await routes.continueSession(
      new Request(
        `http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`,
        {
          method: "POST",
          headers: callerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ message: "And again" }),
        },
      ),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );
    expect(continued.status).toBe(500);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
      status: "failed",
    });

    const second = await create();

    expect(second.status).toBe(409);
    await expect(second.json()).resolves.toEqual({
      error: "Chat already has an Eve session",
    });
    const creates = server.requests.filter(
      (request) => request.method === "POST" && request.path === "/eve/v1/session",
    );
    expect(creates).toHaveLength(1);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
    });
  });

  it("replaces a session Eve says is no longer active", async () => {
    // Past the activation retries the proxy spends on it, Eve is still
    // answering that the session is gone — a lost workflow, not a slow start.
    const server = await fakeServer({
      anonymousPrincipal: true,
      continueSessionNotActiveCount: 10,
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Restarted Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Lost session",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();
    const create = () =>
      routes.createSession(
        new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
          method: "POST",
          headers: callerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ message: "Run this once" }),
        }),
        { params: Promise.resolve({ chatId: chat.id }) },
      );

    expect((await create()).status).toBe(202);

    const continued = await routes.continueSession(
      new Request(
        `http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`,
        {
          method: "POST",
          headers: callerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ message: "And again" }),
        },
      ),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );
    expect(continued.status).toBe(409);
    await expect(continued.json()).resolves.toMatchObject({
      code: "session_not_active",
    });
    // Eve's own word on ses_1 is recorded; the session itself stays stored, so
    // the create that replaces it has to name it.
    const ended = await repository.getChat(chat.id);
    expect(ended?.sessionEndedAt).toBeInstanceOf(Date);
    expect(ended).toMatchObject({
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
      status: "failed",
    });

    const replaced = await create();

    expect(replaced.status).toBe(202);
    await expect(replaced.json()).resolves.toMatchObject({ sessionId: "ses_2" });
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionEndedAt).toBeNull();
    expect(stored).toMatchObject({
      sessionState: { sessionId: "ses_2", streamIndex: 0 },
      status: "active",
    });
  });

  it("keeps an earlier attempt's unconfirmed mark when the Agent refuses the retry", async () => {
    const server = await fakeServer({
      failCreateSession: true,
      failCreateSessionStatus: 403,
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Rotated-key Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Retried create",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    // What an earlier attempt that never got an answer leaves behind.
    const markedAt = new Date(Date.now() - 60_000);
    await testDb.db
      .update(chats)
      .set({ sessionCreateUnconfirmedAt: markedAt, status: "failed" })
      .where(eq(chats.id, chat.id));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Run this once" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(403);
    // The refusal proves the retry created nothing. It proves nothing about
    // the attempt before it, whose session may still be running the same
    // first message, so that attempt's mark stays.
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionCreateUnconfirmedAt).toEqual(markedAt);
    expect(stored).toMatchObject({
      pendingUserMessage: "Run this once",
      sessionCreateClaimToken: null,
      sessionState: null,
      status: "failed",
    });
  });

  it("abandons a create attempt before its claim can be taken over", async () => {
    // The claim lease is twice the attempt bound, so the attempt is always
    // gone before another request may consider the claim stale.
    vi.stubEnv("EVE_CREATE_TIMEOUT_MS", "60");
    const server = await fakeServer({ createSessionDelayMs: 3_000 });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Hanging Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Hanging create",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Run this once" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(502);
    const stored = await repository.getChat(chat.id);
    // The attempt is over, so its claim is gone; what it may have committed
    // upstream is not, so the mark stays.
    expect(stored?.sessionCreateClaimExpiresAt).toBeNull();
    expect(stored?.sessionCreateClaimToken).toBeNull();
    expect(stored?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);
    expect(stored).toMatchObject({
      pendingUserMessage: "Run this once",
      sessionState: null,
      status: "failed",
    });
  });

  it("leaves a claim whose own deadline has not passed to its holder", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Long Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Held create",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    // The holder's lease is far shorter than the lease this request would
    // take for itself, which is all a rolling deployment needs. A contender
    // that measured the claim against its own window would call this one over
    // already; only the deadline the holder wrote decides.
    const held = await repository.claimSessionCreate(chat.id, 2_000);
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Run this once" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "A session create for this chat is already in progress",
    });
    const creates = server.requests.filter(
      (request) => request.method === "POST" && request.path === "/eve/v1/session",
    );
    expect(creates).toHaveLength(0);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      sessionCreateClaimToken: held!.token,
      sessionState: null,
    });
  });

  it("discards a create whose claim was taken over before it could persist", async () => {
    const server = await fakeServer({ createSessionDelayMs: 250 });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Slow Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Overtaken create",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const inFlight = routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Run this once" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    // While the create waits upstream its claim goes to another request — the
    // shape a process suspended past its own deadline leaves behind.
    const taken = await takeOverCreateClaim(repository, chat.id);

    const response = await inFlight;

    // Eve answered this request, but the chat is no longer its to write: the
    // session it made is reachable again through the same operation id.
    expect(response.status).toBe(409);
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionCreateClaimToken).toBe(taken);
    expect(stored?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);
    expect(stored).toMatchObject({
      pendingUserMessage: "Run this once",
      sessionState: null,
    });
  });

  // Every create failure branch funnels into one write, reached here through
  // each upstream shape that can produce it. The operation-id fallback's own
  // transport failure shares the first case's call, one retry later.
  for (const ending of [
    {
      name: "a broken connection",
      options: { createSessionDelayMs: 250 },
      abort: true,
      status: 502,
    },
    {
      name: "an ambiguous refusal",
      options: { createSessionDelayMs: 250, failCreateSession: true },
      abort: false,
      status: 500,
    },
    {
      name: "an answer it cannot read",
      options: {
        createSessionDelayMs: 250,
        failCreateSession: true,
        failCreateSessionStatus: 200,
        failCreateSessionBody: "not an object",
      },
      abort: false,
      status: 502,
    },
    {
      name: "an answer naming no session",
      options: {
        createSessionDelayMs: 250,
        failCreateSession: true,
        failCreateSessionStatus: 200,
        failCreateSessionBody: { ok: true },
      },
      abort: false,
      status: 502,
    },
  ]) {
    it(`leaves a successor's session active when a displaced create ends in ${ending.name}`, async () => {
      const server = await fakeServer(ending.options);
      const repository = createRepository(testDb.db);
      const agent = await repository.createAgentConnection({
        name: "Late Eve",
        baseUrl: server.baseUrl,
        authType: "none",
        evelandProjectId: "project_support",
      });
      await repository.updateAgentHealth(agent.id, { status: "healthy" });
      const chat = await repository.createChat({
        agentConnectionId: agent.id,
        title: "Late failure",
        pendingUserMessage: "Run this once",
        ...chatIdentity,
      });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const routes = await loadProxyRoutes();
      const aborter = new AbortController();

      const inFlight = routes.createSession(
        new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
          method: "POST",
          headers: callerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ message: "Run this once" }),
          signal: aborter.signal,
        }),
        { params: Promise.resolve({ chatId: chat.id }) },
      );

      // The successor takes the claim and commits its own session before the
      // displaced request learns how its own attempt ended.
      const taken = await takeOverCreateClaim(repository, chat.id);
      await repository.commitSessionCreate(chat.id, taken, {
        sessionId: "ses_from_successor",
        streamIndex: 0,
      });
      if (ending.abort) aborter.abort();

      const response = await inFlight;

      expect(response.status).toBe(ending.status);
      await expect(repository.getChat(chat.id)).resolves.toMatchObject({
        sessionState: { sessionId: "ses_from_successor", streamIndex: 0 },
        status: "active",
      });
    });
  }

  it("forwards an operation-id 400 that is not Eve's principal refusal", async () => {
    const server = await fakeServer({
      failCreateSession: true,
      failCreateSessionStatus: 400,
      // Mentions the field and a principal, but is not the refusal that
      // proves Eve created nothing for want of one.
      failCreateSessionBody: {
        error: "operationId conflict for authenticated principal after committing",
        ok: false,
      },
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Conflicting Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Operation conflict",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Run this once" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(400);
    const creates = server.requests.filter(
      (request) => request.method === "POST" && request.path === "/eve/v1/session",
    );
    // No unnamed second attempt: the refusal did not say the operation was
    // unusable, so retrying without it could start a second session.
    expect(creates).toHaveLength(1);
    expect((creates[0]?.body as { operationId?: unknown }).operationId).toEqual(
      expect.any(String),
    );
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      pendingUserMessage: "Run this once",
      sessionCreateUnconfirmedAt: null,
      sessionState: null,
      status: "failed",
    });
  });

  it("keeps a create unconfirmed when the connection breaks before any answer", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Interrupted Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Interrupted create",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    const routes = await loadProxyRoutes();
    const abort = new AbortController();
    abort.abort();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Run this once" }),
        signal: abort.signal,
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(502);
    // The mark is written before the request, so a create whose answer never
    // arrives — here the browser going away — is still remembered as open.
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);
    expect(stored).toMatchObject({
      pendingUserMessage: "Run this once",
      sessionState: null,
      status: "failed",
    });
  });

  it("clears the unconfirmed mark when the Agent refuses the create itself", async () => {
    const server = await fakeServer({
      failCreateSession: true,
      failCreateSessionStatus: 400,
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Refusing Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Refused create",
      pendingUserMessage: "Run this once",
      ...chatIdentity,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Run this once" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(400);
    // A refusal the Agent issued itself is proof no session exists.
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      pendingUserMessage: "Run this once",
      sessionCreateUnconfirmedAt: null,
      sessionState: null,
      status: "failed",
    });
  });

  it("creates an anonymous chat's session without naming an operation Eve would refuse", async () => {
    const server = await fakeServer({ failCreateSession: true });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Public Eve",
      baseUrl: server.baseUrl,
      authType: "none",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const session = resolveAppBrowserSession(
      new Request("http://localhost/api/chats"),
    );
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Anonymous create",
      pendingUserMessage: "Run this once",
      ownerClientId: session.clientId,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: {
          cookie: session.setCookie!.split(";")[0]!,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: "Run this once",
          operationId: "untrusted-browser-operation",
        }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    // Eve refuses an operationId from an anonymous principal, so this chat
    // gets no idempotency — and therefore no automatic second attempt.
    expect(response.status).toBe(500);
    expect(server.requests[0]?.body).toEqual({ message: "Run this once" });
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionCreateUnconfirmedAt).toBeInstanceOf(Date);
    expect(stored).toMatchObject({
      pendingUserMessage: "Run this once",
      sessionState: null,
      status: "failed",
    });
  });

  it("retries once without the operation id when the Agent refuses to accept one", async () => {
    const server = await fakeServer({ anonymousPrincipal: true });
    const repository = createRepository(testDb.db);
    // A bearer credential is Dawn's only signal that Eve can name a
    // principal, and an Agent whose channel configures no authenticator
    // resolves this caller as anonymous anyway.
    const agent = await repository.createAgentConnection({
      name: "Unauthenticated Eve",
      baseUrl: server.baseUrl,
      authType: "bearer",
      authConfigEncrypted: encryptAuthConfig({ bearerToken: "agent-token" }),
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const session = resolveAppBrowserSession(
      new Request("http://localhost/api/chats"),
    );
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Unnamed create",
      pendingUserMessage: "Run this once",
      ownerClientId: session.clientId,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: {
          cookie: session.setCookie!.split(";")[0]!,
          "content-type": "application/json",
        },
        body: JSON.stringify({ message: "Run this once" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(202);
    const creates = server.requests.filter(
      (request) => request.method === "POST" && request.path === "/eve/v1/session",
    );
    expect(creates).toHaveLength(2);
    expect((creates[0]?.body as { operationId?: unknown }).operationId).toEqual(
      expect.any(String),
    );
    expect(creates[1]?.body).toEqual({ message: "Run this once" });
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      pendingUserMessage: null,
      sessionCreateUnconfirmedAt: null,
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
      status: "active",
    });
  });

  it("logs and forwards an upstream Eve error id without logging the message", async () => {
    const server = await fakeServer({ failCreateSession: true });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Failing Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Failure observability",
      pendingUserMessage: "sensitive prompt must not be logged",
      ...chatIdentity,
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "sensitive prompt must not be logged" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Failed to create fake session Error ID: err_fake_session_create",
      errorId: "err_fake_session_create",
      ok: false,
    });
    expect(consoleError).toHaveBeenCalledWith("Eve agent request failed", {
      chatId: chat.id,
      status: 500,
      errorId: "err_fake_session_create",
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "sensitive prompt must not be logged",
    );
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({ status: "failed" });
  });

  it("logs an error id from a streamed session failure after accepting creation", async () => {
    const sessionFailure = sessionEnded("failed", {
      code: "MODEL_CALL_FAILED",
      id: "err_streamed_session_failure",
      message: "Forbidden",
    });
    const server = await fakeServer({
      streamLines: [sessionStarted(), sessionFailure],
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Stream-failing Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Stream failure observability",
      pendingUserMessage: "sensitive streamed prompt",
      ...chatIdentity,
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const created = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "sensitive streamed prompt" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );
    expect(created.status).toBe(202);

    const streamed = await routes.streamSession(
      new Request(
        `http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream`,
        { headers: callerHeaders() },
      ),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(streamed.status).toBe(200);
    expect((await streamed.text()).trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      sessionStarted(),
      sessionFailure,
    ]);
    expect(consoleError).toHaveBeenCalledWith("Eve agent session failed", {
      chatId: chat.id,
      sessionId: "ses_1",
      code: "MODEL_CALL_FAILED",
      errorId: "err_streamed_session_failure",
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "sensitive streamed prompt",
    );
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({ status: "failed" });
  });

  it("uses the App Token only for local ownership and does not infer Agent auth from Project ID", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Secured Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Inspect file",
      pendingUserMessage: "Inspect this file",
      ...chatIdentity,
    });
    const routes = await loadProxyRoutes();
    const message = [
      { type: "text", text: "Inspect this file" },
      {
        type: "file",
        data: "data:text/plain;base64,aGVsbG8=",
        filename: "hello.txt",
        mediaType: "text/plain",
      },
    ];

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: {
          authorization: "Bearer app-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ message, clientContext: { surface: "eve-chats" } }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(202);
    const responseBody = (await response.json()) as Record<string, unknown>;
    expect(responseBody).toMatchObject({ sessionId: "ses_1" });
    expect(responseBody).not.toHaveProperty("continuationToken");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      method: "POST",
      path: "/eve/v1/session",
      body: { message, clientContext: { surface: "eve-chats" } },
    });
    expect(server.requests[0].headers.authorization).toBeUndefined();
    const stored = await repository.getChat(chat.id);
    expect(stored).toMatchObject({ status: "active", pendingUserMessage: null });
    // Supported sessions are ID-addressed and persist only their stream cursor.
    expect(stored?.sessionState).toEqual({ sessionId: "ses_1", streamIndex: 0 });
  });

  it("forwards an Eveland authentication challenge, then sends a Caller Token only on retry", async () => {
    const challenge =
      'Bearer realm="eveland", authorization_uri="https://identity.example.com/api/identity/login", project_id="project_support", display_name="Eveland"';
    const server = await fakeServer({
      authenticationChallenge: {
        header: challenge,
        body: {
          code: "authentication_required",
          error: "Eveland authentication is required.",
        },
        acceptedAuthorization: "Bearer caller-token",
        headers: {
          "set-cookie": "agent_session=attacker; Path=/; HttpOnly",
          "x-agent-private": "must-not-cross-proxy",
        },
      },
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Secured Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Authenticate",
      pendingUserMessage: "Hello",
      ...chatIdentity,
    });
    const routes = await loadProxyRoutes();
    const create = (authorization: string) =>
      routes.createSession(
        new Request(
          `http://localhost/api/chats/${chat.id}/agent/eve/v1/session`,
          {
            method: "POST",
            headers: {
              authorization,
              "content-type": "application/json",
            },
            body: JSON.stringify({ message: "Hello" }),
          },
        ),
        { params: Promise.resolve({ chatId: chat.id }) },
      );

    const challenged = await create("Bearer app-token");

    expect(challenged.status).toBe(401);
    expect(challenged.headers.get("www-authenticate")).toBe(challenge);
    expect(challenged.headers.get("cache-control")).toBe("no-store");
    expect(challenged.headers.get("set-cookie")).toBeNull();
    expect(challenged.headers.get("x-agent-private")).toBeNull();
    await expect(challenged.json()).resolves.toEqual({
      code: "authentication_required",
      error: "Eveland authentication is required.",
    });
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      status: "active",
      pendingUserMessage: "Hello",
      // A challenge is answered by retrying, and it created nothing.
      sessionCreateUnconfirmedAt: null,
      sessionState: null,
    });

    const retried = await create("Bearer caller-token");

    expect(retried.status).toBe(202);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    expect(server.requests[1]?.headers.authorization).toBe(
      "Bearer caller-token",
    );
  });

  it("uses the App Token only for local ownership and preserves external Agent auth", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "External Eve",
      baseUrl: server.baseUrl,
      authType: "bearer",
      authConfigEncrypted: encryptAuthConfig({ bearerToken: "external-secret" }),
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "External turn",
      pendingUserMessage: "Hello",
      ownerIdentityIssuer: "https://identity.example.com",
      ownerIdentityPrincipalId: "ipr_user_1",
      ownerIdentityRealmId: "irl_account_1",
    });
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: {
          authorization: "Bearer app-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ message: "Hello" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(202);
    expect(server.requests[0]?.headers.authorization).toBe(
      "Bearer external-secret",
    );
  });

  it("follows the accepted delivery past an earlier turn through the proxy", async () => {
    const server = await fakeServer({
      deliveryId: "accepted",
      streamLines: [
        sessionStarted(),
        ...completedTurn("first", "earlier", { turnId: "turn_1", deliveryId: "earlier", runId: "run_1" }),
        ...completedTurn("next", "accepted", { turnId: "turn_2", deliveryId: "accepted", runId: "run_2" }),
      ],
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Current deployment", baseUrl: server.baseUrl, authType: "none",
      evelandProjectId: "project_support",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id, title: "Old cursor", ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    const routes = await loadProxyRoutes();
    const actualFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== "http://dawn.test") return actualFetch(input, init);
      const request = new Request(url, init);
      const context = { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) };
      return request.method === "POST"
        ? routes.continueSession(request, context)
        : routes.streamSession(request, context);
    });
    const client = new Client({
      baseUrl: `http://dawn.test/api/chats/${chat.id}/agent`, auth: { bearer: "caller-token" },
    });
    const session = client.sessions.attach("ses_1", { streamIndex: 0 });
    const result = await (await session.send("next", {
      turnPolicy: "queue", signal: AbortSignal.timeout(3000),
    })).result();
    expect(result).toMatchObject({ deliveryId: "accepted", reply: "accepted" });
    const stored = await repository.listEvents(chat.id);
    expect(stored).toHaveLength(19);
    expect(new Set(stored.map((event) => `${event.streamIndex}:${event.streamLineIndex}`)).size)
      .toBe(19);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      sessionState: { sessionId: "ses_1", streamIndex: 9 },
    });
    expect(server.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  it(
    "reports an already accepted message on a deployment that names no delivery without retrying",
    async () => {
      const server = await fakeServer({ deliveryId: null });
      const repository = createRepository(testDb.db);
      const agent = await repository.createAgentConnection({
        name: "Old deployment", baseUrl: server.baseUrl, authType: "none",
        evelandProjectId: "project_support",
      });
      const chat = await repository.createChat({
        agentConnectionId: agent.id, title: "Pinned old session", ...chatIdentity,
        pendingUserMessage: "Do the work",
      });
      await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 4 });
      const routes = await loadProxyRoutes();
      const response = await routes.continueSession(new Request(
        `http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
          method: "POST", headers: callerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ message: "Do the work" }),
        }), { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        code: "unsupported_eve_version", accepted: true,
        error: expect.stringContaining("do not resend"),
      });
      expect(server.requests).toHaveLength(1);
      await expect(repository.getChat(chat.id)).resolves.toMatchObject({
        status: "active", pendingUserMessage: null,
        sessionState: { sessionId: "ses_1", streamIndex: 4 },
      });
    },
  );

  it("reports an accepted create or answer that names no delivery without retrying", async () => {
    const server = await fakeServer({ deliveryId: null });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Receiptless deployment", baseUrl: server.baseUrl, authType: "none",
      evelandProjectId: "project_support",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id, title: "No receipt", ...chatIdentity,
      pendingUserMessage: "Do the work",
    });
    const routes = await loadProxyRoutes();

    const created = await routes.createSession(new Request(
      `http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST", headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Do the work" }),
      }), { params: Promise.resolve({ chatId: chat.id }) });
    expect(created.status).toBe(409);
    await expect(created.json()).resolves.toMatchObject({
      code: "unsupported_eve_version", accepted: true,
    });
    // The session the Agent committed stays the chat's.
    const stored = await repository.getChat(chat.id);
    expect(stored).toMatchObject({ pendingUserMessage: null, sessionCreateUnconfirmedAt: null });
    const sessionId = stored?.sessionState?.sessionId;
    expect(sessionId).toEqual(expect.any(String));

    const answered = await routes.continueSession(new Request(
      `http://localhost/api/chats/${chat.id}/agent/eve/v1/session/${sessionId}`, {
        method: "POST", headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ answers: [{ interactionId: "int_1", optionId: "approve" }] }),
      }), { params: Promise.resolve({ chatId: chat.id, sessionId: sessionId! }) });
    expect(answered.status).toBe(409);
    await expect(answered.json()).resolves.toMatchObject({ accepted: true });
    expect(server.requests.filter((request) => request.method === "POST")).toHaveLength(2);
  });

  it(
    "addresses a follow-up by session id alone",
    async () => {
      const server = await fakeServer();
      const repository = createRepository(testDb.db);
      const agent = await repository.createAgentConnection({
        name: "Current Eve",
        baseUrl: server.baseUrl,
        authType: "none",
        evelandProjectId: "project_support",
      });
      await repository.updateAgentHealth(agent.id, { status: "healthy" });
      const chat = await repository.createChat({
        agentConnectionId: agent.id,
        title: "Fixed session",
        ...chatIdentity,
      });
      await repository.updateChatSessionState(chat.id, {
        sessionId: "ses_1",
        streamIndex: 4,
      });
      const routes = await loadProxyRoutes();

      const response = await routes.continueSession(
        new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
          method: "POST",
          headers: callerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ message: "Keep going" }),
        }),
        { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
      );

      expect(response.status).toBe(202);
      await expect(response.json()).resolves.toMatchObject({ deliveryId: "delivery_test" });
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0].body).toEqual({ message: "Keep going" });
      await expect(repository.getChat(chat.id)).resolves.toMatchObject({
        sessionState: { sessionId: "ses_1", streamIndex: 4 },
      });
    },
  );

  it("retries an Eve message while its session becomes active", async () => {
    const server = await fakeServer({
      continueSessionNotActiveCount: 3,
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Starting Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Early follow-up",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, {
      sessionId: "ses_1",
      streamIndex: 4,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Keep going" }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(202);
    expect(server.requests).toHaveLength(4);
    expect(server.requests.map((request) => request.body)).toEqual([
      { message: "Keep going" },
      { message: "Keep going" },
      { message: "Keep going" },
      { message: "Keep going" },
    ]);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      status: "active",
    });
  });

  it("stops retrying an Eve message after three retries", async () => {
    const server = await fakeServer({
      continueSessionNotActiveCount: 4,
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Inactive Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Inactive follow-up",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, {
      sessionId: "ses_1",
      streamIndex: 4,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Still there?" }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(409);
    expect(server.requests).toHaveLength(4);
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      status: "failed",
    });
  });

  it("does not retry HITL answers when an Eve session is inactive", async () => {
    const server = await fakeServer({
      continueSessionNotActiveCount: 1,
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Answering Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Inactive answer",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, {
      sessionId: "ses_1",
      streamIndex: 4,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          inputResponses: [{ requestId: "call_metric", optionId: "gmv_payors" }],
        }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(409);
    expect(server.requests).toHaveLength(1);
  });

  it("continues an older chat by session id after its Agent upgrades", async () => {
    const server = await fakeServer({});
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Current Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Old stored state",
      ...chatIdentity,
    });
    await testDb.db
      .update(chats)
      .set({
        sessionStateJson: JSON.stringify({
          sessionId: "ses_1",
          continuationToken: "obsolete",
          streamIndex: 2,
        }),
      })
      .where(eq(chats.id, chat.id));
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Still there?" }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(202);
    expect(server.requests.map((entry) => entry.body)).toEqual([{ message: "Still there?" }]);
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionState).toEqual({ sessionId: "ses_1", streamIndex: 2 });
  });

  it("strips a browser-named operation id from answers and rejects another session id", async () => {
    const server = await fakeServer({});
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Approval Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Approval",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, {
      sessionId: "ses_1",
      streamIndex: 7,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          operationId: "untrusted-browser-operation",
          answers: [{ interactionId: "int_1", optionId: "approve" }],
        }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(202);
    expect(server.requests[0].body).toEqual({
      answers: [{ interactionId: "int_1", optionId: "approve" }],
    });

    const mismatched = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_2`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "wrong session" }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_2" }) },
    );

    expect(mismatched.status).toBe(409);
    await expect(mismatched.json()).resolves.toEqual({ error: "Eve session does not belong to this chat" });
    expect(server.requests).toHaveLength(1);
  });

  it("authenticates cancel with the same Caller Token and forwards only the turn guard", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Cancelable Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Cancelable",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, {
      sessionId: "ses_1",
      streamIndex: 3,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.cancelSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/cancel`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          turnId: "turn_1",
          continuationToken: "must-not-forward",
        }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      sessionId: "ses_1",
      deliveryId: "delivery_cancel",
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      method: "POST",
      path: "/eve/v1/session/ses_1/cancel",
      body: { turnId: "turn_1" },
    });
    expect(server.requests[0].headers.authorization).toBe("Bearer caller-token");
  });

  it("returns 404 instead of revealing another principal's chat", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Private Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Private",
      ...chatIdentity,
    });
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders(
          { "content-type": "application/json" },
          "other-caller-token",
        ),
        body: JSON.stringify({ message: "Steal this chat" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(404);
    expect(server.requests).toEqual([]);
  });
  it("records an Eveland-expired session as ended and forwards the 410 session_expired", async () => {
    const server = await fakeServer({ continueSessionExpired: true });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Expiring Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Idle for a week",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 4 });
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Still there?" }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({ code: "session_expired" });
    // Eveland's word on ses_1 is recorded the way Eve's own would be: the
    // session stays stored (the replacing create names it) and reads as over.
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionEndedAt).toBeInstanceOf(Date);
    expect(stored?.sessionState).toMatchObject({ sessionId: "ses_1", streamIndex: 4 });
    expect(consoleInfo).toHaveBeenCalledWith(
      "Eve session expired; the chat will continue in a replacement session",
      { chatId: chat.id, sessionId: "ses_1" },
    );
  });

  it("records a stranded session as ended without retrying it and forwards the 409 session_stranded", async () => {
    const server = await fakeServer({ continueSessionStranded: true });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Upgraded Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Started before the upgrade",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 4 });
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Still there?" }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "session_stranded" });
    // A stranded session can never become active, so it gets none of the
    // activation retries `session_not_active` does.
    expect(server.requests.filter((request) => request.method === "POST")).toHaveLength(1);
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionEndedAt).toBeInstanceOf(Date);
    expect(stored?.sessionState).toMatchObject({ sessionId: "ses_1", streamIndex: 4 });
    expect(consoleInfo).toHaveBeenCalledWith(
      "Eve session was built by another eve version; the chat will continue in a replacement session",
      { chatId: chat.id, sessionId: "ses_1" },
    );
  });

  it.each([
    { code: "session_stranded", status: 409, body: STRANDED_SESSION_BODY },
    { code: "session_expired", status: 410, body: EXPIRED_SESSION_HISTORY_BODY },
  ])(
    "records a session whose stream Eve refuses with $code as ended and forwards the refusal",
    async ({ code, status, body }) => {
      const server = await fakeServer({ streamFailure: { status, body } });
      const repository = createRepository(testDb.db);
      const agent = await repository.createAgentConnection({
        name: "Refusing Eve",
        baseUrl: server.baseUrl,
        authType: "none",
        evelandProjectId: "project_support",
      });
      await repository.updateAgentHealth(agent.id, { status: "healthy" });
      const chat = await repository.createChat({
        agentConnectionId: agent.id,
        title: "Gone session",
        ...chatIdentity,
      });
      await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 2 });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const routes = await loadProxyRoutes();

      const response = await routes.streamSession(
        new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream?startIndex=2`, {
          headers: callerHeaders(),
        }),
        { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
      );

      // Forwarded rather than flattened into a 502, so the browser's client
      // reads the same code and asks for the re-read that drops the session.
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toMatchObject({ code });
      // Neither refusal is retried.
      expect(server.requests.filter((request) => request.path.endsWith("/stream"))).toHaveLength(1);
      const stored = await repository.getChat(chat.id);
      expect(stored?.sessionEndedAt).toBeInstanceOf(Date);
    },
  );

  it("records a session as ended when the client's reconnect is refused as stranded", async () => {
    const server = await fakeServer({
      streamLines: [sessionStarted(), userMessage("Work on it")],
      streamFailure: { status: 409, body: STRANDED_SESSION_BODY, afterResponses: 1 },
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Rebuilt mid-turn",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Redeployed under a live turn",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const stream = (startIndex: number) =>
      routes.streamSession(
        new Request(
          `http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream?startIndex=${startIndex}`,
          { headers: callerHeaders() },
        ),
        { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
      );

    const first = await stream(0);
    expect(first.status).toBe(200);
    expect((await first.text()).trim().split("\n")).toHaveLength(2);
    expect((await repository.getChat(chat.id))?.sessionEndedAt).toBeNull();

    const reconnect = await stream(2);
    expect(reconnect.status).toBe(409);
    await expect(reconnect.json()).resolves.toMatchObject({ code: "session_stranded" });
    expect((await repository.getChat(chat.id))?.sessionEndedAt).toBeInstanceOf(Date);
    expect(consoleError).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: "session_stranded", message: expect.anything() }),
    );
  });

  it("forwards progress lines and transport records without storing them", async () => {
    const server = await fakeServer({
      streamLines: [
        sessionStarted(),
        userMessage("Hi"),
        modelStarted(),
        textDelta("Hel"),
        { $eve: "heartbeat" },
        textDelta("lo"),
        replyText("Hello"),
      ],
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Streaming Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Streaming",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    const routes = await loadProxyRoutes();

    const response = await routes.streamSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream`, {
        headers: callerHeaders(),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect((await response.text()).trim().split("\n")).toHaveLength(7);
    const stored = await repository.listEvents(chat.id);
    expect(stored.map((event) => event.type)).toEqual([
      "session.started",
      "delivery.admitted",
      "turn.started",
      "delivery.consumed",
      "model.requested",
      "model.started",
      "content.completed",
    ]);
    // The reply is the sixth stored line: the heartbeat takes no position.
    expect(stored.at(-1)).toMatchObject({ streamIndex: 5, streamLineIndex: 0 });
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      sessionState: { sessionId: "ses_1", streamIndex: 6 },
    });
  });

  it("ends quietly when the browser closes an open stream", { timeout: 20_000 }, async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = await fakeServer({ holdStreamOpen: true });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Open Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Closed by the browser",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    const routes = await loadProxyRoutes();
    const browser = new AbortController();

    const response = await routes.streamSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream`, {
        headers: callerHeaders(),
        signal: browser.signal,
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );
    const reader = response.body!.getReader();
    await reader.read();
    browser.abort();
    const drained = (async () => {
      for (;;) if ((await reader.read()).done) return "ended";
    })().catch(() => "errored");
    await expect(
      Promise.race([drained, new Promise((resolve) => setTimeout(() => resolve("open"), 5_000))]),
    ).resolves.toBe("ended");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("The Eve session stream failed");
    expect((await repository.getChat(chat.id))?.sessionEndedAt).toBeNull();
  });

  it("numbers lines past a position jump and keeps the cursor on an overlapping reconnect", async () => {
    const server = await fakeServer({
      streamLines: [
        sessionStarted(),
        userMessage("Hi"),
        { $eve: "position", next: 4 },
        modelStarted(),
        replyText("Hello"),
        textDelta("!"),
      ],
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Jumping Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Jumping",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    const routes = await loadProxyRoutes();
    const stream = async (startIndex: number) => {
      const response = await routes.streamSession(
        new Request(
          `http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream?startIndex=${startIndex}`,
          { headers: callerHeaders() },
        ),
        { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
      );
      return response.text();
    };

    await stream(0);
    const positions = async () =>
      (await repository.listEvents(chat.id)).map((event) => [event.type, event.streamIndex]);
    const first = await positions();
    expect(first).toEqual([
      ["session.started", 0],
      ["delivery.admitted", 1],
      ["turn.started", 1],
      ["delivery.consumed", 1],
      ["model.requested", 4],
      ["model.started", 4],
      ["content.completed", 5],
    ]);
    const cursor = (await repository.getChat(chat.id))?.sessionState?.streamIndex;
    // Past the last commit: a resume replays the trailing progress line, which is never stored.
    expect(cursor).toBe(6);

    await stream(4);
    expect(await positions()).toEqual(first);
    expect((await repository.getChat(chat.id))?.sessionState?.streamIndex).toBe(cursor);
    expect(
      server.requests
        .filter((request) => request.path.endsWith("/stream"))
        .map((request) => new URLSearchParams(request.query).get("startIndex")),
    ).toEqual(["0", "4"]);
  });

  it("answers a stream the Agent never finds with session_expired and ends the session", async () => {
    const server = await fakeServer({
      streamFailure: { status: 404, body: { error: "Not found" } },
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Forgetful Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Vanished",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    const routes = await loadProxyRoutes();

    const response = await routes.streamSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream`, {
        headers: callerHeaders(),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({ code: "session_expired" });
    // A new session can be unknown for a moment, so a 404 is asked again first.
    expect(server.requests.filter((request) => request.path.endsWith("/stream"))).toHaveLength(5);
    expect((await repository.getChat(chat.id))?.sessionEndedAt).toBeInstanceOf(Date);
  }, 10_000);

  it("logs why a session stream could not be opened", async () => {
    const server = await fakeServer({ streamVersion: 99 });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Future Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Unreadable stream",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.streamSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream`, {
        headers: callerHeaders(),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ code: "unsupported_eve_version" });
    expect(consoleError).toHaveBeenCalledWith("The Eve agent sent an unsupported session stream", {
      chatId: chat.id,
      sessionId: "ses_1",
      streamVersion: "99",
    });
    // An unreadable stream says nothing about whether the session is over.
    expect((await repository.getChat(chat.id))?.sessionEndedAt).toBeNull();
  });

  it("logs the cause when the Agent cannot be reached for a continuation", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Vanished Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Agent went away",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_1", streamIndex: 0 });
    await server.close();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.continueSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "Hello?" }),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );

    expect(response.status).toBe(502);
    expect(consoleError).toHaveBeenCalledWith("Unable to reach the Eve agent", {
      chatId: chat.id,
      sessionId: "ses_1",
      error: "fetch failed",
      cause: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it("starts a replacement session for an expired chat with the earlier conversation carried over", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Replacing Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Long-lived chat",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(chat.id, { sessionId: "ses_old", streamIndex: 2 });
    await repository.markSessionEnded(chat.id, "ses_old");
    await repository.appendEvent({
      chatId: chat.id,
      sessionId: "ses_old",
      streamIndex: 0,
      type: "message.received",
      payload: {
        type: "message.received",
        data: { message: "My dog is Biscuit", sequence: 0, turnId: "turn_0" },
      },
    });
    await repository.appendEvent({
      chatId: chat.id,
      sessionId: "ses_old",
      streamIndex: 1,
      type: "message.completed",
      payload: {
        type: "message.completed",
        data: { message: "Noted: Biscuit.", finishReason: "stop", sequence: 1, stepIndex: 0, turnId: "turn_0" },
      },
    });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const routes = await loadProxyRoutes();

    const response = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "What is my dog called?" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );

    expect(response.status).toBe(202);
    expect(response.headers.get("x-eve-session-id")).toBe("ses_1");
    const sent = server.requests[0]!.body as { message: unknown };
    expect(Array.isArray(sent.message)).toBe(true);
    const [handoff, question] = sent.message as Array<{ type: string; text: string }>;
    expect(handoff).toMatchObject({ type: "text" });
    expect(handoff.text).toContain("[dawn:handoff]");
    expect(handoff.text).toContain("User: My dog is Biscuit\nAssistant: Noted: Biscuit.");
    expect(handoff.text.trimEnd().endsWith("[/dawn:handoff]")).toBe(true);
    expect(question).toEqual({ type: "text", text: "What is my dog called?" });
    await expect(repository.getChat(chat.id)).resolves.toMatchObject({
      status: "active",
      sessionState: { sessionId: "ses_1", streamIndex: 0 },
    });
    const stored = await repository.getChat(chat.id);
    expect(stored?.sessionEndedAt).toBeNull();
  });

  it("refuses to replace a session that has not ended, and starts plainly when nothing was said", async () => {
    const server = await fakeServer();
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Careful Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const routes = await loadProxyRoutes();
    const create = (chatId: string) =>
      routes.createSession(
        new Request(`http://localhost/api/chats/${chatId}/agent/eve/v1/session`, {
          method: "POST",
          headers: callerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ message: "Hello again" }),
        }),
        { params: Promise.resolve({ chatId }) },
      );

    const live = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Live",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(live.id, { sessionId: "ses_live", streamIndex: 1 });
    expect((await create(live.id)).status).toBe(409);

    const silent = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Silent",
      ...chatIdentity,
    });
    await repository.updateChatSessionState(silent.id, { sessionId: "ses_silent", streamIndex: 0 });
    await repository.markSessionEnded(silent.id, "ses_silent");
    expect((await create(silent.id)).status).toBe(202);
    // Nothing to carry over, so the message goes as typed (the create-once
    // operation id is main's business, not the handoff's).
    const sent = server.requests.at(-1)!.body as { message: unknown };
    expect(sent.message).toBe("Hello again");
  });

  it("strips the conversation handoff from the echoed user message before it is stored or forwarded", async () => {
    const handoff = "[dawn:handoff]\nUser: earlier\nAssistant: reply\n[/dawn:handoff]";
    const server = await fakeServer({
      streamLines: [
        sessionStarted(),
        userMessage([
          { kind: "text", text: handoff },
          { kind: "text", text: "What is my dog called?" },
        ]),
      ],
    });
    const repository = createRepository(testDb.db);
    const agent = await repository.createAgentConnection({
      name: "Echoing Eve",
      baseUrl: server.baseUrl,
      authType: "none",
      evelandProjectId: "project_support",
    });
    await repository.updateAgentHealth(agent.id, { status: "healthy" });
    const chat = await repository.createChat({
      agentConnectionId: agent.id,
      title: "Echo",
      pendingUserMessage: "What is my dog called?",
      ...chatIdentity,
    });
    const routes = await loadProxyRoutes();
    const created = await routes.createSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session`, {
        method: "POST",
        headers: callerHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ message: "What is my dog called?" }),
      }),
      { params: Promise.resolve({ chatId: chat.id }) },
    );
    expect(created.status).toBe(202);

    const streamed = await routes.streamSession(
      new Request(`http://localhost/api/chats/${chat.id}/agent/eve/v1/session/ses_1/stream`, {
        headers: callerHeaders(),
      }),
      { params: Promise.resolve({ chatId: chat.id, sessionId: "ses_1" }) },
    );
    expect(streamed.status).toBe(200);
    const lines = (await streamed.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { facts: { type: string; data: Record<string, unknown> }[] });
    const consumed = lines
      .flatMap((line) => line.facts)
      .find((fact) => fact.type === "delivery.consumed")!;
    expect(consumed.data.parts).toEqual([{ kind: "text", text: "What is my dog called?" }]);
    const storedConsumed = (await repository.listEvents(chat.id)).find(
      (event) => event.type === "delivery.consumed",
    );
    expect(storedConsumed).toBeDefined();
    expect(JSON.stringify(storedConsumed?.payload)).not.toContain("[dawn:handoff]");
  });
});

const chatIdentity = {
  ownerIdentityIssuer: "https://identity.example.com",
  ownerIdentityPrincipalId: "ipr_user_1",
  ownerIdentityRealmId: "irl_account_1",
  evelandProjectId: "project_support",
} as const;

function callerHeaders(
  headers: Record<string, string> = {},
  token = "caller-token",
): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...headers };
}

/**
 * Reads the first `count` NDJSON events off a proxied stream and releases it.
 * A session that parks instead of finishing never closes its stream, so a test
 * that only cares about what the proxy persisted stops reading itself.
 */
async function readStreamedEvents(response: Response, count: number): Promise<unknown[]> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Streamed response carried no body");
  const decoder = new TextDecoder();
  const events: unknown[] = [];
  let buffer = "";
  try {
    while (events.length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1 && events.length < count) {
        events.push(JSON.parse(buffer.slice(0, newline)));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    await reader.cancel();
  }
  return events;
}

const testVerifier: CallerTokenVerifier = {
  async verifyAuthorization(authorization, expectedProjectId) {
    const principalId =
      authorization === "Bearer caller-token"
        ? "ipr_user_1"
        : authorization === "Bearer other-caller-token"
          ? "ipr_user_2"
          : null;
    if (!principalId || (expectedProjectId && expectedProjectId !== "project_support")) {
      throw new CallerTokenError(
        "caller_token_invalid",
        401,
        "The Eveland Caller Token is invalid.",
      );
    }
    return {
      issuer: "https://identity.example.com",
      principalId,
      realmId: "irl_account_1",
      projectId: "project_support",
      agentUrl: null,
      expiresAt: 1_900_000_000,
    };
  },
  async verifyAppAuthorization(authorization, expectedTarget) {
    if (authorization !== "Bearer app-token" || expectedTarget !== "eve-chats") {
      throw new CallerTokenError(
        "caller_token_invalid",
        401,
        "The Eveland App Token is invalid.",
      );
    }
    return {
      issuer: "https://identity.example.com",
      principalId: "ipr_user_1",
      realmId: "irl_account_1",
      expiresAt: 1_900_000_000,
    };
  },
};
