/**
 * Eve session stream version 27, read one stored line at a time.
 *
 * Eve's NDJSON stream sends three kinds of record. A commit line (`{at, facts}`)
 * holds every event one state change produced; a progress line (`{progress}`)
 * carries streamed output no state depends on; a transport record (`{$eve}`)
 * is a heartbeat or a cursor hint and is not a stored line. Readers count
 * stored lines — commits, progress, and lines they cannot parse — to know
 * their position, and Eve's own client counts them the same way.
 */

import type { SessionStreamEvent } from "eve/client";
import { FACT_CATALOG } from "eve/events";

export const EVE_STREAM_VERSION = "27";

type Fact = { type: string } & Record<string, unknown>;

export type StreamRecord =
  | { kind: "commit"; at: string; facts: unknown[] }
  | { kind: "progress"; progress: unknown }
  | { kind: "transport"; next?: number }
  | { kind: "invalid" };

export function parseStreamRecord(text: string): StreamRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { kind: "invalid" };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.$eve === "string") {
    return record.$eve === "position" && Number.isSafeInteger(record.next)
      ? { kind: "transport", next: record.next as number }
      : { kind: "transport" };
  }
  if (Array.isArray(record.facts) && typeof record.at === "string") {
    return { kind: "commit", at: record.at, facts: record.facts };
  }
  if (record.progress !== null && typeof record.progress === "object") {
    return { kind: "progress", progress: record.progress };
  }
  return { kind: "invalid" };
}

/** Whether a record occupies a stored line and so advances a reader's position. */
export function isStoredLine(record: StreamRecord): boolean {
  return record.kind !== "transport";
}

/**
 * The events a reader makes of one commit line, as Eve's client reads them:
 * each known fact with its position and the line's time, the last one marked
 * as ending the line. Facts of a type this release does not know keep their
 * slot in the line's numbering but produce no event.
 */
export function eventsOfCommit(
  record: Extract<StreamRecord, { kind: "commit" }>,
  line: number,
): SessionStreamEvent[] {
  const events: SessionStreamEvent[] = [];
  record.facts.forEach((fact, index) => {
    if (!isKnownFact(fact)) return;
    events.push({
      ...fact,
      meta: { at: record.at, endOfLine: false, position: { line, index } },
    } as unknown as SessionStreamEvent);
  });
  const last = events.at(-1);
  if (last) {
    events[events.length - 1] = {
      ...last,
      meta: { ...last.meta, endOfLine: true },
    } as SessionStreamEvent;
  }
  return events;
}

function isKnownFact(value: unknown): value is Fact {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { type?: unknown }).type === "string" &&
    Object.hasOwn(FACT_CATALOG, (value as { type: string }).type)
  );
}

/** The events of a chat's stored rows that came from a version 27 stream. */
export function isStreamEvent(payload: unknown): payload is SessionStreamEvent {
  if (!payload || typeof payload !== "object") return false;
  const meta = (payload as { meta?: unknown }).meta;
  return (
    meta !== null &&
    typeof meta === "object" &&
    typeof (meta as { position?: unknown }).position === "object"
  );
}

/**
 * The cursor a store resumes from after these events: the line after the last
 * one they complete. A line whose events are not all present is read again.
 */
export function coveredLines(events: readonly SessionStreamEvent[]): number {
  let covered = 0;
  for (const event of events) {
    const { line } = event.meta.position;
    covered = Math.max(covered, event.meta.endOfLine === false ? line : line + 1);
  }
  return covered;
}
