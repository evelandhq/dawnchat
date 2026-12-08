import { describe, expect, it } from "vitest";

import type { EveEvent } from "@/db/repository";
import { chatHistory } from "@/eve/chat-history";
import {
  completedTurn,
  eventsOfLines,
  FIXTURE_AT,
  sessionStarted,
  userMessage,
} from "@/eve/fake-eve-stream.test-helper";
import { SESSION_HANDOFF_CLOSE, SESSION_HANDOFF_OPEN } from "@/eve/session-handoff";

let nextEventIndex = 0;

function row(sessionId: string | null, payload: { readonly type: string }): EveEvent {
  nextEventIndex += 1;
  return {
    id: `evt_${nextEventIndex}`,
    chatId: "chat_1",
    eventIndex: nextEventIndex,
    sessionId,
    streamIndex: null,
    streamLineIndex: null,
    type: payload.type,
    payload,
    createdAt: new Date(FIXTURE_AT),
  };
}

function legacySession(sessionId: string, message: string, reply: string): EveEvent[] {
  return [
    { type: "session.started", data: { sessionId } },
    { type: "message.received", data: { message, sequence: 1, turnId: "turn_1" } },
    { type: "turn.started", data: { sequence: 2, turnId: "turn_1" } },
    {
      type: "message.completed",
      data: { message: reply, finishReason: "stop", sequence: 3, stepIndex: 0, turnId: "turn_1" },
    },
    { type: "turn.completed", data: { sequence: 4, turnId: "turn_1" } },
  ].map((event, index) => {
    const payload = { ...event, meta: { at: FIXTURE_AT, id: `${sessionId}_${index}` } };
    return row(sessionId, payload);
  });
}

function texts(messages: ReturnType<typeof chatHistory>["messages"]) {
  return messages.map((message) => ({
    role: message.role,
    text: message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
  }));
}

describe("chatHistory", () => {
  it("hands the live session's events to the store and renders every other session", () => {
    const earlier = eventsOfLines([sessionStarted(), ...completedTurn("First", "One")]);
    const live = eventsOfLines([sessionStarted(), userMessage("Second")]);

    const history = chatHistory(
      [...earlier.map((event) => row("ses_1", event)), ...live.map((event) => row("ses_2", event))],
      "ses_2",
    );

    expect(history.events).toEqual(live);
    expect(history.streamIndex).toBe(2);
    expect(texts(history.messages)).toEqual([
      { role: "user", text: "First" },
      { role: "assistant", text: "One" },
    ]);
    expect(history.messages.every((message) => message.id.startsWith("ses_1:"))).toBe(true);
  });

  it("converts a session stored before stream version 27, without its handoff", () => {
    const handoff = `${SESSION_HANDOFF_OPEN}\nUser: before\n${SESSION_HANDOFF_CLOSE}`;

    const history = chatHistory(legacySession("ses_old", `${handoff}\n\nHi`, "Hello"), null);

    expect(texts(history.messages)).toEqual([
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello" },
    ]);
    expect(history.events).toEqual([]);
    expect(history.streamIndex).toBe(0);
  });

  it("falls back to the text exchanges of a session Eve cannot convert", () => {
    // Without its `session.started` row the stored prefix is not a stream Eve reads.
    const rows = legacySession("ses_old", "Hi", "Hello").slice(1);

    expect(texts(chatHistory(rows, null).messages)).toEqual([
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello" },
    ]);
  });

  it("renders a live session with only pre-27 rows as history", () => {
    // Eve 1.x refuses that session on the next read; until then its
    // transcript must stay on screen.
    const history = chatHistory(legacySession("ses_live", "Hi", "Hello"), "ses_live");

    expect(texts(history.messages)).toEqual([
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello" },
    ]);
    expect(history.events).toEqual([]);
    expect(history.streamIndex).toBe(0);
  });

  it("strips the handoff from a legacy message's structured parts", () => {
    const rows = legacySession("ses_old", "Hi", "Hello");
    const received = rows[1]!.payload as { data: Record<string, unknown> };
    const handoff = "[dawn:handoff]\nEarlier: user said Hi\n[/dawn:handoff]\n";
    received.data.message = `${handoff}What now?`;
    received.data.parts = [{ type: "text", text: `${handoff}What now?` }];

    expect(texts(chatHistory(rows, null).messages)[0]).toEqual({ role: "user", text: "What now?" });
  });
});
