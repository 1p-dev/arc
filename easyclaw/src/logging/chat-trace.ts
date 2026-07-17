import { readClientMessageId } from "../sessions/client-message-id.js";
import { createSubsystemLogger } from "./subsystem.js";

const log = createSubsystemLogger("chat-trace");
const CLIENT_ID_MARKER = /<!--\s*clientId:([A-Za-z0-9_-]+)\s*-->/i;

export type ChatTraceFields = Record<string, string | number | boolean | null | undefined>;

export function isChatTraceEnabled(): boolean {
  return process.env.OPENCLAW_CHAT_TRACE === "1";
}

export function readChatTraceClientId(value: unknown): string | undefined {
  const structured = readClientMessageId(value);
  if (structured) {
    return structured;
  }
  if (typeof value === "string") {
    return value.match(CLIENT_ID_MARKER)?.[1];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const message = value as { content?: unknown };
  if (typeof message.content === "string") {
    return readChatTraceClientId(message.content);
  }
  if (!Array.isArray(message.content)) {
    return undefined;
  }
  for (const block of message.content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      continue;
    }
    const text = (block as { text?: unknown }).text;
    const clientId = readChatTraceClientId(text);
    if (clientId) {
      return clientId;
    }
  }
  return undefined;
}

export function buildChatTraceRecord(
  stage: string,
  fields: ChatTraceFields = {},
  atMs = Date.now(),
) {
  return {
    at: new Date(atMs).toISOString(),
    atMs,
    stage,
    ...fields,
  };
}

/**
 * Emit a single searchable JSON line for chat delivery timing. Message bodies
 * are deliberately excluded. Enable with OPENCLAW_CHAT_TRACE=1.
 */
export function traceChat(stage: string, fields: ChatTraceFields = {}): void {
  if (!isChatTraceEnabled()) {
    return;
  }
  log.info(JSON.stringify(buildChatTraceRecord(stage, fields)));
}
