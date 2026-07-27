import type { AgentMessage } from "@earendil-works/pi-agent-core";

export function readReplyToMessageFlag(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.replyToMessage === true) {
    return true;
  }
  const wireMeta = record["__openclaw"];
  return Boolean(
    wireMeta &&
    typeof wireMeta === "object" &&
    !Array.isArray(wireMeta) &&
    (wireMeta as Record<string, unknown>).replyToMessage === true,
  );
}

/** Mark only the persisted copy of a provider-native user reply. */
export function applyReplyToMessageFlag<T extends AgentMessage>(
  message: T,
  replyToMessage: boolean | undefined,
): T {
  if (replyToMessage !== true || (message as { role?: unknown }).role !== "user") {
    return message;
  }
  if (readReplyToMessageFlag(message)) {
    return message;
  }
  return {
    ...(message as unknown as Record<string, unknown>),
    replyToMessage: true,
  } as unknown as T;
}
