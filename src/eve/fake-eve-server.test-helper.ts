import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";

import {
  defaultSessionLines,
  linePositions,
  type StreamLine,
} from "@/eve/fake-eve-stream.test-helper";

export interface CapturedEveRequest {
  method: string;
  path: string;
  query: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export interface FakeEveServerOptions {
  readonly authenticationChallenge?: {
    readonly header: string;
    readonly body: unknown;
    readonly acceptedAuthorization: string;
    readonly headers?: Readonly<Record<string, string>>;
  };
  /** The delivery id a continuation answers with; `null` makes every reply, create included, name none. */
  readonly deliveryId?: string | null;
  readonly redirectHealthTo?: string;
  readonly failCreateSession?: boolean;
  /** Reject this many continuation attempts while Eve activates the session. */
  readonly continueSessionNotActiveCount?: number;
  /** Answer continuations like Eveland's gateway once a SessionBinding's idle TTL has passed. */
  readonly continueSessionExpired?: boolean;
  /** Answer continuations like Eve 0.76.1+ for a session another eve version built. */
  readonly continueSessionStranded?: boolean;
  /**
   * Refuse the session stream with this response, as Eve does a stranded or
   * expired session — after `afterResponses` streams were served, for a
   * refusal a live stream meets when it reconnects.
   */
  readonly streamFailure?: {
    readonly status: number;
    readonly body: unknown;
    readonly afterResponses?: number;
  };
  /** Declare this stream version instead of the generation's own. */
  readonly streamVersion?: number;
  /** Status for `failCreateSession`; defaults to an ambiguous 500. */
  readonly failCreateSessionStatus?: number;
  /** Body for `failCreateSession`, for refusals Dawn has to tell apart. */
  readonly failCreateSessionBody?: unknown;
  /** Answer a continuation with a 500, the way a turn fails after creation. */
  readonly failContinueSession?: boolean;
  /**
   * Force the anonymous principal an Agent whose Eve channel configures no
   * authenticator resolves for every caller, credential or not. Defaults to
   * "anonymous unless the request carries an authenticating header".
   */
  readonly anonymousPrincipal?: boolean;
  /**
   * Header name an Agent's own auth function authenticates, the way a custom
   * `AuthFn` resolves `X-Agent-Key` into a named principal.
   */
  readonly authenticatedHeader?: string;
  /** Hold a create open, so a concurrent one meets it in flight. */
  readonly createSessionDelayMs?: number;
  /** Commit one operation-owned session, then make its first create response ambiguous. */
  readonly failFirstCreateResponseAfterCommit?: boolean;
  /** The session's stored lines; defaults to one completed turn. */
  readonly streamLines?: readonly StreamLine[];
  /** Emit stream lines without ending the response, like a live Agent. */
  readonly holdStreamOpen?: boolean;
}

/** Eve's refusal of a session another eve version built, as its HTTP channel sends it. */
export const STRANDED_SESSION_BODY = {
  code: "session_stranded",
  error: "This session is no longer available.",
  eveVersion: "0.52.2",
  ok: false,
} as const;

/** Eve's refusal to stream a session whose history passed retention. */
export const EXPIRED_SESSION_HISTORY_BODY = {
  code: "session_expired",
  error: "Session history is no longer available.",
  ok: false,
} as const;

export interface FakeEveServer {
  readonly baseUrl: string;
  readonly requests: CapturedEveRequest[];
  close(): Promise<void>;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : null;
}

function writeJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

/**
 * Serves stored lines from `startIndex` the way Eve's stream route does:
 * transport records do not count as lines, a `position` record moves the
 * count forward to its `next`, and a first read that asks for it learns the
 * last stored line's index through `x-eve-stream-tail-index`.
 */
function writeStream(
  response: ServerResponse,
  url: URL,
  sessionId: string,
  lines: readonly StreamLine[],
  holdOpen: boolean,
  streamVersion: number,
): void {
  const startIndex = Number(url.searchParams.get("startIndex") ?? 0);
  const positions = linePositions(lines);
  const stored = positions.end;
  response.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "x-eve-session-id": sessionId,
    "x-eve-stream-format": "ndjson",
    "x-eve-stream-version": String(streamVersion),
    ...(url.searchParams.get("includeTailIndex") === "1"
      ? { "x-eve-stream-tail-index": String(stored - 1) }
      : {}),
  });

  for (const [index, line] of lines.entries()) {
    if (positions.of[index]! >= startIndex) {
      response.write(`${JSON.stringify(line)}\n`);
    }
  }
  if (!holdOpen) {
    response.end();
  }
}

export async function startFakeEveServer(options: FakeEveServerOptions = {}): Promise<FakeEveServer> {
  const requests: CapturedEveRequest[] = [];
  let nextSessionId = 1;
  let remainingSessionNotActiveResponses = options.continueSessionNotActiveCount ?? 0;
  let streamResponses = 0;
  const sessionsByOperationId = new Map<string, string>();
  const failedCreateResponses = new Set<string>();

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    let body: unknown = null;

    try {
      if (request.method !== "GET") {
        body = await readJsonBody(request);
      }

      requests.push({ method: request.method ?? "GET", path: url.pathname, query: url.search, headers: request.headers, body });

      if (request.method === "GET" && url.pathname === "/eve/v1/health" && options.redirectHealthTo) {
        response.writeHead(302, { location: options.redirectHealthTo });
        response.end();
        return;
      }

      if (request.method === "GET" && url.pathname === "/eve/v1/health") {
        writeJson(response, 200, { ok: true, status: "ready", workflowId: "fake-workflow" });
        return;
      }

      if (request.method === "GET" && url.pathname === "/eve/v1/info") {
        writeJson(response, 200, { name: "Fake Eve Agent" });
        return;
      }

      if (request.method === "POST" && url.pathname === "/eve/v1/session") {
        if (options.createSessionDelayMs) {
          await delay(options.createSessionDelayMs);
        }
        if (
          options.authenticationChallenge &&
          request.headers.authorization !==
            options.authenticationChallenge.acceptedAuthorization
        ) {
          response.writeHead(401, {
            "cache-control": "no-store",
            "content-type": "application/json; charset=utf-8",
            "www-authenticate": options.authenticationChallenge.header,
            ...options.authenticationChallenge.headers,
          });
          response.end(JSON.stringify(options.authenticationChallenge.body));
          return;
        }
        if (options.failCreateSession) {
          writeJson(
            response,
            options.failCreateSessionStatus ?? 500,
            options.failCreateSessionBody ?? {
              error: "Failed to create fake session",
              errorId: "err_fake_session_create",
              ok: false,
            },
          );
          return;
        }

        const requestedOperationId = (body as { operationId?: unknown } | null)?.operationId;
        const authenticated =
          request.headers.authorization !== undefined ||
          (options.authenticatedHeader !== undefined &&
            request.headers[options.authenticatedHeader.toLowerCase()] !== undefined);
        // Eve derives an operation's replay-stable identity from the
        // authenticated principal, and refuses the field without one.
        if (
          requestedOperationId !== undefined &&
          (options.anonymousPrincipal ?? !authenticated)
        ) {
          writeJson(response, 400, {
            error: "operationId requires an authenticated principal.",
            ok: false,
          });
          return;
        }
        const operationId =
          typeof requestedOperationId === "string" ? requestedOperationId : undefined;
        const existingSessionId = operationId
          ? sessionsByOperationId.get(operationId)
          : undefined;
        const sessionId = existingSessionId ?? `ses_${nextSessionId++}`;
        if (operationId && !existingSessionId) {
          sessionsByOperationId.set(operationId, sessionId);
        }
        if (
          options.failFirstCreateResponseAfterCommit &&
          operationId &&
          !failedCreateResponses.has(operationId)
        ) {
          failedCreateResponses.add(operationId);
          writeJson(response, 500, {
            error: "Failed to create the session.",
            errorId: "err_ambiguous_session_create",
            ok: false,
          });
          return;
        }

        writeJson(response, 202, {
          ok: true,
          sessionId,
          status: "accepted",
          ...(options.deliveryId === null ? {} : { deliveryId: `delivery_create_${sessionId}` }),
        });
        return;
      }

      const continueMatch = url.pathname.match(/^\/eve\/v1\/session\/(ses_\d+)$/);
      if (request.method === "POST" && continueMatch) {
        const sessionId = continueMatch[1];
        if (options.failContinueSession) {
          writeJson(response, 500, {
            error: "Failed to continue fake session",
            errorId: "err_fake_session_continue",
            ok: false,
          });
          return;
        }
        if (options.continueSessionExpired) {
          writeJson(response, 410, {
            ok: false,
            code: "session_expired",
            error: "Session expired",
          });
          return;
        }
        if (options.continueSessionStranded) {
          writeJson(response, 409, STRANDED_SESSION_BODY);
          return;
        }
        if (remainingSessionNotActiveResponses > 0) {
          remainingSessionNotActiveResponses -= 1;
          writeJson(response, 409, {
            ok: false,
            code: "session_not_active",
            error: "The session is no longer active.",
          });
          return;
        }
        writeJson(response, 202, {
          ok: true,
          sessionId,
          status: "accepted",
          ...(options.deliveryId === null
            ? {}
            : { deliveryId: options.deliveryId ?? "delivery_test" }),
        });
        return;
      }

      const streamMatch = url.pathname.match(/^\/eve\/v1\/session\/(ses_\d+)\/stream$/);
      if (request.method === "GET" && streamMatch) {
        streamResponses += 1;
        if (
          options.streamFailure &&
          streamResponses > (options.streamFailure.afterResponses ?? 0)
        ) {
          writeJson(response, options.streamFailure.status, options.streamFailure.body);
          return;
        }
        writeStream(
          response,
          url,
          streamMatch[1]!,
          options.streamLines ?? defaultSessionLines(),
          options.holdStreamOpen ?? false,
          options.streamVersion ?? 27,
        );
        return;
      }

      const cancelMatch = url.pathname.match(/^\/eve\/v1\/session\/(ses_\d+)\/cancel$/);
      if (request.method === "POST" && cancelMatch) {
        // A cancel is a control delivery: Eve answers with its receipt.
        writeJson(response, 202, {
          ok: true,
          sessionId: cancelMatch[1],
          deliveryId: "delivery_cancel",
        });
        return;
      }

      writeJson(response, 404, { error: "Not found" });
    } catch (error) {
      writeJson(response, 500, { error: error instanceof Error ? error.message : "Unknown error" });
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP server address");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => closeServer(server),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }

  server.close();
  // Held-open NDJSON streams would otherwise keep the server alive forever.
  server.closeAllConnections();
  await once(server, "close");
}
