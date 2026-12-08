/**
 * Stream version 27 lines for tests, shaped as Eve 1.9 writes them: one commit
 * line per state change, each holding that change's facts.
 */

import type { SessionStreamEvent } from "eve/client";

import { eventsOfCommit, isStoredLine, parseStreamRecord } from "@/eve/stream-lines";

export const FIXTURE_AT = "2026-07-14T00:00:00.000Z";

export type CommitLine = { at: string; facts: unknown[] };
export type StreamLine =
  | CommitLine
  | { progress: unknown }
  | { $eve: string; next?: number };

export function commit(...facts: unknown[]): CommitLine {
  return { at: FIXTURE_AT, facts };
}

export function sessionStarted(): CommitLine {
  return commit({ type: "session.started", data: {} });
}

export function sessionEnded(
  outcome: "completed" | "failed" = "completed",
  error?: { code: string; message: string; id?: string },
): CommitLine {
  return commit({ type: "session.ended", data: { outcome, ...(error ? { error } : {}) } });
}

type TurnIds = { turnId?: string; deliveryId?: string; runId?: string };

/** A delivery Eve admitted and a turn consumed, carrying these message parts. */
export function userMessage(
  parts: string | readonly unknown[],
  { turnId = "turn_1", deliveryId = "delivery_1" }: TurnIds = {},
): CommitLine {
  const consumed =
    typeof parts === "string" ? [{ kind: "text", text: parts }] : [...parts];
  return commit(
    { type: "delivery.admitted", data: { deliveryId } },
    {
      type: "turn.started",
      scope: { turnId },
      data: { cause: { deliveryId }, follows: null, turnId },
    },
    {
      type: "delivery.consumed",
      scope: { turnId },
      data: { deliveryId, parts: consumed, turnId },
    },
  );
}

export function modelStarted({ turnId = "turn_1", runId = "run_1" }: TurnIds = {}): CommitLine {
  const scope = { runId, turnId };
  return commit(
    { type: "model.requested", scope, data: { owner: { turnId }, runId } },
    { type: "model.started", scope, data: { attempt: 0, modelId: "fake", runId } },
  );
}

export function textDelta(
  delta: string,
  { turnId = "turn_1", runId = "run_1", partId = `${runId}.0` }: TurnIds & { partId?: string } = {},
): StreamLine {
  return {
    progress: {
      type: "content.delta",
      scope: { runId, turnId },
      data: { partId, kind: "text", delta },
    },
  };
}

export function replyText(
  value: string,
  { turnId = "turn_1", runId = "run_1", partId = `${runId}.0` }: TurnIds & { partId?: string } = {},
): CommitLine {
  return commit({
    type: "content.completed",
    scope: { runId, turnId },
    data: { kind: "text", partId, phase: "reply", runId, value },
  });
}

export function turnSettled(
  outcome: "completed" | "failed" | "cancelled" = "completed",
  {
    turnId = "turn_1",
    deliveryId = "delivery_1",
    runId = "run_1",
    reply,
    error,
  }: TurnIds & {
    /** The content part ids that make up the turn's reply. */
    reply?: readonly string[];
    error?: { code: string; message: string; id?: string };
  } = {},
): CommitLine {
  return commit(
    {
      type: "model.settled",
      scope: { runId, turnId },
      data: { outcome: outcome === "completed" ? "completed" : "interrupted", runId },
    },
    {
      type: "turn.settled",
      scope: { turnId },
      data: { outcome, turnId, ...(reply ? { reply } : {}), ...(error ? { error } : {}) },
    },
    {
      type: "delivery.settled",
      data: { deliveryId, outcome: outcome === "failed" ? "failed" : "handled", turnId },
    },
  );
}

/** A complete turn: the person's message, the model's reply, and the turn settling. */
export function completedTurn(
  message: string,
  reply: string,
  ids: TurnIds = {},
): CommitLine[] {
  const partId = `${ids.runId ?? "run_1"}.0`;
  return [
    userMessage(message, ids),
    modelStarted(ids),
    replyText(reply, ids),
    turnSettled("completed", { ...ids, reply: [partId] }),
  ];
}

export function toolCall(
  {
    callId,
    name,
    input = {},
    kind = "tool",
  }: { callId: string; name: string; input?: unknown; kind?: string },
  { turnId = "turn_1", runId = "run_1" }: TurnIds = {},
): CommitLine {
  return commit({
    type: "call.requested",
    scope: { runId, turnId },
    data: { callId, capability: { kind, name }, input, owner: { runId } },
  });
}

export function questionOpened(
  {
    interactionId,
    prompt,
    options,
    kind = "question",
    display = "select",
    allowFreeform,
  }: {
    interactionId: string;
    prompt: string;
    options?: readonly { id: string; label: string }[];
    kind?: string;
    display?: string;
    allowFreeform?: boolean;
  },
  { turnId = "turn_1" }: TurnIds = {},
): CommitLine {
  return commit({
    type: "interaction.opened",
    scope: { turnId },
    data: {
      interactionId,
      request: {
        kind,
        prompt,
        display,
        ...(options ? { options } : {}),
        ...(allowFreeform !== undefined ? { allowFreeform } : {}),
      },
      subject: { turnId },
    },
  });
}

/** The default session a fake Agent streams: one turn answering "Hello". */
export function defaultSessionLines(): StreamLine[] {
  return [sessionStarted(), ...completedTurn("Hi", "Hello")];
}

/**
 * Each line's stream position as Eve numbers it: every non-transport line
 * takes one, and a transport record's `next` jumps the count forward.
 */
export function linePositions(lines: readonly StreamLine[]): { of: number[]; end: number } {
  const of: number[] = [];
  let position = 0;
  for (const line of lines) {
    if ("$eve" in line) {
      if (typeof line.next === "number") position = Math.max(position, line.next);
      of.push(position);
      continue;
    }
    of.push(position);
    position += 1;
  }
  return { of, end: position };
}

/** The events Eve's client reads from these lines, positioned as it numbers them. */
export function eventsOfLines(lines: readonly StreamLine[]): SessionStreamEvent[] {
  const events: SessionStreamEvent[] = [];
  let position = 0;
  for (const line of lines) {
    const record = parseStreamRecord(JSON.stringify(line));
    if (record.kind === "transport" && record.next !== undefined) {
      position = Math.max(position, record.next);
    }
    if (record.kind === "commit") events.push(...eventsOfCommit(record, position));
    if (isStoredLine(record)) position += 1;
  }
  return events;
}
