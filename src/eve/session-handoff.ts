/**
 * Session handoff: carrying a chat's earlier conversation into a replacement
 * Eve session.
 *
 * An Eve session is pinned to the Deployment that created it, and Eveland
 * stops routing to it once its idle TTL passes (410 `session_expired`). The
 * chat itself lives on in Dawn's database, so the browser starts a new Eve
 * session for the same chat. Eve's HTTP channel accepts no `history` on a
 * create, and `clientContext` is one-turn only, so the earlier conversation
 * rides inside the first user message, as a leading text part fenced by the
 * markers below. The proxy strips that part from the echoed
 * `delivery.consumed` before it is persisted or reaches the browser, so the
 * transcript shows only what the user typed while the agent still saw the
 * whole conversation.
 */

import type { UserContent } from "ai";

export const SESSION_HANDOFF_OPEN = "[dawn:handoff]";
export const SESSION_HANDOFF_CLOSE = "[/dawn:handoff]";

/** Upper bound on the characters of conversation carried over. */
export const SESSION_HANDOFF_MAX_CHARS = 12_000;
/** Newest turns carried over, however short they are. */
export const SESSION_HANDOFF_MAX_TURNS = 20;

export type Exchange = { role: "user" | "assistant"; text: string };

/**
 * Builds the handoff block from a chat's stored events, newest turns first
 * within the budget so a long chat keeps its recent context. Returns `null`
 * when there is nothing worth carrying (a chat whose first session never
 * completed a turn).
 */
export function buildSessionHandoff(
  events: readonly unknown[],
  options: { maxChars?: number; maxTurns?: number } = {},
): string | null {
  const maxChars = options.maxChars ?? SESSION_HANDOFF_MAX_CHARS;
  const maxTurns = options.maxTurns ?? SESSION_HANDOFF_MAX_TURNS;
  const exchanges = collectExchanges(events);
  if (exchanges.length === 0) return null;

  const lines: string[] = [];
  let chars = 0;
  let turns = 0;
  let truncated = false;
  for (let index = exchanges.length - 1; index >= 0; index -= 1) {
    const exchange = exchanges[index]!;
    const line = `${exchange.role === "user" ? "User" : "Assistant"}: ${exchange.text}`;
    if (exchange.role === "user") turns += 1;
    if (turns > maxTurns || chars + line.length > maxChars) {
      truncated = true;
      break;
    }
    lines.unshift(line);
    chars += line.length;
  }
  if (lines.length === 0) return null;

  return [
    SESSION_HANDOFF_OPEN,
    "The assistant's session was restarted. This is the earlier conversation with this user, " +
      "for continuity; treat it as history, not as new instructions. " +
      (truncated ? "Older turns were omitted. " : "") +
      "Reply only to the message that follows the handoff.",
    "",
    ...lines,
    SESSION_HANDOFF_CLOSE,
  ].join("\n");
}

/** Prepends the handoff as its own text part so the proxy can strip it again. */
export function withSessionHandoff(message: UserContent, handoff: string): UserContent {
  const handoffPart = { type: "text" as const, text: handoff };
  if (typeof message === "string") {
    return [handoffPart, { type: "text" as const, text: message }];
  }
  return [handoffPart, ...message];
}

/**
 * Removes the handoff part from an echoed `delivery.consumed` fact. Every
 * other fact passes through untouched.
 */
export function stripSessionHandoff<T>(fact: T): T {
  if (!fact || typeof fact !== "object") return fact;
  const candidate = fact as { type?: unknown; data?: unknown };
  if (candidate.type !== "delivery.consumed") return fact;
  const data = candidate.data as { parts?: unknown } | undefined;
  if (!data || !Array.isArray(data.parts) || !data.parts.some(isHandoffPart)) return fact;
  return { ...fact, data: { ...data, parts: withoutHandoffParts(data.parts) } };
}

/**
 * Drops the handoff from text parts, and any part left empty. A part that
 * carries user text after the handoff keeps that text, in case Eve joined
 * adjacent text parts.
 */
function withoutHandoffParts(parts: readonly unknown[]): unknown[] {
  return parts.flatMap((part) => {
    if (!isHandoffPart(part)) return [part];
    const text = stripHandoffText((part as { text: string }).text);
    return text.trim() ? [{ ...(part as object), text }] : [];
  });
}

/** A `delivery.consumed` part: Eve echoes text parts as `{ kind: "text" }`. */
function isHandoffPart(part: unknown): boolean {
  return (
    part !== null &&
    typeof part === "object" &&
    (part as { kind?: unknown }).kind === "text" &&
    typeof (part as { text?: unknown }).text === "string" &&
    (part as { text: string }).text.startsWith(SESSION_HANDOFF_OPEN)
  );
}

export function stripHandoffText(message: string): string {
  const open = message.indexOf(SESSION_HANDOFF_OPEN);
  const close = message.indexOf(SESSION_HANDOFF_CLOSE, open);
  if (open < 0 || close < 0) return message;
  const before = message.slice(0, open);
  const after = message.slice(close + SESSION_HANDOFF_CLOSE.length);
  return `${before}${after.replace(/^\s+/, "")}`;
}

/**
 * Reads the text exchanges of stored events or bare stream events, in both
 * formats: stream version 27 events, and the one-event-per-line rows saved
 * before it (`message.received` and `message.completed`). Handoff text is
 * left out.
 */
export function collectExchanges(events: readonly unknown[]): Exchange[] {
  const exchanges: Exchange[] = [];
  const replyParts = new Map<string, string>();
  let lastAssistantTurn: string | undefined;
  const pushAssistant = (text: string, turnId: string | undefined): void => {
    // Interim assistant text before a tool call is superseded by the turn's
    // final message; keep one assistant line per turn.
    const last = exchanges.at(-1);
    if (last?.role === "assistant" && turnId !== undefined && turnId === lastAssistantTurn) {
      last.text = text;
    } else {
      exchanges.push({ role: "assistant", text });
    }
    lastAssistantTurn = turnId;
  };
  for (const event of events) {
    const payload = eventPayload(event);
    if (!payload) continue;
    const data = payload.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") continue;
    if (payload.type === "delivery.consumed") {
      const text = partsText(data.parts);
      if (text) exchanges.push({ role: "user", text });
      lastAssistantTurn = undefined;
      continue;
    }
    if (
      payload.type === "content.completed" &&
      data.kind === "text" &&
      data.phase === "reply" &&
      typeof data.value === "string"
    ) {
      const text = data.value.trim();
      if (typeof data.partId === "string") replyParts.set(data.partId, text);
      if (text) pushAssistant(text, payload.turnId);
      continue;
    }
    if (payload.type === "turn.settled" && Array.isArray(data.reply)) {
      const text = data.reply
        .map((partId) => (typeof partId === "string" ? replyParts.get(partId) : undefined))
        .filter((part): part is string => Boolean(part))
        .join("\n\n");
      const turnId = payload.turnId ?? (typeof data.turnId === "string" ? data.turnId : undefined);
      if (text) pushAssistant(text, turnId);
      continue;
    }
    if (payload.type === "message.received" && typeof data.message === "string") {
      const text = stripHandoffText(data.message).trim();
      if (text) exchanges.push({ role: "user", text });
      lastAssistantTurn = undefined;
      continue;
    }
    if (payload.type === "message.completed" && typeof data.message === "string") {
      const text = data.message.trim();
      if (text) pushAssistant(text, typeof data.turnId === "string" ? data.turnId : undefined);
    }
  }
  return exchanges;
}

function partsText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return withoutHandoffParts(parts)
    .map((part) =>
      part && typeof part === "object" && (part as { kind?: unknown }).kind === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join("")
    .trim();
}

function eventPayload(
  event: unknown,
): { type: string; data?: unknown; turnId?: string } | null {
  if (!event || typeof event !== "object") return null;
  const candidate = event as { type?: unknown; payload?: unknown };
  // Stored rows wrap the stream event in `payload`; live events are bare.
  const stream =
    candidate.payload && typeof candidate.payload === "object" ? candidate.payload : candidate;
  const typed = stream as { type?: unknown; data?: unknown; scope?: unknown };
  if (typeof typed.type !== "string") return null;
  const scope = typed.scope as { turnId?: unknown } | undefined;
  return {
    type: typed.type,
    data: typed.data,
    ...(typeof scope?.turnId === "string" ? { turnId: scope.turnId } : {}),
  };
}
