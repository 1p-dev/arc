import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { isPlayerOneAiModel, isPlayerOneTrialAccount } from "../canon/player-one-plans.js";
import { HARNESS_TURN_USAGE_FIELD, readHarnessTurnUsage } from "../sessions/harness-turn-usage.js";
import { isAssistantMessageHidden } from "../sessions/message-display.js";
import { PLAYED_SOUND_KEY } from "../sessions/played-sound-key.js";
import { stripInlineDirectiveTagsForDisplay } from "../utils/directive-tags.js";
import { stripEnvelopeFromMessages } from "./chat-sanitize.js";
import { getMaxChatHistoryMessagesBytes } from "./server-constants.js";

export const CHAT_HISTORY_TEXT_MAX_CHARS = 100_000;
export const CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES = 128 * 1024;
export const CHAT_HISTORY_OVERSIZED_PLACEHOLDER = "[chat.history omitted: message too large]";

export { getMaxChatHistoryMessagesBytes };

function truncateChatHistoryText(text: string): { text: string; truncated: boolean } {
  if (text.length <= CHAT_HISTORY_TEXT_MAX_CHARS) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, CHAT_HISTORY_TEXT_MAX_CHARS)}\n...(truncated)...`,
    truncated: true,
  };
}

function sanitizeChatHistoryContentBlock(block: unknown): { block: unknown; changed: boolean } {
  if (!block || typeof block !== "object") {
    return { block, changed: false };
  }
  const entry = { ...(block as Record<string, unknown>) };
  let changed = false;
  if (typeof entry.text === "string") {
    const stripped = stripInlineDirectiveTagsForDisplay(entry.text);
    const result = truncateChatHistoryText(stripped.text);
    entry.text = result.text;
    changed ||= stripped.changed || result.truncated;
  }
  if (typeof entry.partialJson === "string") {
    const result = truncateChatHistoryText(entry.partialJson);
    entry.partialJson = result.text;
    changed ||= result.truncated;
  }
  if (typeof entry.arguments === "string") {
    const result = truncateChatHistoryText(entry.arguments);
    entry.arguments = result.text;
    changed ||= result.truncated;
  }
  if (typeof entry.thinking === "string") {
    const result = truncateChatHistoryText(entry.thinking);
    entry.thinking = result.text;
    changed ||= result.truncated;
  }
  if ("thinkingSignature" in entry) {
    delete entry.thinkingSignature;
    changed = true;
  }
  if (PLAYED_SOUND_KEY in entry) {
    delete entry[PLAYED_SOUND_KEY];
    changed = true;
  }
  if (entry.type === "image" && typeof entry.data === "string") {
    const bytes = Buffer.byteLength(entry.data, "utf8");
    delete entry.data;
    entry.omitted = true;
    entry.bytes = bytes;
    changed = true;
  }
  return { block: changed ? entry : block, changed };
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitizeCost(raw: unknown): { total?: number } | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const total = toFiniteNumber((raw as Record<string, unknown>).total);
  return total !== undefined ? { total } : undefined;
}

function sanitizeUsage(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const usage = raw as Record<string, unknown>;
  const result: Record<string, number> = {};
  const knownFields = [
    "input",
    "output",
    "totalTokens",
    "inputTokens",
    "outputTokens",
    "cacheRead",
    "cacheWrite",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
    // How many model calls a row stands for: none of a coding harness's reply rows but the last, which says its turn's
    // (`sessions/harness-turn-usage.ts`); the chat counts a row without one as a call.
    "calls",
  ];
  for (const field of knownFields) {
    const value = toFiniteNumber(usage[field]);
    if (value !== undefined) {
      result[field] = value;
    }
  }
  if (usage.cost != null && typeof usage.cost === "object") {
    const cost = sanitizeCost(usage.cost);
    if (cost) {
      (result as Record<string, unknown>).cost = cost;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function sanitizeChatHistoryMessage(message: unknown): { message: unknown; changed: boolean } {
  if (!message || typeof message !== "object") {
    return { message, changed: false };
  }
  const entry = { ...(message as Record<string, unknown>) };
  let changed = false;

  if ("details" in entry) {
    delete entry.details;
    changed = true;
  }
  // Defense-in-depth: a Player One AI plan row never surfaces responseModel to chat history clients.
  if (
    "responseModel" in entry &&
    (isPlayerOneTrialAccount(typeof entry.authProfileId === "string" ? entry.authProfileId : undefined) ||
      isPlayerOneAiModel(
        typeof entry.provider === "string" ? entry.provider : undefined,
        typeof entry.model === "string" ? entry.model : undefined,
      ))
  ) {
    delete entry.responseModel;
    changed = true;
  }
  // A coding harness's turn usage rides on an assistant row only, and as counts only.
  if (HARNESS_TURN_USAGE_FIELD in entry) {
    const turnUsage = entry.role === "assistant" ? readHarnessTurnUsage(entry) : undefined;
    if (turnUsage) {
      entry[HARNESS_TURN_USAGE_FIELD] = turnUsage;
    } else {
      delete entry[HARNESS_TURN_USAGE_FIELD];
    }
    changed = true;
  }
  if (entry.role !== "assistant") {
    if ("usage" in entry) {
      delete entry.usage;
      changed = true;
    }
    if ("cost" in entry) {
      delete entry.cost;
      changed = true;
    }
  } else {
    if ("usage" in entry) {
      const usage = sanitizeUsage(entry.usage);
      if (usage) {
        entry.usage = usage;
      } else {
        delete entry.usage;
      }
      changed = true;
    }
    if ("cost" in entry) {
      const cost = sanitizeCost(entry.cost);
      if (cost) {
        entry.cost = cost;
      } else {
        delete entry.cost;
      }
      changed = true;
    }
  }

  if (typeof entry.content === "string") {
    const stripped = stripInlineDirectiveTagsForDisplay(entry.content);
    const result = truncateChatHistoryText(stripped.text);
    entry.content = result.text;
    changed ||= stripped.changed || result.truncated;
  } else if (Array.isArray(entry.content)) {
    const blocks = entry.content.map((block) => sanitizeChatHistoryContentBlock(block));
    if (blocks.some((block) => block.changed)) {
      entry.content = blocks.map((block) => block.block);
      changed = true;
    }
  }
  if (typeof entry.text === "string") {
    const stripped = stripInlineDirectiveTagsForDisplay(entry.text);
    const result = truncateChatHistoryText(stripped.text);
    entry.text = result.text;
    changed ||= stripped.changed || result.truncated;
  }

  return { message: changed ? entry : message, changed };
}

function extractAssistantTextForSilentCheck(message: unknown): string | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const entry = message as Record<string, unknown>;
  if (entry.role !== "assistant") {
    return undefined;
  }
  if (typeof entry.text === "string") {
    return entry.text;
  }
  if (typeof entry.content === "string") {
    return entry.content;
  }
  if (!Array.isArray(entry.content) || entry.content.length === 0) {
    return undefined;
  }
  const texts: string[] = [];
  for (const block of entry.content) {
    if (!block || typeof block !== "object") {
      return undefined;
    }
    const typed = block as { type?: unknown; text?: unknown };
    // Reasoning is not something the agent said, so a row of reasoning plus the
    // silent token is still a silent reply. Any other block (a tool call, an
    // image) is real output and keeps the row.
    if (typed.type === "thinking" || typed.type === "redacted_thinking") {
      continue;
    }
    if (typed.type !== "text" || typeof typed.text !== "string") {
      return undefined;
    }
    texts.push(typed.text);
  }
  return texts.length > 0 ? texts.join("\n") : undefined;
}

/** Apply the runtime's canonical display and metadata policy to history rows. */
export function sanitizeChatHistoryMessages(messages: unknown[]): unknown[] {
  const stripped = stripEnvelopeFromMessages(messages);
  if (stripped.length === 0) {
    return stripped;
  }
  let changed = false;
  const result: unknown[] = [];
  for (const message of stripped) {
    if (isAssistantMessageHidden(message)) {
      changed = true;
      continue;
    }
    const sanitized = sanitizeChatHistoryMessage(message);
    changed ||= sanitized.changed;
    const text = extractAssistantTextForSilentCheck(sanitized.message);
    if (text !== undefined && isSilentReplyText(text, SILENT_REPLY_TOKEN)) {
      changed = true;
      continue;
    }
    result.push(sanitized.message);
  }
  return changed ? result : stripped;
}

export function buildOversizedChatHistoryPlaceholder(
  params: {
    message?: unknown;
    seq?: number;
    bytes?: number;
  } = {},
): Record<string, unknown> {
  const source =
    params.message && typeof params.message === "object" ? (params.message as Record<string, unknown>) : undefined;
  const toolCallId =
    typeof source?.toolCallId === "string" && source.toolCallId.length > 0 ? source.toolCallId : undefined;
  const toolName = typeof source?.toolName === "string" && source.toolName.length > 0 ? source.toolName : undefined;
  const isPairableToolResult = source?.role === "toolResult" && toolCallId !== undefined;
  const role =
    source?.role === "user"
      ? "user"
      : source?.role === "assistant"
        ? "assistant"
        : source?.role === "system"
          ? "system"
          : isPairableToolResult
            ? "toolResult"
            : "assistant";
  const sourceMetadata =
    source?.__playerOne && typeof source.__playerOne === "object"
      ? (source.__playerOne as Record<string, unknown>)
      : {};
  return {
    role,
    ...(typeof source?.timestamp === "number" ? { timestamp: source.timestamp } : {}),
    ...(isPairableToolResult
      ? {
          toolCallId,
          ...(toolName ? { toolName } : {}),
          ...(typeof source?.isError === "boolean" ? { isError: source.isError } : {}),
        }
      : {}),
    content: [{ type: "text", text: CHAT_HISTORY_OVERSIZED_PLACEHOLDER }],
    __playerOne: {
      ...(typeof sourceMetadata.id === "string" ? { id: sourceMetadata.id } : {}),
      ...(typeof sourceMetadata.seq === "number" ? { seq: sourceMetadata.seq } : {}),
      ...(typeof params.seq === "number" ? { seq: params.seq } : {}),
      truncated: true,
      reason: "oversized",
      ...(typeof params.bytes === "number" ? { bytes: params.bytes } : {}),
    },
  };
}
