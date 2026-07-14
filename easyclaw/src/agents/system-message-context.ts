import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { normalizeSystemEntryMeta, SYSTEM_EVENT_TEXT_PREFIX } from "../sessions/system-entry.js";

export const SYSTEM_MESSAGE_MODEL_PREFIX = "[System message]";
export const SYSTEM_MESSAGE_MODEL_EXPLANATION =
  "System messages provide platform context. The operator interface may omit them for convenience. Use their contents normally when relevant.";

const SYSTEM_MESSAGE_TEXT_BLOCK = Symbol("openclaw-system-message-text-block");

type TextBlock = {
  type: "text";
  text: string;
  [SYSTEM_MESSAGE_TEXT_BLOCK]?: true;
};

function isTextBlock(value: unknown): value is TextBlock {
  if (!value || typeof value !== "object") {
    return false;
  }
  const block = value as { type?: unknown; text?: unknown };
  return block.type === "text" && typeof block.text === "string";
}

function stripSystemMessagePrefix(text: string): string {
  let body = text.trim();
  if (body.startsWith(SYSTEM_MESSAGE_MODEL_PREFIX)) {
    body = body.slice(SYSTEM_MESSAGE_MODEL_PREFIX.length).trimStart();
    if (body.startsWith(SYSTEM_MESSAGE_MODEL_EXPLANATION)) {
      body = body.slice(SYSTEM_MESSAGE_MODEL_EXPLANATION.length).trimStart();
    }
  }
  if (body.toLowerCase().startsWith(SYSTEM_EVENT_TEXT_PREFIX.toLowerCase())) {
    body = body.slice(SYSTEM_EVENT_TEXT_PREFIX.length).trimStart();
  }
  return body.trim();
}

function formatSystemMessageForModel(text: string, explain: boolean): string {
  const body = stripSystemMessagePrefix(text);
  const header = explain
    ? `${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}`
    : SYSTEM_MESSAGE_MODEL_PREFIX;
  return body ? `${header}\n\n${body}` : header;
}

function markSystemMessageContent(content: unknown): unknown[] {
  const blocks = Array.isArray(content)
    ? [...content]
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : [];
  const textIndex = blocks.findIndex(isTextBlock);
  if (textIndex === -1) {
    return [
      {
        type: "text",
        text: SYSTEM_MESSAGE_MODEL_PREFIX,
        [SYSTEM_MESSAGE_TEXT_BLOCK]: true,
      } satisfies TextBlock,
      ...blocks,
    ];
  }

  const block = blocks[textIndex] as TextBlock;
  blocks[textIndex] = {
    ...block,
    text: formatSystemMessageForModel(block.text, false),
    [SYSTEM_MESSAGE_TEXT_BLOCK]: true,
  } satisfies TextBlock;
  return blocks;
}

function convertSystemMessage(message: AgentMessage): AgentMessage {
  const raw = message as unknown as Record<string, unknown>;
  const next = { ...raw };
  delete next.openclawSystem;
  delete next.openclawAbort;

  if (raw.role === "assistant") {
    delete next.api;
    delete next.provider;
    delete next.model;
    delete next.usage;
    delete next.stopReason;
    delete next.errorMessage;
  }

  const provenance =
    raw.provenance && typeof raw.provenance === "object" && !Array.isArray(raw.provenance)
      ? (raw.provenance as Record<string, unknown>)
      : {};
  next.role = "user";
  next.content = markSystemMessageContent(raw.content);
  next.provenance = { ...provenance, kind: "internal_system" };
  return next as unknown as AgentMessage;
}

function applySystemMessageExplanations(
  messages: AgentMessage[],
  removeMarkers: boolean,
): AgentMessage[] {
  let explainNext = true;
  let touched = false;
  const out: AgentMessage[] = [];

  for (const message of messages) {
    if ((message as { role?: unknown }).role === "compactionSummary") {
      explainNext = true;
      out.push(message);
      continue;
    }

    const raw = message as unknown as Record<string, unknown>;
    if (!Array.isArray(raw.content)) {
      out.push(message);
      continue;
    }

    let contentTouched = false;
    const content = raw.content.map((value) => {
      if (!isTextBlock(value) || value[SYSTEM_MESSAGE_TEXT_BLOCK] !== true) {
        return value;
      }
      const next = { ...value };
      const text = formatSystemMessageForModel(value.text, explainNext);
      explainNext = false;
      if (removeMarkers) {
        delete next[SYSTEM_MESSAGE_TEXT_BLOCK];
      }
      if (text !== value.text || removeMarkers) {
        contentTouched = true;
      }
      next.text = text;
      return next;
    });

    if (!contentTouched) {
      out.push(message);
      continue;
    }
    touched = true;
    out.push({ ...raw, content } as unknown as AgentMessage);
  }

  return touched ? out : messages;
}

/**
 * Convert every typed transcript system entry into model-facing user context.
 * The marker stays on text blocks while history validation and limiting run so
 * the first surviving entry can receive the explanation at the provider seam.
 */
export function prepareSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  let touched = false;
  const converted = messages.map((message) => {
    const raw = message as unknown as Record<string, unknown>;
    if (!normalizeSystemEntryMeta(raw.openclawSystem)) {
      return message;
    }
    touched = true;
    return convertSystemMessage(message);
  });
  return applySystemMessageExplanations(touched ? converted : messages, false);
}

/**
 * Finalize the exact provider payload. This recalculates the one-time note
 * after history limiting and removes private block markers before transport.
 */
export function finalizeSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  return applySystemMessageExplanations(prepareSystemMessagesForModel(messages), true);
}
