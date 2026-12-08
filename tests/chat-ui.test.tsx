import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ClientSessionState } from "eve/client";

import { ChatThread, type ChatThreadSummary } from "@/components/chat-thread";
import { chatHistory } from "@/eve/chat-history";
import {
  commit,
  completedTurn,
  eventsOfLines,
  FIXTURE_AT,
  linePositions,
  modelStarted,
  questionOpened,
  replyText,
  sessionEnded,
  sessionStarted,
  toolCall,
  turnSettled,
  userMessage,
  type StreamLine,
} from "@/eve/fake-eve-stream.test-helper";

const onTurnFinished = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

function chat(overrides: Partial<ChatThreadSummary & { sessionState: ClientSessionState | null }> = {}) {
  return {
    id: "chat_rich",
    agentConnectionId: "agent_rich",
    agentName: "Research Eve",
    title: "Research thread",
    status: "active" as const,
    sessionState: {
      sessionId: "ses_1",
      streamIndex: 0,
    },
    createdAt: "2026-07-14T00:00:00.000Z",
    updatedAt: "2026-07-14T00:00:00.000Z",
    ...overrides,
  };
}

type ThreadProps = Omit<React.ComponentProps<typeof ChatThread>, "historyMessages"> &
  Partial<Pick<React.ComponentProps<typeof ChatThread>, "historyMessages">>;

function Thread({ historyMessages = [], ...props }: ThreadProps): React.ReactElement {
  return <ChatThread historyMessages={historyMessages} {...props} />;
}

/** A stored session: the events the page loads and the cursor that follows them. */
function stored(lines: readonly StreamLine[], sessionId = "ses_1") {
  return {
    events: eventsOfLines(lines),
    sessionState: { sessionId, streamIndex: lines.length },
  };
}

const encoder = new TextEncoder();

function encodeLine(line: StreamLine): Uint8Array {
  return encoder.encode(`${JSON.stringify(line)}\n`);
}

function startIndexOf(input: RequestInfo | URL | undefined): number {
  const match = /[?&]startIndex=(\d+)/.exec(String(input ?? ""));
  return match ? Number(match[1]) : 0;
}

function streamHeaders(tailIndex: number): HeadersInit {
  return {
    "content-type": "application/x-ndjson; charset=utf-8",
    "x-eve-stream-format": "ndjson",
    "x-eve-stream-tail-index": String(tailIndex),
    "x-eve-stream-version": "27",
  };
}

/**
 * A finished stream read of `lines`, served from the request's start index.
 * The tail sits just before them, so they arrive as live lines: Eve reports
 * only turns it saw settle live through `onFinish`.
 */
function ndjson(lines: readonly StreamLine[], input?: RequestInfo | URL): Response {
  return new Response(lines.map((line) => JSON.stringify(line)).join("\n") + (lines.length ? "\n" : ""), {
    status: 200,
    headers: streamHeaders(startIndexOf(input) - 1),
  });
}

type LiveSession = {
  /** Serves a stream read: the log from its start index, then every later line. */
  read: (input: RequestInfo | URL, init?: RequestInit) => Response;
  append: (lines: readonly StreamLine[]) => void;
  /** Ends every open read, as Eve does when it closes the stream. */
  end: () => void;
};

/**
 * An Agent's session log, read the way Eve's stream route serves it: each read
 * starts at its line position and stays open for lines appended later.
 * Lines are numbered as Eve numbers them. Served lines arrive live, past the tail.
 */
function liveSession(initial: readonly StreamLine[] = []): LiveSession {
  const log: StreamLine[] = [...initial];
  type Reader = { controller: ReadableStreamDefaultController<Uint8Array>; next: number };
  const readers = new Set<Reader>();
  const entryAt = (position: number): number => {
    const index = linePositions(log).of.findIndex((at) => at >= position);
    return index < 0 ? log.length : index;
  };
  const flush = (reader: Reader) => {
    while (reader.next < log.length) {
      reader.controller.enqueue(encodeLine(log[reader.next]!));
      reader.next += 1;
    }
  };
  return {
    read(input, init) {
      const start = startIndexOf(input);
      let reader!: Reader;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          reader = { controller, next: entryAt(start) };
        },
      });
      readers.add(reader);
      flush(reader);
      init?.signal?.addEventListener("abort", () => {
        if (readers.delete(reader)) reader.controller.error(new DOMException("Aborted", "AbortError"));
      });
      return new Response(body, { headers: streamHeaders(start - 1) });
    },
    append(lines) {
      log.push(...lines);
      for (const reader of readers) flush(reader);
    },
    end() {
      for (const reader of readers) reader.controller.close();
      readers.clear();
    },
  };
}

function accepted(sessionId = "ses_1", deliveryId = "delivery_1"): Response {
  return Response.json({ sessionId, deliveryId }, { headers: { "x-eve-session-id": sessionId } });
}

const isPostCall = (call: readonly unknown[]): boolean =>
  (call[1] as RequestInit | undefined)?.method === "POST";

const isStreamCall = (call: readonly unknown[]): boolean =>
  String(call[0]).includes("/stream");

const postBodies = (fetchMock: { mock: { calls: unknown[][] } }): unknown[] =>
  fetchMock.mock.calls
    .filter(isPostCall)
    .map((call) => JSON.parse(String((call[1] as RequestInit).body)));

/** Answers each POST and each stream read by request, not by call order. */
function turnFetch(
  post: (input: RequestInfo | URL, init: RequestInit) => Response | Promise<Response>,
  stream: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response> = (input) =>
    ndjson([], input),
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") return post(input, init);
    if (isStreamCall([input])) return stream(input, init);
    throw new Error(`Unexpected request: ${String(input)}`);
  });
}

/** A stored session resumes on mount; the composer opens once it has caught up. */
async function composerReady(): Promise<void> {
  await waitFor(() => expect(screen.getByLabelText("Message")).toBeEnabled());
}

/** Comfortably past the thread's own watch interval, so a live watch would fire. */
const CREATE_WATCH_GRACE_MS = 2_500;

const challenge =
  'Bearer realm="eveland", authorization_uri="https://identity.example.com/api/identity/login", project_id="project_support", display_name="Eveland"';

function callSettled(
  callId: string,
  output: unknown,
  { turnId = "turn_1", runId = "run_1" } = {},
): StreamLine {
  const scope = { runId, turnId };
  return commit(
    { type: "call.started", scope, data: { callId } },
    { type: "call.settled", scope, data: { callId, outcome: "completed", output } },
  );
}

/** The model run ends asking for tools; Eve opens interactions after it. */
function toolCallsDone({ turnId = "turn_1", runId = "run_1" } = {}): StreamLine {
  return commit({
    type: "model.settled",
    scope: { runId, turnId },
    data: { runId, outcome: "completed", finishReason: "tool-calls" },
  });
}

function turnPaused(interactionIds: readonly string[], turnId = "turn_1"): StreamLine {
  return commit({
    type: "turn.paused",
    scope: { turnId },
    data: { turnId, awaiting: interactionIds.map((interactionId) => ({ interactionId })) },
  });
}

function approvalOpened(
  interactionId: string,
  callId: string,
  prompt: string,
  options: readonly { id: string; label: string; style?: string }[],
  { turnId = "turn_1", runId = "run_1" } = {},
): StreamLine {
  return commit({
    type: "interaction.opened",
    scope: { runId, turnId },
    data: {
      interactionId,
      request: { kind: "approval", prompt, display: "confirmation", options },
      subject: { callId },
    },
  });
}

const METRIC_OPTIONS = [
  { id: "subscription", label: "Subscribers" },
  { id: "gmv_payors", label: "Payors" },
];

/** A turn parked on the paid-user metric question. */
function parkedMetricQuestion(): StreamLine[] {
  return [
    sessionStarted(),
    userMessage("Report paid users"),
    modelStarted(),
    toolCallsDone(),
    questionOpened({
      interactionId: "call_metric",
      prompt: "Which paid-user metric?",
      options: METRIC_OPTIONS,
    }),
    turnPaused(["call_metric"]),
  ];
}

describe("ChatThread with Eve and AI Elements", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    onTurnFinished.mockReset();
    window.sessionStorage.clear();
  });

  it("shows the old-deployment guidance and blocks resending an accepted message", async () => {
    const fetchMock = turnFetch(() =>
      Response.json(
        {
          code: "unsupported_eve_version",
          accepted: true,
          error:
            "Upgrade this Agent to Eve 1.9 or newer, then start a new chat. This message was already accepted; do not resend it.",
        },
        { status: 409 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<Thread chat={chat()} events={[]} />);
    await composerReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Run the job" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("do not resend"));
    expect(screen.getByLabelText("Message")).toBeDisabled();
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1);
  });

  it("offers no retry for a first message an old deployment already accepted", async () => {
    const fetchMock = turnFetch(() =>
      Response.json(
        {
          code: "unsupported_eve_version",
          accepted: true,
          error: "Upgrade this Agent to Eve 1.9 or newer. This message was already accepted; do not resend it.",
        },
        { status: 409 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <Thread
        chat={chat({ id: "chat_old_deployment_create", sessionState: null })}
        events={[]}
        pendingUserMessage="Run the job"
      />,
    );

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("do not resend"));
    expect(screen.queryByRole("button", { name: "Retry message" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1);
  });

  it("renders Eve text, files, reasoning, and completed tool calls from stored events", async () => {
    vi.stubGlobal("fetch", turnFetch(() => accepted()));
    const session = stored([
      sessionStarted(),
      userMessage([
        { kind: "text", text: "Read this report" },
        {
          kind: "file",
          filename: "1.docx",
          mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          size: 42,
          url: "https://files.example.com/1.docx",
        },
      ]),
      modelStarted(),
      commit({
        type: "content.completed",
        scope: { runId: "run_1", turnId: "turn_1" },
        data: {
          kind: "reasoning",
          partId: "run_1.0",
          phase: "narration",
          runId: "run_1",
          value: "I should inspect the report before answering.",
        },
      }),
      toolCall({ callId: "call_1", name: "read_report", input: { page: 1 } }),
      callSettled("call_1", { summary: "Revenue increased." }),
      replyText("Revenue increased this quarter.", { partId: "run_1.1" }),
      turnSettled("completed", { reply: ["run_1.1"] }),
    ]);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);

    expect(screen.getByText("Read this report")).toBeInTheDocument();
    expect(screen.getByText("1.docx")).toBeInTheDocument();
    const mediaType = screen.getByText(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(mediaType.parentElement?.parentElement).toHaveClass("h-auto", "max-w-full", "py-1.5");
    expect(screen.getByText("Revenue increased this quarter.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Thought for a few seconds/i }));
    expect(await screen.findByText("I should inspect the report before answering.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Read report/i }));
    expect(await screen.findByText('"Revenue increased."')).toBeInTheDocument();
  });

  it("renders streamed tool input before Eve validates the call", async () => {
    const fetchMock = turnFetch(
      () => accepted(),
      liveSession([
        sessionStarted(),
        userMessage("Inspect the report"),
        modelStarted(),
        {
          progress: {
            type: "call.input",
            scope: { runId: "run_1", turnId: "turn_1" },
            data: {
              callId: "call_1",
              kind: "tool",
              name: "read_report",
              delta: '{"page":1,"section":"reve',
            },
          },
        },
      ]).read,
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ sessionState: null })} events={[]} />);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Inspect the report" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    fireEvent.click(await screen.findByRole("button", { name: /Read report/i }));
    expect(screen.getByText('{"page":1,"section":"reve', { exact: false })).toBeInTheDocument();
  });

  it("submits a structured approval option through the Eve continuation route", async () => {
    const session = stored([
      sessionStarted(),
      userMessage("Delete record 7"),
      modelStarted(),
      toolCall({ callId: "call_1", name: "delete_record", input: { id: 7 } }),
      toolCallsDone(),
      approvalOpened("req_1", "call_1", "Delete record 7?", [
        { id: "approve", label: "Allow", style: "primary" },
        { id: "cancel", label: "Cancel", style: "danger" },
      ]),
      turnPaused(["req_1"]),
    ]);
    const fetchMock = turnFetch(
      () => accepted(),
      liveSession().read,
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    await composerReady();

    expect(screen.getByText("Delete record 7?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    const post = fetchMock.mock.calls.find(isPostCall);
    expect(post?.[0]).toBe("/api/chats/chat_rich/agent/eve/v1/session/ses_1");
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({
      answers: [{ interactionId: "req_1", optionId: "approve" }],
    });
    expect(String(fetchMock.mock.calls.find(isStreamCall)?.[0])).toContain(
      `startIndex=${session.sessionState.streamIndex}`,
    );
  });

  it("holds a multi-question batch until every question is answered", async () => {
    const session = stored([
      sessionStarted(),
      userMessage("Report paid users"),
      modelStarted(),
      toolCallsDone(),
      questionOpened({
        interactionId: "call_metric",
        prompt: "Which paid-user metric?",
        options: [
          { id: "subscription", label: "Subscribers" },
          {
            id: "gmv_payors",
            label: "Payors",
            description: "Count unique accounts that completed a payment.",
          } as { id: string; label: string },
        ],
      }),
      questionOpened({
        interactionId: "call_baseline",
        prompt: "Which comparison baseline?",
        options: [
          { id: "full_last_month", label: "Whole last month" },
          { id: "same_period", label: "Same period last month" },
        ],
      }),
      turnPaused(["call_metric", "call_baseline"]),
    ]);
    const fetchMock = turnFetch(
      () => accepted(),
      liveSession().read,
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    await composerReady();

    expect(screen.queryByText("Parameters")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Payors" })).toHaveClass("w-full");
    expect(screen.getByText("Count unique accounts that completed a payment.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Same period last month" }));
    expect(await screen.findByText(/Selected: Same period last month/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(0);
    // A draft is revisable until the batch goes out.
    expect(screen.getByRole("button", { name: "Same period last month" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Whole last month" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Payors" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({
      answers: [
        { interactionId: "call_metric", optionId: "gmv_payors" },
        { interactionId: "call_baseline", optionId: "same_period" },
      ],
    });
  });

  it("keeps a rejected answer answerable instead of stranding it", async () => {
    const session = stored(parkedMetricQuestion());
    const fetchMock = turnFetch(
      () => Response.json({ error: "Unable to reach Eve agent" }, { status: 502 }),
      liveSession().read,
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    await composerReady();

    fireEvent.click(screen.getByRole("button", { name: "Payors" }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(await screen.findByRole("button", { name: "Subscribers" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Payors" })).toHaveAttribute("aria-pressed", "true");
  });

  it("replays the option a stored answer picked", async () => {
    vi.stubGlobal("fetch", turnFetch(() => accepted()));
    const session = stored([
      ...parkedMetricQuestion(),
      commit({
        type: "interaction.settled",
        scope: { turnId: "turn_1" },
        data: {
          interactionId: "call_metric",
          outcome: "accepted",
          response: { optionId: "gmv_payors" },
        },
      }),
      turnSettled("completed"),
    ]);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);

    expect(await screen.findByText(/Responded: Payors/)).toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toBeEnabled();
  });

  it("submits freeform text through the same continuation contract", async () => {
    const session = stored([
      sessionStarted(),
      userMessage("Ask the operator"),
      modelStarted(),
      toolCallsDone(),
      questionOpened({
        interactionId: "req_text",
        prompt: "What should I tell the operator?",
        display: "text",
        allowFreeform: true,
      }),
      turnPaused(["req_text"]),
    ]);
    const fetchMock = turnFetch(
      () => accepted(),
      liveSession().read,
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    await composerReady();

    const response = screen.getByLabelText("Response");
    expect(response.tagName).toBe("TEXTAREA");
    fireEvent.change(response, { target: { value: "Proceed carefully" } });
    fireEvent.keyDown(response, { key: "Enter", shiftKey: true });
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(0);
    fireEvent.keyDown(response, { key: "Enter" });

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({
      answers: [{ interactionId: "req_text", text: "Proceed carefully" }],
    });
  });

  it("renders falsy tool outputs instead of dropping valid results", async () => {
    vi.stubGlobal("fetch", turnFetch(() => accepted()));
    const session = stored([
      sessionStarted(),
      userMessage("How many rows?"),
      modelStarted(),
      toolCall({ callId: "call_count", name: "count_rows" }),
      callSettled("call_count", 0),
      turnSettled("completed"),
    ]);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    fireEvent.click(screen.getByRole("button", { name: /Count rows/i }));

    expect(await screen.findByText("0")).toBeInTheDocument();
  });

  it("sends a persisted pending first message after the chat route mounts", async () => {
    const fetchMock = turnFetch(
      () => accepted("ses_1", "delivery_1"),
      (input) => ndjson([sessionStarted(), ...completedTurn("Hello Eve", "Hello from Eve.")], input),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_pending", sessionState: null })}
        events={[]}
        pendingUserMessage="Hello Eve"
        onTurnFinished={onTurnFinished}
      />,
    );

    expect(await screen.findByText("Hello from Eve.")).toBeInTheDocument();
    const create = fetchMock.mock.calls.find(isPostCall);
    expect(create?.[0]).toBe("/api/chats/chat_pending/agent/eve/v1/session");
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ message: "Hello Eve" });
    await waitFor(() => expect(onTurnFinished).toHaveBeenCalledTimes(1));
  });

  it("reports a turn that settled inside the catch-up read", async () => {
    const lines = [sessionStarted(), ...completedTurn("Hello Eve", "Hello from Eve.")];
    const fetchMock = turnFetch(
      () => accepted("ses_1", "delivery_1"),
      () => new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
        status: 200,
        headers: streamHeaders(lines.length - 1),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_fast_reply", sessionState: null })}
        events={[]}
        pendingUserMessage="Hello Eve"
        onTurnFinished={onTurnFinished}
      />,
    );

    expect(await screen.findByText("Hello from Eve.")).toBeInTheDocument();
    await waitFor(() => expect(onTurnFinished).toHaveBeenCalledTimes(1));
  });

  it("sends persisted first-message attachments after the chat route mounts", async () => {
    const pendingMessage = [
      { type: "text" as const, text: "Review this" },
      {
        type: "file" as const,
        data: "data:text/plain;base64,aGVsbG8=",
        filename: "report.txt",
        mediaType: "text/plain",
      },
    ];
    const fetchMock = turnFetch(() => accepted());
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_pending_file", sessionState: null })}
        events={[]}
        pendingUserMessage={pendingMessage}
      />,
    );

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    const create = fetchMock.mock.calls.find(isPostCall);
    expect(create?.[0]).toBe("/api/chats/chat_pending_file/agent/eve/v1/session");
    expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({ message: pendingMessage });
  });

  it("renders a pending first-message attachment before Eve confirms the turn", async () => {
    const pendingMessage = [
      { type: "text" as const, text: "Review this" },
      {
        type: "file" as const,
        data: "data:image/png;base64,aGVsbG8=",
        filename: "diagram.png",
        mediaType: "image/png",
      },
    ];
    let resolveSession!: (response: Response) => void;
    const sessionResponse = new Promise<Response>((resolve) => {
      resolveSession = resolve;
    });
    const fetchMock = turnFetch(
      () => sessionResponse,
      (input) =>
        ndjson(
          [
            sessionStarted(),
            userMessage([
              { kind: "text", text: "Review this" },
              {
                kind: "file",
                filename: "diagram.png",
                mediaType: "image/png",
                url: "data:image/png;base64,aGVsbG8=",
              },
            ]),
            modelStarted(),
            replyText("Looks fine."),
            turnSettled("completed", { reply: ["run_1.0"] }),
          ],
          input,
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_pending_preview", sessionState: null })}
        events={[]}
        pendingUserMessage={pendingMessage}
      />,
    );

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(screen.getByRole("img", { name: "diagram.png" })).toBeInTheDocument();

    resolveSession(accepted());
    expect(await screen.findByText("Looks fine.")).toBeInTheDocument();
    expect(screen.getAllByRole("img", { name: "diagram.png" })).toHaveLength(1);
  });

  it("converts an attached file into Eve message content before sending", async () => {
    const file = new File(["hello"], "report.txt", { type: "text/plain" });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:report");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "blob:report") {
        return new Response("hello", { headers: { "content-type": "text/plain" } });
      }
      if (init?.method === "POST") return accepted();
      return ndjson([], input);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_file", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Upload files"), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Review this" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    const postCall = fetchMock.mock.calls.find(isPostCall);
    expect(String(postCall?.[0])).toMatch(/\/api\/chats\/chat_file\/agent\/eve\/v1\/session$/);
    expect(JSON.parse(String(postCall?.[1]?.body))).toMatchObject({
      message: [
        { type: "text", text: "Review this" },
        {
          type: "file",
          data: "data:text/plain;base64,aGVsbG8=",
          filename: "report.txt",
          mediaType: "text/plain",
        },
      ],
    });
  });

  it("cancels the running turn, authenticated like every other request", async () => {
    const getAccessToken = vi.fn(async () => "app-token");
    const live = liveSession([
      sessionStarted(),
      userMessage("Start a long task", { turnId: "turn_7", deliveryId: "delivery_2" }),
      modelStarted({ turnId: "turn_7" }),
    ]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (String(input).endsWith("/cancel")) {
        return Response.json({ ok: true, sessionId: "ses_1", deliveryId: "delivery_cancel" });
      }
      if (init?.method === "POST") return accepted("ses_1", "delivery_2");
      return live.read(input, init);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ sessionState: null })}
        events={[]}
        getAccessToken={getAccessToken}
      />,
    );

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Start a long task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop generating" }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/cancel"))).toBe(true),
    );
    const cancelCall = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/cancel"));
    expect(cancelCall?.[1]?.method).toBe("POST");
    const cancelHeaders = new Headers(cancelCall?.[1]?.headers);
    expect(cancelHeaders.get("authorization")).toBe("Bearer app-token");
    expect(JSON.parse(String(cancelCall?.[1]?.body))).toEqual({ turnId: "turn_7" });
  });

  it("retries the original turn with a Caller Token after an Eveland route challenge", async () => {
    const getAccessToken = vi.fn(async () => "app-token");
    const getCallerToken = vi.fn(async () => "caller-token");
    const respondToAuthenticationChallenge = vi.fn(async (header: string | null) => {
      expect(header).toBe(challenge);
      return "caller-token";
    });
    const seenAuthorization: Array<string | null> = [];
    const fetchMock = turnFetch(
      (_input, init) => {
        const authorization = new Headers(init.headers).get("authorization");
        seenAuthorization.push(authorization);
        if (authorization === "Bearer app-token") {
          return Response.json(
            { code: "authentication_required", error: "Eveland authentication is required." },
            { status: 401, headers: { "cache-control": "no-store", "www-authenticate": challenge } },
          );
        }
        return accepted("ses_authenticated");
      },
      (input) => ndjson([sessionStarted(), ...completedTurn("Authenticate me", "Done")], input),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_auth", sessionState: null })}
        events={[]}
        pendingUserMessage="Authenticate me"
        getAccessToken={getAccessToken}
        getCallerToken={getCallerToken}
        respondToAuthenticationChallenge={respondToAuthenticationChallenge}
        onTurnFinished={onTurnFinished}
      />,
    );

    await waitFor(() => expect(seenAuthorization).toHaveLength(2));
    expect(seenAuthorization).toEqual(["Bearer app-token", "Bearer caller-token"]);
    expect(respondToAuthenticationChallenge).toHaveBeenCalledTimes(1);
    expect(getCallerToken).toHaveBeenCalled();
  });

  it("asks for a re-read when Eveland says the session expired, keeping the draft", async () => {
    const onChatStale = vi.fn();
    const posted: string[] = [];
    vi.stubGlobal(
      "fetch",
      turnFetch((input) => {
        posted.push(String(input));
        return Response.json(
          { code: "session_expired", error: "Session expired", ok: false },
          { status: 410, headers: { "cache-control": "no-store" } },
        );
      }),
    );
    const session = stored(
      [sessionStarted(), ...completedTurn("My dog is Biscuit", "Good name.", { turnId: "turn_0" })],
      "ses_old",
    );

    render(
      <Thread
        chat={chat({ id: "chat_expired", sessionState: session.sessionState })}
        events={session.events}
        onChatStale={onChatStale}
      />,
    );

    await composerReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "What is my dog called?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // The proxy recorded ses_old as over; the re-read hands this thread a
    // store without it, whose next send creates a replacement session that
    // the proxy seeds with the earlier conversation.
    await waitFor(() => expect(onChatStale).toHaveBeenCalled(), { timeout: 5_000 });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatch(/\/api\/chats\/chat_expired\/agent\/eve\/v1\/session\/ses_old$/);
    expect(screen.getByRole("alert")).toHaveTextContent("Session expired");
    expect(screen.getByLabelText("Message")).toHaveValue("What is my dog called?");
    expect(screen.getByText("My dog is Biscuit")).toBeInTheDocument();
  });

  it("asks for a re-read when Eve says the session is stranded, keeping the draft", async () => {
    const onChatStale = vi.fn();
    const posted: string[] = [];
    vi.stubGlobal(
      "fetch",
      turnFetch((input) => {
        posted.push(String(input));
        return Response.json(
          {
            code: "session_stranded",
            error: "This session is no longer available.",
            eveVersion: "1.8.0",
            ok: false,
          },
          { status: 409, headers: { "cache-control": "no-store" } },
        );
      }),
    );
    const session = stored(
      [sessionStarted(), ...completedTurn("My dog is Biscuit", "Good name.", { turnId: "turn_0" })],
      "ses_old",
    );

    render(
      <Thread
        chat={chat({ id: "chat_stranded", sessionState: session.sessionState })}
        events={session.events}
        onChatStale={onChatStale}
      />,
    );

    await composerReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "What is my dog called?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(onChatStale).toHaveBeenCalled(), { timeout: 5_000 });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatch(/\/api\/chats\/chat_stranded\/agent\/eve\/v1\/session\/ses_old$/);
    expect(screen.getByLabelText("Message")).toHaveValue("What is my dog called?");
  });

  it("does not repeat the Eveland authentication flow when the Caller Token is rejected", async () => {
    const respondToAuthenticationChallenge = vi
      .fn<(header: string | null) => Promise<string | null>>()
      .mockResolvedValueOnce("caller-token")
      .mockResolvedValueOnce(null);
    const seenAuthorization: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      turnFetch((_input, init) => {
        seenAuthorization.push(new Headers(init.headers).get("authorization"));
        return Response.json(
          { code: "authentication_required", error: "Eveland authentication is required." },
          { status: 401, headers: { "cache-control": "no-store", "www-authenticate": challenge } },
        );
      }),
    );

    render(
      <Thread
        chat={chat({ id: "chat_rejected_caller", sessionState: null })}
        events={[]}
        pendingUserMessage="Authenticate me once"
        getAccessToken={async () => "app-token"}
        getCallerToken={async () => "caller-token"}
        respondToAuthenticationChallenge={respondToAuthenticationChallenge}
      />,
    );

    await screen.findByRole("alert");
    expect(seenAuthorization).toEqual(["Bearer app-token", "Bearer caller-token"]);
    expect(respondToAuthenticationChallenge).toHaveBeenCalledTimes(1);
    expect(onTurnFinished).not.toHaveBeenCalled();
  });

  it("renders connection sign-in requests without exposing credentials", () => {
    vi.stubGlobal(
      "fetch",
      turnFetch(
        () => accepted(),
        liveSession().read,
      ),
    );
    const session = stored([
      sessionStarted(),
      userMessage("Read my Notion"),
      modelStarted(),
      toolCallsDone(),
      commit({
        type: "interaction.opened",
        scope: { runId: "run_1", turnId: "turn_1" },
        data: {
          interactionId: "signin_notion",
          request: {
            kind: "sign-in",
            prompt: "Connect Notion to continue.",
            signIn: {
              name: "notion",
              displayName: "Notion",
              url: "https://auth.example.com/notion",
              userCode: "ABCD-1234",
            },
          },
          subject: { turnId: "turn_1" },
        },
      }),
      turnPaused(["signin_notion"]),
    ]);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);

    expect(screen.getByText("Connect Notion to continue.")).toBeInTheDocument();
    expect(screen.getByText("ABCD-1234")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Authorize Notion" })).toHaveAttribute(
      "href",
      "https://auth.example.com/notion",
    );
  });

  it("shows an earlier session's sign-in as ended, without its link", async () => {
    vi.stubGlobal("fetch", turnFetch(() => accepted(), liveSession().read));
    const earlier = eventsOfLines([
      sessionStarted(),
      userMessage("Read my Notion"),
      modelStarted(),
      toolCallsDone(),
      commit({
        type: "interaction.opened",
        scope: { runId: "run_1", turnId: "turn_1" },
        data: {
          interactionId: "signin_old",
          request: {
            kind: "sign-in",
            prompt: "Connect Notion to continue.",
            signIn: { name: "notion", displayName: "Notion", url: "https://auth.example.com/notion" },
          },
          subject: { turnId: "turn_1" },
        },
      }),
      turnPaused(["signin_old"]),
    ]).map((payload, index) => ({
      id: `evt_${index}`,
      chatId: "chat_rich",
      eventIndex: index,
      sessionId: "ses_old",
      streamIndex: null,
      streamLineIndex: null,
      type: payload.type,
      payload,
      createdAt: new Date(FIXTURE_AT),
    }));
    const session = stored([sessionStarted(), ...completedTurn("Hi", "Hello")]);

    render(
      <Thread
        chat={chat({ sessionState: session.sessionState })}
        events={session.events}
        historyMessages={chatHistory(earlier, "ses_1").messages}
      />,
    );
    await composerReady();

    expect(screen.getByText("Notion authorization ended")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Authorize Notion" })).not.toBeInTheDocument();
  });

  it("keeps failed chats retryable while completed chats stay read-only", async () => {
    vi.stubGlobal("fetch", turnFetch(() => accepted()));
    const { rerender } = render(<Thread chat={chat({ status: "failed" })} events={[]} />);

    await composerReady();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();

    rerender(<Thread chat={chat({ status: "completed" })} events={[]} />);
    expect(screen.getByLabelText("Message")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  });

  it("shows the upstream Eve error id when session creation fails", async () => {
    const fetchMock = turnFetch(() =>
      Response.json(
        {
          error: "Failed to create the session. Error ID: err_session_create_123",
          errorId: "err_session_create_123",
          ok: false,
        },
        { status: 500 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_failed_create", sessionState: null })}
        events={[]}
        pendingUserMessage="Start analysis"
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Failed to create the session. Error ID: err_session_create_123",
    );
    // A 500 leaves the create unproven: the composer stays closed and the
    // first message waits for the user to ask for it again.
    expect(await screen.findByRole("button", { name: "Retry message" })).toBeEnabled();
    expect(screen.getByLabelText("Message")).toBeDisabled();
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1);
  });

  it("adopts the session an ambiguous create left behind on an explicit retry", async () => {
    const posts: string[] = [];
    const fetchMock = turnFetch(
      (_input, init) => {
        posts.push(String(init.body));
        if (posts.length === 1) {
          return Response.json({ error: "Failed to create the session.", ok: false }, { status: 500 });
        }
        return Response.json(
          { sessionId: "ses_committed", deliveryId: "delivery_1" },
          { status: 202, headers: { "x-eve-session-id": "ses_committed" } },
        );
      },
      (input) => ndjson([sessionStarted(), ...completedTurn("Run this once", "Done")], input),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_adopts_create", sessionState: null })}
        events={[]}
        pendingUserMessage="Run this once"
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Retry message" }));

    await waitFor(() => expect(posts).toHaveLength(2));
    expect(JSON.parse(posts[1]!)).toMatchObject({ message: "Run this once" });
    // The adopted session reopens the composer and replays from its start.
    await waitFor(() => expect(screen.getByLabelText("Message")).toBeEnabled());
    const streamCall = fetchMock.mock.calls.find(
      ([input, init]) => init?.method !== "POST" && String(input).includes("ses_committed"),
    );
    // Nothing of the adopted session has been seen, so the replay starts at
    // its first line — the eve client leaves index 0 implicit.
    expect(String(streamCall?.[0])).not.toMatch(/startIndex=[1-9]/);
    expect(await screen.findByText("Done")).toBeInTheDocument();
    expect(posts).toHaveLength(2);
  });

  it("waits for an explicit retry when a stored create is still unconfirmed", async () => {
    const fetchMock = turnFetch(() =>
      Response.json(
        { sessionId: "ses_recovered", deliveryId: "delivery_1" },
        { status: 202, headers: { "x-eve-session-id": "ses_recovered" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({
          id: "chat_ambiguous_create",
          sessionCreateUnconfirmed: true,
          sessionState: null,
          status: "failed",
        })}
        events={[]}
        pendingUserMessage="Run this once"
      />,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(0);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The previous session creation result could not be confirmed.",
    );
    expect(screen.getByLabelText("Message")).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Retry message" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({ message: "Run this once" });
  });

  it("adopts persisted history and open approvals with a concurrent session", async () => {
    const fetchMock = turnFetch(
      () => {
        throw new Error("Adopting a stored snapshot must not send a turn");
      },
      liveSession().read,
    );
    vi.stubGlobal("fetch", fetchMock);
    const before = chat({
      sessionState: null,
      sessionCreateInProgress: true,
      sessionCreateUnconfirmed: true,
    });
    const { rerender } = render(
      <Thread chat={before} events={[]} pendingUserMessage="First message" />,
    );
    const session = stored(
      [
        sessionStarted(),
        userMessage("First message"),
        modelStarted(),
        replyText("Persisted winner response"),
        toolCall({ callId: "call_1", name: "delete_record", input: { id: 7 } }),
        toolCallsDone(),
        approvalOpened("req_winner", "call_1", "Delete record 7?", [{ id: "approve", label: "Allow" }]),
        turnPaused(["req_winner"]),
      ],
      "ses_winner",
    );
    rerender(
      <Thread
        chat={{
          ...before,
          sessionState: session.sessionState,
          sessionCreateInProgress: false,
          sessionCreateUnconfirmed: false,
        }}
        events={session.events}
        pendingUserMessage={null}
      />,
    );

    expect(screen.getByText("Persisted winner response")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled());
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(0);
  });

  it("discards the challenged create when adopting its winner but retains Caller authentication", async () => {
    const before = chat({ id: "chat_auth_race", sessionState: null });
    const posts: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const winner = stored(
      [
        sessionStarted(),
        ...completedTurn("Run this once", "Winner already handled it", { turnId: "turn_winner" }),
      ],
      "ses_winner",
    );
    const fetchMock = turnFetch((input, init) => {
      posts.push({
        url: String(input),
        authorization: new Headers(init.headers).get("authorization"),
        body: JSON.parse(String(init.body)),
      });
      if (posts.length === 1) {
        return Response.json(
          { code: "authentication_required", error: "Authenticate" },
          { status: 401, headers: { "www-authenticate": 'Bearer realm="eveland"' } },
        );
      }
      if (String(input).endsWith("/session")) {
        return Response.json(
          { error: "A session create for this chat is already in progress" },
          { status: 409 },
        );
      }
      return accepted("ses_winner", "delivery_next");
    });
    vi.stubGlobal("fetch", fetchMock);
    function Harness(): React.ReactElement {
      const [snapshot, setSnapshot] = React.useState(before);
      return (
        <Thread
          chat={snapshot}
          events={snapshot.sessionState ? winner.events : []}
          pendingUserMessage={snapshot.sessionState ? null : "Run this once"}
          getAccessToken={async () => "app-token"}
          getCallerToken={async () => "caller-token"}
          respondToAuthenticationChallenge={async () => "caller-token"}
          onChatStale={() => setSnapshot({ ...before, sessionState: winner.sessionState })}
        />
      );
    }
    render(<Harness />);
    await waitFor(() => expect(screen.getByLabelText("Message")).toBeEnabled());
    // Give the deferred authentication retry effect a chance to run after the
    // session-key remount: it must not turn the old create into a continuation.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(posts).toHaveLength(2);
    expect(posts.every(({ url }) => url.endsWith("/session"))).toBe(true);
    expect(screen.getByText("Winner already handled it")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Next message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2]).toMatchObject({
      url: "/api/chats/chat_auth_race/agent/eve/v1/session/ses_winner",
      authorization: "Bearer caller-token",
      body: { message: "Next message", turnPolicy: "queue" },
    });
  });

  it("adopts the session a create it lost commits after the first re-read", async () => {
    // The chat as the server holds it: another request owns the create claim
    // and has not persisted anything yet.
    let storedChat: ChatThreadSummary & { pendingUserMessage: string | null } = {
      ...chat({
        id: "chat_deferred_winner",
        sessionCreateInProgress: true,
        sessionCreateUnconfirmed: true,
        sessionState: null,
      }),
      pendingUserMessage: "Run this once",
    };
    const reads: number[] = [];
    const fetchMock = turnFetch(
      () => Response.json({ error: "conflict", ok: false }, { status: 409 }),
      (input) => ndjson([sessionStarted(), ...completedTurn("Run this once", "Done")], input),
    );
    vi.stubGlobal("fetch", fetchMock);

    function Harness(): React.ReactElement {
      const [snapshot, setSnapshot] = React.useState(storedChat);
      return (
        <Thread
          chat={snapshot}
          events={[]}
          pendingUserMessage={snapshot.pendingUserMessage}
          onChatStale={() => {
            reads.push(reads.length);
            setSnapshot({ ...storedChat });
          }}
        />
      );
    }

    render(<Harness />);

    // The winner owns this create, so nothing here sends and nothing here
    // offers a retry that could only conflict with it.
    await waitFor(() => expect(reads.length).toBeGreaterThan(1), { timeout: 4_000 });
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(0);
    expect(screen.getByLabelText("Message")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Retry message" })).not.toBeInTheDocument();

    // The winner commits, long after the first re-read went out.
    storedChat = {
      ...storedChat,
      pendingUserMessage: null,
      sessionCreateInProgress: false,
      sessionCreateUnconfirmed: false,
      sessionState: { sessionId: "ses_winner", streamIndex: 0 },
    };

    // Nothing tells this page; the watch has to find it and hand the session
    // to a store that already read its own.
    await waitFor(() => expect(screen.getByLabelText("Message")).toBeEnabled(), { timeout: 4_000 });
    const settled = reads.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, CREATE_WATCH_GRACE_MS));
    });
    // The claim is gone, so the watch is too.
    expect(reads).toHaveLength(settled);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "And now this" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // The store read its session at mount, before there was one to read. The
    // adopted session only reaches it as a fresh mount, and this is where the
    // difference shows: the next turn continues ses_winner instead of asking
    // for a second session of its own.
    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    const [sent] = fetchMock.mock.calls.filter(isPostCall);
    expect(String(sent?.[0])).toContain("ses_winner");
  }, 15_000);

  it("reopens the composer when the Agent refused the create outright", async () => {
    const fetchMock = turnFetch(() =>
      Response.json(
        { sessionId: "ses_composed", deliveryId: "delivery_1" },
        { status: 202, headers: { "x-eve-session-id": "ses_composed" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({
          id: "chat_refused_create",
          sessionCreateUnconfirmed: false,
          sessionState: null,
          status: "failed",
        })}
        events={[]}
        pendingUserMessage="Run this once"
      />,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // No session can exist, so nothing is resent on its own. The message is
    // still there and still unsent, so the user is told and offered the
    // retry — or edits and sends something else from the open composer.
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(0);
    expect(screen.getByText("Run this once")).toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("The Agent did not accept this message.");
    fireEvent.click(screen.getByRole("button", { name: "Retry message" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({ message: "Run this once" });
  });

  it("asks for a re-read when Eve says the session is no longer active", async () => {
    const onChatStale = vi.fn();
    vi.stubGlobal(
      "fetch",
      turnFetch(() =>
        Response.json(
          { code: "session_not_active", error: "The session is no longer active." },
          { status: 409 },
        ),
      ),
    );
    const session = stored([sessionStarted(), ...completedTurn("Hi", "Hello")]);

    render(
      <Thread
        chat={chat({ id: "chat_lost_session", sessionState: session.sessionState })}
        events={session.events}
        onChatStale={onChatStale}
      />,
    );

    await composerReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Still there?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // The proxy recorded ses_1 as over; the re-read is how this thread gets
    // a store without it, whose next send creates a session in its place.
    await waitFor(() => expect(onChatStale).toHaveBeenCalled(), { timeout: 5_000 });
    expect(screen.getByRole("alert")).toHaveTextContent("The session is no longer active.");
    // The draft outlives the store that failed to send it.
    expect(screen.getByLabelText("Message")).toHaveValue("Still there?");
  });

  it("shows the error id when an accepted session fails in the stream", async () => {
    const failure = {
      code: "MODEL_CALL_FAILED",
      message: "Forbidden",
      id: "err_streamed_session_failure",
    };
    vi.stubGlobal(
      "fetch",
      turnFetch(
        () => accepted("ses_stream_failed"),
        (input) =>
          ndjson(
            [
              sessionStarted(),
              userMessage("Start analysis"),
              modelStarted(),
              turnSettled("failed", { error: failure }),
              sessionEnded("failed", failure),
            ],
            input,
          ),
      ),
    );

    render(
      <Thread
        chat={chat({ id: "chat_stream_failed", sessionState: null })}
        events={[]}
        pendingUserMessage="Start analysis"
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Forbidden Error ID: err_streamed_session_failure",
    );
  });

  it("asks for a re-read when the live session ends", async () => {
    const onChatStale = vi.fn();
    const live = liveSession([sessionStarted(), userMessage("Wrap up"), modelStarted()]);
    vi.stubGlobal("fetch", turnFetch(() => accepted(), live.read));

    render(
      <Thread
        chat={chat({ id: "chat_session_ends", sessionState: null })}
        events={[]}
        onChatStale={onChatStale}
      />,
    );
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Wrap up" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    expect(onChatStale).not.toHaveBeenCalled();

    live.append([
      commit(...turnSettled("completed").facts, ...sessionEnded("completed").facts),
    ]);

    await waitFor(() => expect(onChatStale).toHaveBeenCalledTimes(1));
    live.end();
  });

  it("sends no queued message into a session that ended in the same line", async () => {
    const onChatStale = vi.fn();
    const live = liveSession([sessionStarted(), userMessage("Wrap up"), modelStarted()]);
    const fetchMock = turnFetch(() => accepted(), live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_session_ends_queue", sessionState: null })}
        events={[]}
        onChatStale={onChatStale}
      />,
    );
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Wrap up" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "One more thing" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    await screen.findByRole("list", { name: "Queued messages" });

    live.append([
      commit(...turnSettled("completed").facts, ...sessionEnded("completed").facts),
    ]);

    await waitFor(() => expect(onChatStale).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1);
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveTextContent(
      "One more thing",
    );
    live.end();
  });

  it("asks for one re-read when the catch-up read finds the session ended", async () => {
    const onChatStale = vi.fn();
    const session = stored([sessionStarted(), ...completedTurn("Hi", "Hello")]);
    // The end is inside the catch-up read: the tail names its line.
    const catchUp = () =>
      new Response(`${JSON.stringify(sessionEnded("completed"))}\n`, {
        headers: streamHeaders(session.sessionState.streamIndex),
      });
    vi.stubGlobal("fetch", turnFetch(() => accepted(), catchUp));

    render(
      <Thread
        chat={chat({ id: "chat_ended_offline", sessionState: session.sessionState })}
        events={session.events}
        onChatStale={onChatStale}
      />,
    );

    await waitFor(() => expect(onChatStale).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(onChatStale).toHaveBeenCalledTimes(1);
  });

  it("sends a plain message straight to a turn paused on a question", async () => {
    const fetchMock = turnFetch(() => accepted("ses_1", "delivery_2"), liveSession().read);
    vi.stubGlobal("fetch", fetchMock);
    const session = stored(parkedMetricQuestion());

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    await composerReady();

    // A plain message is Eve's own dismiss gesture for a question, so the
    // composer must not lock; the option stays clickable alongside it.
    await composerReady();
    expect(screen.getByRole("button", { name: "Subscribers" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Skip that, use revenue" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({
      message: "Skip that, use revenue",
      turnPolicy: "queue",
    });
    expect(screen.queryByRole("list", { name: "Queued messages" })).not.toBeInTheDocument();
  });

  it("shows an earlier session's open approval without live controls", async () => {
    const fetchMock = turnFetch(() => accepted(), liveSession().read);
    vi.stubGlobal("fetch", fetchMock);
    const earlier = eventsOfLines([
      sessionStarted(),
      userMessage("Delete record 7"),
      modelStarted(),
      toolCall({ callId: "call_1", name: "delete_record", input: { id: 7 } }),
      toolCallsDone(),
      approvalOpened("req_old", "call_1", "Delete record 7?", [{ id: "approve", label: "Allow" }]),
      turnPaused(["req_old"]),
    ]).map((payload, index) => ({
      id: `evt_${index}`,
      chatId: "chat_rich",
      eventIndex: index,
      sessionId: "ses_old",
      streamIndex: null,
      streamLineIndex: null,
      type: payload.type,
      payload,
      createdAt: new Date(FIXTURE_AT),
    }));
    const session = stored([sessionStarted(), ...completedTurn("Hi", "Hello")]);

    render(
      <Thread
        chat={chat({ sessionState: session.sessionState })}
        events={session.events}
        historyMessages={chatHistory(earlier, "ses_1").messages}
      />,
    );
    await composerReady();

    expect(screen.getByText("Delete record 7?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled();
  });

  it("keeps the composer available beside an open approval", async () => {
    vi.stubGlobal(
      "fetch",
      turnFetch(
        () => accepted(),
        liveSession().read,
      ),
    );
    const session = stored([
      sessionStarted(),
      userMessage("Delete record 7"),
      modelStarted(),
      toolCall({ callId: "call_1", name: "delete_record", input: { id: 7 } }),
      toolCallsDone(),
      approvalOpened("req_1", "call_1", "Delete record 7?", [
        { id: "approve", label: "Allow", style: "primary" },
        { id: "cancel", label: "Cancel", style: "danger" },
      ]),
      turnPaused(["req_1"]),
    ]);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    await composerReady();
    expect(screen.getByLabelText("Message")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Allow" })).toBeEnabled();
  });

  it("asks for the queue turn policy for an ordinary turn", async () => {
    const fetchMock = turnFetch(() => accepted());
    vi.stubGlobal("fetch", fetchMock);
    const session = stored([sessionStarted(), ...completedTurn("Hi", "Hello")]);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);

    await composerReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "One more thing" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);

    await waitFor(() => expect(fetchMock.mock.calls.some(isPostCall)).toBe(true));
    // The default steer policy would otherwise replace the running turn.
    expect(postBodies(fetchMock)[0]).toMatchObject({ turnPolicy: "queue" });
  });

  it("queues a message above the composer during a running turn and lets the user delete it", async () => {
    const live = liveSession([sessionStarted(), userMessage("Start a long task"), modelStarted()]);
    const fetchMock = turnFetch(() => accepted(), live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_queue_delete", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Start a long task" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Use the newer requirements" } });
    expect(screen.queryByRole("button", { name: "Stop generating" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Queue message" }));

    expect(await screen.findByRole("list", { name: "Queued messages" })).toHaveTextContent(
      "Use the newer requirements",
    );
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1);

    fireEvent.click(
      screen.getByRole("button", { name: 'Delete queued message "Use the newer requirements"' }),
    );
    expect(screen.queryByRole("list", { name: "Queued messages" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1);

    live.end();
  });

  it("answers a question a running turn asked without waiting for the turn to end", async () => {
    const live = liveSession(parkedMetricQuestion());
    let posts = 0;
    const fetchMock = turnFetch(
      () => {
        posts += 1;
        if (posts === 2) {
          // The answer lets the turn go on.
          live.append([
            commit({
              type: "interaction.settled",
              scope: { turnId: "turn_1" },
              data: {
                interactionId: "call_metric",
                outcome: "accepted",
                response: { optionId: "gmv_payors" },
              },
            }),
            turnSettled("completed"),
          ]);
        }
        return accepted();
      },
      live.read,
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_held_turn", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Report paid users" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    const payors = await screen.findByRole("button", { name: "Payors" });
    await waitFor(() => expect(payors).toBeEnabled());
    fireEvent.click(payors);

    await waitFor(() => expect(posts).toBe(2));
    expect(postBodies(fetchMock)[1]).toMatchObject({
      answers: [{ interactionId: "call_metric", optionId: "gmv_payors" }],
    });
    expect(await screen.findByText(/Responded: Payors/)).toBeInTheDocument();
  });

  it("steers a queued message into the running turn immediately", async () => {
    const live = liveSession([sessionStarted(), userMessage("Start"), modelStarted()]);
    const fetchMock = turnFetch(() => accepted(), live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_steer_now", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Start" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Start");
    await screen.findByRole("button", { name: "Stop generating" });

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Change direction now" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    fireEvent.click(
      await screen.findByRole("button", { name: 'Steer now with "Change direction now"' }),
    );

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(2));
    expect(postBodies(fetchMock)[1]).toMatchObject({
      message: "Change direction now",
      turnPolicy: "steer",
    });
    expect(
      screen.queryByRole("button", { name: 'Delete queued message "Change direction now"' }),
    ).not.toBeInTheDocument();

    live.append([
      turnSettled("cancelled"),
      ...completedTurn("Change direction now", "Changed.", {
        turnId: "turn_2",
        deliveryId: "delivery_2",
        runId: "run_2",
      }),
    ]);
    live.end();
  });

  it("keeps a sent queued row until Eve consumes the delivery it was sent as", async () => {
    const live = liveSession([sessionStarted(), userMessage("Start"), modelStarted()]);
    let posts = 0;
    const fetchMock = turnFetch(() => {
      posts += 1;
      return accepted("ses_1", `delivery_${posts}`);
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_steer_receipt", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Start" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Change direction now" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    fireEvent.click(
      await screen.findByRole("button", { name: 'Steer now with "Change direction now"' }),
    );
    await waitFor(() => expect(posts).toBe(2));

    // The running turn settling and another delivery with the same text say
    // nothing about this row's own delivery.
    live.append([
      turnSettled("completed"),
      userMessage("Change direction now", { turnId: "turn_other", deliveryId: "delivery_other" }),
    ]);
    await screen.findByText("Change direction now", { selector: "p" });
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveTextContent(
      "Change direction now",
    );

    live.append([userMessage("Change direction now", { turnId: "turn_2", deliveryId: "delivery_2" })]);
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Queued messages" })).not.toBeInTheDocument(),
    );
    live.end();
  });

  it("retries an authenticated Steer without losing its queued row", async () => {
    const respondToAuthenticationChallenge = vi.fn(async () => "caller-token");
    const seenAuthorization: Array<string | null> = [];
    const live = liveSession([sessionStarted(), userMessage("Start"), modelStarted()]);
    const fetchMock = turnFetch((_input, init) => {
      seenAuthorization.push(new Headers(init.headers).get("authorization"));
      if (seenAuthorization.length === 2) {
        // The challenged Steer never reached Eve; the first turn runs on.
        setTimeout(() => live.append([turnSettled("completed")]), 50);
        return Response.json(
          { code: "authentication_required", error: "Eveland authentication is required." },
          { status: 401, headers: { "www-authenticate": challenge } },
        );
      }
      if (seenAuthorization.length === 3) {
        setTimeout(
          () =>
            live.append(
              completedTurn("Authenticated steer", "Steered.", {
                turnId: "turn_2",
                deliveryId: "delivery_2",
                runId: "run_2",
              }),
            ),
          0,
        );
        return accepted("ses_1", "delivery_2");
      }
      return accepted();
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(
      <Thread
        chat={chat({ id: "chat_authenticated_steer", sessionState: null })}
        events={[]}
        getAccessToken={async () => "app-token"}
        getCallerToken={async () => "caller-token"}
        respondToAuthenticationChallenge={respondToAuthenticationChallenge}
      />,
    );

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Start" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Start");
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Authenticated steer" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    fireEvent.click(
      await screen.findByRole("button", { name: 'Steer now with "Authenticated steer"' }),
    );

    await waitFor(() => expect(seenAuthorization).toHaveLength(3));
    expect(seenAuthorization).toEqual(["Bearer app-token", "Bearer app-token", "Bearer caller-token"]);
    expect(respondToAuthenticationChallenge).toHaveBeenCalledOnce();
    expect(postBodies(fetchMock)[2]).toMatchObject({
      message: "Authenticated steer",
      turnPolicy: "queue",
    });
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Queued messages" })).not.toBeInTheDocument(),
    );
  });

  it("sends queued messages in FIFO order after each turn settles", async () => {
    const live = liveSession([sessionStarted(), userMessage("First"), modelStarted()]);
    let posts = 0;
    const fetchMock = turnFetch((_input, init) => {
      posts += 1;
      if (posts > 1) {
        const n = posts;
        const { message } = JSON.parse(String(init.body)) as { message: string };
        setTimeout(
          () =>
            live.append(
              completedTurn(message, `Reply ${n}.`, {
                turnId: `turn_${n}`,
                deliveryId: `delivery_${n}`,
                runId: `run_${n}`,
              }),
            ),
          0,
        );
      }
      return accepted("ses_1", `delivery_${posts}`);
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_queue_fifo", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    for (const value of ["Second", "Third"]) {
      fireEvent.change(screen.getByLabelText("Message"), { target: { value } });
      fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    }
    expect(await screen.findByRole("list", { name: "Queued messages" })).toHaveTextContent("Second");
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveTextContent("Third");

    live.append([turnSettled("completed")]);

    await waitFor(() => expect(posts).toBe(3));
    // The first message creates the session, which has nothing to queue behind.
    expect(postBodies(fetchMock)).toMatchObject([
      { message: "First" },
      { message: "Second", turnPolicy: "queue" },
      { message: "Third", turnPolicy: "queue" },
    ]);
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Queued messages" })).not.toBeInTheDocument(),
    );
    live.end();
  });

  it("starts draining the queue as part of turn settlement", async () => {
    const live = liveSession([sessionStarted(), userMessage("First"), modelStarted()]);
    const fetchMock = turnFetch(() => accepted(), live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_queue_settlement", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Second" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    await screen.findByRole("list", { name: "Queued messages" });

    // No timer runs: the drain cannot wait on the deferred idle effect.
    vi.useFakeTimers();
    try {
      await act(async () => {
        live.append([turnSettled("completed")]);
        for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
      });

      expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(2);
      expect(postBodies(fetchMock)[1]).toMatchObject({ message: "Second", turnPolicy: "queue" });
    } finally {
      vi.useRealTimers();
      live.end();
    }
  });

  it("keeps a failed queued message available for retry", async () => {
    const live = liveSession([sessionStarted(), userMessage("First"), modelStarted()]);
    let posts = 0;
    const fetchMock = turnFetch(() => {
      posts += 1;
      if (posts === 2) {
        return Response.json({ error: "Eve is temporarily unavailable" }, { status: 502 });
      }
      if (posts === 3) {
        setTimeout(
          () =>
            live.append(
              completedTurn("Retry me", "Retried.", {
                turnId: "turn_2",
                deliveryId: "delivery_2",
                runId: "run_2",
              }),
            ),
          0,
        );
        return accepted("ses_1", "delivery_2");
      }
      return accepted();
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_queue_retry", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Retry me" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);

    live.append([turnSettled("completed")]);

    const retry = await screen.findByRole("button", { name: 'Retry queued message "Retry me"' });
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveTextContent("Retry me");

    fireEvent.click(retry);
    await waitFor(() => expect(posts).toBe(3));
    expect(postBodies(fetchMock)[2]).toMatchObject({ message: "Retry me", turnPolicy: "queue" });
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Queued messages" })).not.toBeInTheDocument(),
    );
    live.end();
  });

  it("offers a retry for a queued message whose delivery Eve refused", async () => {
    const live = liveSession([sessionStarted(), userMessage("First"), modelStarted()]);
    let posts = 0;
    const fetchMock = turnFetch(() => {
      posts += 1;
      return accepted("ses_1", `delivery_${posts}`);
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_queue_refused", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Retry me" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: 'Steer now with "Retry me"' }));
    await waitFor(() => expect(posts).toBe(2));

    live.append([
      commit({
        type: "delivery.settled",
        data: { deliveryId: "delivery_2", outcome: "refused", reason: "The turn limit was reached." },
      }),
    ]);

    expect(
      await screen.findByRole("button", { name: 'Retry queued message "Retry me"' }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The turn limit was reached.");
    live.end();
  });

  it("fails a queued message Eve refused before its send returned", async () => {
    const live = liveSession([sessionStarted(), userMessage("First"), modelStarted()]);
    let posts = 0;
    const fetchMock = turnFetch(async () => {
      posts += 1;
      if (posts === 2) {
        live.append([
          commit({
            type: "delivery.settled",
            data: { deliveryId: "delivery_2", outcome: "refused", reason: "The queue is full." },
          }),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return accepted("ses_1", `delivery_${posts}`);
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_queue_early_refusal", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Too soon" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: 'Steer now with "Too soon"' }));

    expect(
      await screen.findByRole("button", { name: 'Retry queued message "Too soon"' }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The queue is full.");
    live.end();
  });

  it("keeps an accepted queued message when the running turn fails", async () => {
    const live = liveSession([sessionStarted(), userMessage("First"), modelStarted()]);
    let posts = 0;
    const fetchMock = turnFetch(() => {
      posts += 1;
      return accepted("ses_1", `delivery_${posts}`);
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ id: "chat_queue_turn_fails", sessionState: null })} events={[]} />);

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Next step" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: 'Steer now with "Next step"' }));
    await waitFor(() => expect(posts).toBe(2));

    live.append([
      turnSettled("failed", { error: { code: "MODEL_ERROR", message: "The model failed." } }),
    ]);
    await screen.findByText(/The model failed/);
    expect(
      screen.queryByRole("button", { name: 'Retry queued message "Next step"' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveTextContent("Next step");

    live.append([userMessage("Next step", { turnId: "turn_2", deliveryId: "delivery_2" })]);
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Queued messages" })).not.toBeInTheDocument(),
    );
    live.end();
  });

  it("asks before resending a queued message whose send had no receipt when the page closed", async () => {
    const live = liveSession([sessionStarted(), userMessage("First"), modelStarted()]);
    let posts = 0;
    const fetchMock = turnFetch(() => {
      posts += 1;
      return posts === 1 ? accepted() : new Promise<Response>(() => undefined);
    }, live.read);
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(
      <Thread chat={chat({ id: "chat_queue_no_receipt", sessionState: null })} events={[]} />,
    );
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Stop generating" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "In flight" } });
    fireEvent.submit(screen.getByLabelText("Message").closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: 'Steer now with "In flight"' }));
    await waitFor(() => expect(posts).toBe(2));

    await waitFor(() =>
      expect(
        JSON.parse(window.sessionStorage.getItem("dawn:queued-turns:chat_queue_no_receipt") ?? "[]"),
      ).toMatchObject([{ status: "failed", message: { text: "In flight" } }]),
    );
    unmount();
    live.end();

    const session = stored([sessionStarted(), ...completedTurn("First", "Done")]);
    render(
      <Thread
        chat={chat({ id: "chat_queue_no_receipt", sessionState: session.sessionState })}
        events={session.events}
      />,
    );
    await composerReady();
    expect(
      screen.getByRole("button", { name: 'Retry queued message "In flight"' }),
    ).toBeInTheDocument();
    expect(posts).toBe(2);
  });

  it("restores an unsent queued message from this chat's session storage", async () => {
    window.sessionStorage.setItem(
      "dawn:queued-turns:chat_queue_restore",
      JSON.stringify([
        {
          id: "queued_saved",
          message: { files: [], text: "Remember this after remount" },
          status: "queued",
        },
      ]),
    );
    const fetchMock = turnFetch(() => accepted());
    vi.stubGlobal("fetch", fetchMock);
    const session = stored([sessionStarted(), ...completedTurn("Hi", "Hello")]);

    render(
      <Thread
        chat={chat({ id: "chat_queue_restore", sessionState: session.sessionState })}
        events={session.events}
      />,
    );

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({
      message: "Remember this after remount",
      turnPolicy: "queue",
    });
  });

  it("waits for a restored message Eve already accepted instead of sending it again", async () => {
    window.sessionStorage.setItem(
      "dawn:queued-turns:chat_queue_accepted",
      JSON.stringify([
        {
          id: "queued_accepted",
          message: { files: [], text: "Already with Eve" },
          status: "sending",
          delivery: { sessionId: "ses_1", deliveryId: "delivery_2" },
        },
        {
          id: "queued_next",
          message: { files: [], text: "Send after it" },
          status: "queued",
        },
      ]),
    );
    const live = liveSession([sessionStarted(), ...completedTurn("Hi", "Hello")]);
    const fetchMock = turnFetch(() => accepted("ses_1", "delivery_3"), live.read);
    vi.stubGlobal("fetch", fetchMock);
    const session = stored([sessionStarted(), ...completedTurn("Hi", "Hello")]);

    render(
      <Thread
        chat={chat({ id: "chat_queue_accepted", sessionState: session.sessionState })}
        events={session.events}
      />,
    );
    await composerReady();
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveTextContent(
      "Already with Eve",
    );
    expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(0);

    live.append(
      completedTurn("Already with Eve", "Got it.", {
        turnId: "turn_2",
        deliveryId: "delivery_2",
        runId: "run_2",
      }),
    );

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({ message: "Send after it" });
    live.end();
  });

  it("commits first-time freeform text on blur so the batch can complete", async () => {
    const session = stored([
      sessionStarted(),
      userMessage("Check in"),
      modelStarted(),
      toolCallsDone(),
      questionOpened({
        interactionId: "q_text",
        prompt: "Anything to add?",
        display: "text",
        allowFreeform: true,
      }),
      questionOpened({
        interactionId: "q_opt",
        prompt: "Proceed?",
        options: [{ id: "go", label: "Go ahead" }],
      }),
      turnPaused(["q_text", "q_opt"]),
    ]);
    const fetchMock = turnFetch(
      () => accepted(),
      liveSession().read,
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Thread chat={chat({ sessionState: session.sessionState })} events={session.events} />);
    await composerReady();

    // Fill the text card and move straight to the next one — no Enter.
    fireEvent.change(screen.getByLabelText("Response"), { target: { value: "All good" } });
    fireEvent.blur(screen.getByLabelText("Response"));
    fireEvent.click(screen.getByRole("button", { name: "Go ahead" }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(isPostCall)).toHaveLength(1));
    expect(postBodies(fetchMock)[0]).toMatchObject({
      answers: [
        { interactionId: "q_text", text: "All good" },
        { interactionId: "q_opt", optionId: "go" },
      ],
    });
  });
});
