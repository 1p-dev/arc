import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  isHiddenInternalSystemTurnAssistant,
  stripMessageDisplayMetadata,
} from "../sessions/message-display.js";
import {
  normalizeSystemEntryMeta,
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
const LEGACY_MODEL_CONTEXT_LIMIT_BY_ROLLUP_KEY = new Map<string, number>([
  ["mode:speak-back", 1],
  ["voice:call-state", 1],
  ["voice:call-started", 1],
  ["voice:call-ended", 1],
]);
const ROLLUP_KEY_ALIASES = new Map<string, string>([
  ["voice:call-started", "voice:call-state"],
  ["voice:call-ended", "voice:call-state"],
]);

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
  if (textIndex === -1) return blocks;
  const block = blocks[textIndex] as TextBlock;
  blocks[textIndex] = { ...block, text: stripSystemMessagePrefix(block.text) };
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
  next.content =
    meta.type === "team-chat-guidance"
      ? markPlainSystemMessageContent(raw.content)
      : markSystemMessageContent(raw.content);
  next.provenance = { ...provenance, kind: "internal_system" };
  next[SYSTEM_ENTRY_WIRE_STAMP] = true;
  if (meta.type === "team-chat-guidance") {
    next[TEAM_CHAT_GUIDANCE_WIRE_STAMP] = true;
  }
  return next as unknown as AgentMessage;
}

type SystemEntryRollup = {
  key: string;
  limit?: number;
};

function systemEntryRollup(message: AgentMessage): SystemEntryRollup | undefined {
  const raw = message as unknown as Record<string, unknown>;
  const meta = normalizeSystemEntryMeta(raw.openclawSystem);
  if (!meta?.rollupKey) {
    return undefined;
  }
  const key = ROLLUP_KEY_ALIASES.get(meta.rollupKey) ?? meta.rollupKey;
  return {
    key,
    limit:
      meta.modelContextLimit ??
      LEGACY_MODEL_CONTEXT_LIMIT_BY_ROLLUP_KEY.get(meta.rollupKey) ??
      LEGACY_MODEL_CONTEXT_LIMIT_BY_ROLLUP_KEY.get(key),
  };
}

/** The caller's authoritative `[[e:voice-interrupt]]` turn already carries
 * this event. Keep the duplicate typed entry durable for transcript history
 * and diagnosis, but do not send a second copy to the model. */
function isDuplicateVoiceInterruptionEntry(meta: SystemEntryMeta): boolean {
  return (
    meta.type === "system-notice" &&
    meta.data?.source === "voice" &&
    meta.data?.event === "interrupted"
  );
}

/**
 * A keyed entry can opt into bounded model history without changing the durable
 * transcript. The newest explicit limit wins for that key and applies to older
 * entries too, so enabling the policy also cleans up existing history. The small
 * built-in map applies the new policy immediately to legacy Speak-back and voice
 * entries that predate `modelContextLimit`.
 */
function rollUpSystemEntries(messages: AgentMessage[]): AgentMessage[] {
  const groups = new Map<string, { indices: number[]; limit?: number }>();
  for (let index = 0; index < messages.length; index += 1) {
    const rollup = systemEntryRollup(messages[index]!);
    if (!rollup) {
      continue;
    }
    const group = groups.get(rollup.key) ?? { indices: [] };
    group.indices.push(index);
    if (rollup.limit !== undefined) {
      group.limit = rollup.limit;
    }
    groups.set(rollup.key, group);
  }

  const removedIndices = new Set<number>();
  for (const group of groups.values()) {
    if (group.limit === undefined || group.indices.length <= group.limit) {
      continue;
    }
    const firstRetained = group.indices[group.indices.length - group.limit]!;
    for (const index of group.indices) {
      if (index >= firstRetained) {
        continue;
      }
      removedIndices.add(index);
      if (isHiddenInternalSystemTurnAssistant(messages[index + 1])) {
        removedIndices.add(index + 1);
      }
    }
  }
  if (removedIndices.size === 0) {
    return messages;
  }

  return messages.filter((_, index) => !removedIndices.has(index));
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
 * Convert typed transcript system entries into model-facing user context.
 * Superseded opt-in keyed entries are rolled up first, then explicit
 * widget-mirrored duplicates are omitted. The marker stays on text blocks
 * while history validation and limiting run so the first surviving entry can
 * receive the explanation at the provider seam.
 */
export function prepareSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  const rolledUp = rollUpSystemEntries(messages);
  let touched = false;
  const converted: AgentMessage[] = [];
  for (const message of rolledUp) {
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
  return applySystemMessageExplanations(touched ? converted : rolledUp, false);
}

/**
 * Finalize the exact provider payload. This recalculates the one-time note
 * after history limiting and removes private block markers before transport.
 */
export function finalizeSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  return applySystemMessageExplanations(prepareSystemMessagesForModel(messages), true).map(
    stripMessageDisplayMetadata,
  );
}
