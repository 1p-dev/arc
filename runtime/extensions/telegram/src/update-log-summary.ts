import { formatMessageLogSummary, type MessageLogValue } from "player-one/plugin-sdk/channel-inbound";

// Kinds of attachment or structured content a Telegram message can carry. Only the kind is logged.
const TELEGRAM_CONTENT_KINDS = [
  "photo",
  "video",
  "video_note",
  "animation",
  "voice",
  "audio",
  "document",
  "sticker",
  "contact",
  "location",
  "venue",
  "poll",
  "dice",
  "game",
  "invoice",
  "story",
] as const;

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : undefined;
}

function idOf(value: unknown): MessageLogValue {
  return typeof value === "number" || typeof value === "string" ? value : undefined;
}

function lengthOf(value: unknown): number | undefined {
  return typeof value === "string" ? value.length : undefined;
}

/**
 * Describes a raw Telegram update for the verbose log without any of its content: the update id and
 * type, chat, message and sender ids, text and caption lengths, and which kinds of media it carries.
 * Never the text, caption, callback data, names, file names or contact details.
 */
export function summarizeTelegramUpdateForLog(update: unknown): string {
  const record = asRecord(update);
  if (!record) {
    return "telegram update: (empty)";
  }
  const type = Object.keys(record).find((key) => key !== "update_id") ?? "unknown";
  const payload = asRecord(record[type]);
  // A callback query carries the message its button sits on; every other type is the message itself.
  const message = asRecord(payload?.message) ?? payload;
  const chat = asRecord(message?.chat);
  const sender = asRecord(payload?.from) ?? asRecord(message?.from) ?? asRecord(payload?.user);
  const kinds = message ? TELEGRAM_CONTENT_KINDS.filter((kind) => message[kind] !== undefined) : [];
  return formatMessageLogSummary("telegram update", {
    fields: {
      id: idOf(record.update_id),
      type,
      chatId: idOf(chat?.id) ?? idOf(asRecord(payload?.chat)?.id),
      chatType: typeof chat?.type === "string" ? chat.type : undefined,
      messageId: idOf(message?.message_id),
      topic: idOf(message?.message_thread_id),
      fromId: idOf(sender?.id),
      textLen: lengthOf(message?.text),
      captionLen: lengthOf(message?.caption),
      dataLen: lengthOf(payload?.data),
      queryLen: lengthOf(payload?.query),
      media: kinds.length > 0 ? kinds.join(",") : undefined,
    },
  });
}
