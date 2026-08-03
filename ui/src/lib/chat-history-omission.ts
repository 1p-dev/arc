export const CHAT_HISTORY_OVERSIZED_PLACEHOLDER =
  "[chat.history omitted: message too large]";

export type ChatHistoryOmission = {
  readonly type: "chat-history-omission";
  readonly reason: "oversized";
  readonly originalRole: "user" | "assistant" | "system";
  readonly bytes?: number;
};

export function isChatHistoryOversizedPlaceholder(text: string): boolean {
  return text.trim() === CHAT_HISTORY_OVERSIZED_PLACEHOLDER;
}

export function isChatHistoryOmission(value: unknown): value is ChatHistoryOmission {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.type !== "chat-history-omission" ||
    candidate.reason !== "oversized" ||
    (candidate.originalRole !== "user" &&
      candidate.originalRole !== "assistant" &&
      candidate.originalRole !== "system")
  ) {
    return false;
  }
  return (
    candidate.bytes === undefined ||
    (typeof candidate.bytes === "number" &&
      Number.isFinite(candidate.bytes) &&
      candidate.bytes >= 0)
  );
}
