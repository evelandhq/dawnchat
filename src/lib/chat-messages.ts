import type { UserContent } from "ai";
import type { MessageContent, MessageFilePart, MessagePart } from "eve/client";

export const CHAT_ATTACHMENT_MAX_FILES = 8;
export const CHAT_ATTACHMENT_MAX_FILE_SIZE = 20 * 1024 * 1024;
export const CHAT_ATTACHMENT_MAX_DATA_URL_LENGTH =
  Math.ceil((CHAT_ATTACHMENT_MAX_FILE_SIZE * 4) / 3) + 1024;

const PENDING_USER_CONTENT_PREFIX = "eve-chats:user-content:v1:";
const PENDING_USER_TEXT_PREFIX = "eve-chats:text:v1:";

type PromptMessage = {
  text: string;
  files: Array<{
    filename?: string;
    mediaType?: string;
    url: string;
  }>;
};

export function promptMessageToUserContent(message: PromptMessage): UserContent {
  const text = message.text.trim();
  if (message.files.length === 0) {
    return text;
  }

  return [
    ...(text ? [{ type: "text" as const, text }] : []),
    ...message.files.map((file) => ({
      type: "file" as const,
      data: file.url,
      filename: file.filename?.trim() || "Attachment",
      mediaType: file.mediaType?.trim() || "application/octet-stream",
    })),
  ];
}

export function serializePendingUserContent(message: UserContent): string {
  if (typeof message !== "string") {
    return `${PENDING_USER_CONTENT_PREFIX}${JSON.stringify(message)}`;
  }

  return message.startsWith(PENDING_USER_CONTENT_PREFIX) ||
    message.startsWith(PENDING_USER_TEXT_PREFIX)
    ? `${PENDING_USER_TEXT_PREFIX}${JSON.stringify(message)}`
    : message;
}

export function deserializePendingUserContent(value: string | null): UserContent | null {
  if (!value) {
    return value;
  }

  try {
    if (value.startsWith(PENDING_USER_TEXT_PREFIX)) {
      const message = JSON.parse(value.slice(PENDING_USER_TEXT_PREFIX.length)) as unknown;
      return typeof message === "string" ? message : value;
    }
    if (value.startsWith(PENDING_USER_CONTENT_PREFIX)) {
      const content = JSON.parse(value.slice(PENDING_USER_CONTENT_PREFIX.length)) as unknown;
      return Array.isArray(content) ? (content as UserContent) : value;
    }
  } catch {
    return value;
  }
  return value;
}

export function userContentText(message: UserContent | MessageContent): string {
  if (typeof message === "string") {
    return message;
  }
  return (message as readonly { type: string; text?: string }[])
    .flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : []))
    .join("");
}

/**
 * The message Eve's client sends for stored or composed user content. Files
 * Dawn composes carry their bytes inline; a part whose data is a provider
 * reference has nothing Eve could read, so it is left out.
 */
export function toMessageContent(message: UserContent): MessageContent {
  if (typeof message === "string") {
    return message;
  }
  return message.flatMap((part): MessagePart[] => {
    if (part.type === "text") {
      return [{ type: "text", text: part.text }];
    }
    const data = part.type === "image" ? part.image : part.data;
    if (!isMessageFileData(data)) {
      return [];
    }
    return [
      {
        type: "file",
        data,
        filename: part.type === "file" ? part.filename : undefined,
        mediaType: part.mediaType ?? "image/*",
      },
    ];
  });
}

function isMessageFileData(data: unknown): data is MessageFilePart["data"] {
  return (
    typeof data === "string" ||
    data instanceof URL ||
    data instanceof Uint8Array ||
    data instanceof ArrayBuffer
  );
}
