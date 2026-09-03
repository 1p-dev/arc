import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { stripMessageDisplayMetadata } from "../sessions/message-display.js";
import {
  formatCallerLabel,
  normalizeSystemEntryMeta,
  readCallerEntryData,
  SYSTEM_EVENT_TEXT_PREFIX,
  type SystemEntryMeta,
} from "../sessions/system-entry.js";

export const SYSTEM_MESSAGE_MODEL_PREFIX = "[System message]";
export const SYSTEM_MESSAGE_MODEL_EXPLANATION =
  "System messages provide platform context. The operator interface may omit them for convenience. Use their contents normally when relevant.";

/**
 * Wire-only stamp set on messages this adapter converted from typed system
 * entries. Provider seams that support an operator-authority role for
 * mid-conversation messages (Anthropic system-role messages) key on it, so
 * promotion tracks the typed-entry conversion exactly — identically for live
 * in-memory entries and transcript replays — instead of `provenance`, which
 * run inputs only receive at persistence time. Serializers rebuild payload
 * messages, so the field never reaches a provider or the transcript.
 */
export const SYSTEM_ENTRY_WIRE_STAMP = "openclawSystemEntry";
/** Wire-only marker preserving the team-message/guidance boundary during validation. */
export const TEAM_CHAT_GUIDANCE_WIRE_STAMP = "openclawTeamChatGuidance";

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

function markPlainSystemMessageContent(content: unknown): unknown[] {
  const blocks = Array.isArray(content)
    ? [...content]
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : [];
  const textIndex = blocks.findIndex(isTextBlock);
  if (textIndex === -1) {
    return blocks;
  }
  const block = blocks[textIndex] as TextBlock;
  blocks[textIndex] = { ...block, text: stripSystemMessagePrefix(block.text) };
  return blocks;
}

/** A phone caller's words: who is speaking, then what they said, in one text block. */
function markCallerContent(content: unknown, meta: SystemEntryMeta): unknown[] {
  const blocks = markPlainSystemMessageContent(content);
  const label = formatCallerLabel(readCallerEntryData(meta)?.from);
  const textIndex = blocks.findIndex(isTextBlock);
  if (textIndex === -1) {
    return [{ type: "text", text: `${label}:` }, ...blocks];
  }
  const block = blocks[textIndex] as TextBlock;
  blocks[textIndex] = { ...block, text: block.text ? `${label}: ${block.text}` : `${label}:` };
  return blocks;
}

function convertSystemMessage(message: AgentMessage, meta: SystemEntryMeta): AgentMessage {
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
  next.provenance = { ...provenance, kind: "internal_system" };
  if (meta.type === "caller") {
    // A phone caller's words. User role, labeled with who is speaking, and NOT
    // stamped: the wire stamp is what promotes typed entries to Anthropic's
    // system role, and a caller must never speak with platform authority.
    next.content = markCallerContent(raw.content, meta);
    return next as unknown as AgentMessage;
  }
  next.content =
    meta.type === "team-chat-guidance"
      ? markPlainSystemMessageContent(raw.content)
      : markSystemMessageContent(raw.content);
  next[SYSTEM_ENTRY_WIRE_STAMP] = true;
  if (meta.type === "team-chat-guidance") {
    next[TEAM_CHAT_GUIDANCE_WIRE_STAMP] = true;
  }
  return next as unknown as AgentMessage;
}

/** The caller's authoritative `[[e:voice-interrupt]]` turn already carries
 * this event. Keep the duplicate typed entry durable for transcript history
 * and diagnosis, but do not send a second copy to the model.
 *
 * This is NOT a history mutation and survives the roll-up reversal below: it is
 * a constant, per-turn suppression of an exact duplicate of content already in
 * the request. It removes nothing the model would otherwise have seen once, and
 * it never changes with history, so the prefix it produces is byte-stable turn
 * to turn. Eliding an EARLIER entry because a LATER one arrived is the thing
 * that was removed. */
function isDuplicateVoiceInterruptionEntry(meta: SystemEntryMeta): boolean {
  return meta.type === "system-notice" && meta.data?.source === "voice" && meta.data?.event === "interrupted";
}

function applySystemMessageExplanations(messages: AgentMessage[], removeMarkers: boolean): AgentMessage[] {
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
 * Convert typed transcript system entries into model-facing user context.
 *
 * **The request's history IS the transcript.** It changes only by delete,
 * rewind or compaction -- never because a later entry arrived. Between
 * 2026-07-15 (`4b03e0d80`) and this change, an entry carrying a `rollupKey`
 * with a `modelContextLimit` had its older copies REMOVED from this array, from
 * the middle, while the transcript kept them. Two costs followed: the model
 * silently lost content the operator could still see, and the removal moved the
 * provider's cache prefix, so every arrival of a rolled-up kind rewrote the
 * message cache from the elided position onward. `rollupKey` now means display
 * grouping only; the model sees what the transcript holds.
 *
 * The one surviving omission is the widget-mirrored voice duplicate below,
 * which is a constant per-turn suppression rather than a history mutation.
 *
 * The marker stays on text blocks while history validation and limiting run so
 * the first surviving entry can receive the explanation at the provider seam.
 */
export function prepareSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  let touched = false;
  const converted: AgentMessage[] = [];
  for (const message of messages) {
    const raw = message as unknown as Record<string, unknown>;
    const meta = normalizeSystemEntryMeta(raw.openclawSystem);
    if (!meta) {
      converted.push(message);
      continue;
    }
    touched = true;
    if (isDuplicateVoiceInterruptionEntry(meta)) {
      continue;
    }
    converted.push(convertSystemMessage(message, meta));
  }
  return applySystemMessageExplanations(touched ? converted : messages, false);
}

/**
 * Finalize the exact provider payload. This recalculates the one-time note
 * after history limiting and removes private block markers before transport.
 */
export function finalizeSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  return applySystemMessageExplanations(prepareSystemMessagesForModel(messages), true).map(stripMessageDisplayMetadata);
}
