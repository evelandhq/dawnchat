/**
 * A chat's stored events, split into what the browser renders as finished
 * history and what its live Eve session store resumes from.
 *
 * A chat can span several Eve sessions (a replacement starts when one
 * expires). Only the live session belongs in the store: `initialEvents` must
 * be one session's ordered prefix. Every other session is rendered here, on
 * the server, into messages the thread shows above the live ones.
 *
 * Sessions read before stream version 27 were stored one event per line.
 * Eve converts those rows itself; a session the conversion rejects falls back
 * to its plain text exchanges. A live session with only such rows renders
 * here too: no Eve 1.x store can resume it, and Eve refuses it on the next
 * read or send, which hands the chat a replacement session.
 */

import {
  conversationOf,
  type EveMessage,
  type SessionStreamEvent,
} from "eve/client";
import { convertLegacyEvents } from "eve/internal/legacy-events";

import type { EveEvent } from "@/db/repository";
import { collectExchanges, stripHandoffText } from "@/eve/session-handoff";
import { coveredLines, isStreamEvent } from "@/eve/stream-lines";

export type ChatHistory = {
  /** Messages of the chat's sessions other than the live one, oldest first. */
  messages: EveMessage[];
  /** The live session's version 27 events: the prefix its store resumes from. */
  events: SessionStreamEvent[];
  /** The line the live session's store reads from next. */
  streamIndex: number;
};

/** Pending-input rows the proxy recorded for itself before version 27; not Eve events. */
const APP_OWNED_EVENT_TYPES = new Set(["client.input.responded"]);

export function chatHistory(
  rows: readonly EveEvent[],
  liveSessionId: string | null,
): ChatHistory {
  const sessions = new Map<string, EveEvent[]>();
  for (const row of rows) {
    if (row.sessionId === null || APP_OWNED_EVENT_TYPES.has(row.type)) continue;
    const session = sessions.get(row.sessionId);
    if (session) session.push(row);
    else sessions.set(row.sessionId, [row]);
  }

  const messages: EveMessage[] = [];
  let events: SessionStreamEvent[] = [];
  for (const [sessionId, sessionRows] of sessions) {
    const streamEvents = sessionRows
      .map((row) => row.payload)
      .filter(isStreamEvent)
      .sort(byPosition);
    if (sessionId === liveSessionId && streamEvents.length > 0) {
      events = streamEvents;
      continue;
    }
    const sessionMessages =
      streamEvents.length > 0
        ? conversationOf(streamEvents).messages
        : legacyMessages(sessionRows.map((row) => row.payload));
    messages.push(...sessionMessages.map((message) => scoped(sessionId, message)));
  }
  return { messages, events, streamIndex: coveredLines(events) };
}

function legacyMessages(payloads: readonly unknown[]): readonly EveMessage[] {
  try {
    return conversationOf(convertLegacyEvents(payloads.map(withoutHandoff))).messages;
  } catch {
    return collectExchanges(payloads).map((exchange, index) => ({
      id: `exchange-${index}`,
      role: exchange.role,
      parts: [{ type: "text", text: exchange.text, state: "done" }],
      metadata: { status: "complete" },
    }));
  }
}

/** Eve's converter reads `data.parts` when present and `data.message` otherwise. */
function withoutHandoff(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const event = payload as { type?: unknown; data?: { message?: unknown; parts?: unknown } };
  if (event.type !== "message.received" || !event.data) return payload;
  const { message, parts } = event.data;
  return {
    ...event,
    data: {
      ...event.data,
      ...(typeof message === "string" ? { message: stripHandoffText(message) } : {}),
      ...(Array.isArray(parts) ? { parts: parts.flatMap(withoutHandoffPart) } : {}),
    },
  };
}

function withoutHandoffPart(part: unknown): unknown[] {
  const text = part as { type?: unknown; text?: unknown };
  if (text?.type !== "text" || typeof text.text !== "string") return [part];
  const stripped = stripHandoffText(text.text);
  return stripped.length > 0 ? [{ ...text, text: stripped }] : [];
}

/** Message ids are unique within one session only. */
function scoped(sessionId: string, message: EveMessage): EveMessage {
  return { ...message, id: `${sessionId}:${message.id}` };
}

function byPosition(left: SessionStreamEvent, right: SessionStreamEvent): number {
  const a = left.meta.position;
  const b = right.meta.position;
  return a.line - b.line || a.index - b.index;
}
