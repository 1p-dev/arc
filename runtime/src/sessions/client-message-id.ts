import type { AgentMessage } from "@earendil-works/pi-agent-core";

export function normalizeClientMessageId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function readClientMessageId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const direct = normalizeClientMessageId(record.clientMessageId);
  if (direct) {
    return direct;
  }
  const wireMeta = record["__playerOne"];
  if (!wireMeta || typeof wireMeta !== "object" || Array.isArray(wireMeta)) {
    return undefined;
  }
  return normalizeClientMessageId((wireMeta as Record<string, unknown>).clientMessageId);
}

/** Add delivery-correlation metadata to the persisted copy of a user message. */
export function applyClientMessageIdToUserMessage<T extends AgentMessage>(
  message: T,
  clientMessageId: string | undefined,
): T {
  const normalized = normalizeClientMessageId(clientMessageId);
  if (!normalized || (message as { role?: unknown }).role !== "user") {
    return message;
  }
  if (readClientMessageId(message)) {
    return message;
  }
  return {
    ...(message as unknown as Record<string, unknown>),
    clientMessageId: normalized,
  } as unknown as T;
}
