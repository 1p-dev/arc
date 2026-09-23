import { redactSensitiveText } from "../../logging/redact.js";
import {
  localSourceModelMarker,
  normalizeInputProvenance,
  readFlowInputSource,
} from "../../sessions/input-provenance.js";
import {
  buildRemoteAuthorModelMarker,
  OWNER_PRIVATE_AUTHOR_MODEL_MARKER,
  UNNAMED_REMOTE_AUTHOR_MODEL_MARKER,
} from "../../sessions/remote-author.js";
import { truncateUtf16Safe } from "../../utils.js";

/**
 * The compact form of a chat transcript: which messages are the conversation,
 * what each says, who said it, and where it sits (`__openclaw` coordinates),
 * with credentials redacted and oversized text cut.
 *
 * Lifted out of the `sessions_history` tool so every reader of a chat renders
 * it the same way: the tool's `chat` and `summary` formats, and the MCP tools
 * a coding harness reads chats with (`chat_read`, and the inbox after it;
 * planning/easy-mcp/README.md, "Rows"). The bodies are the tool's, unchanged.
 */

/** What a message with nothing readable in it renders as. */
export const NON_TEXT_HISTORY_MESSAGE = "[Non-text message omitted]";

const SESSIONS_HISTORY_TEXT_MAX_CHARS = 100000;

const TURN_INFO_FIELDS = ["api", "provider", "model", "responseId", "stopReason", "errorMessage"];

export type HistorySanitizeOptions = {
  includeReasoning: boolean;
  includeTurnInfo: boolean;
};

export type HistoryMarker = { id?: string; seq: number; ts?: number; turnNo?: number; kind?: string };

const SYSTEM_HISTORY_KINDS = new Set(["system", "compaction", "model_change", "thinking_level_change"]);

export function historyRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function isSystemHistoryMessage(value: unknown): boolean {
  const message = historyRecord(value);
  if (!message) {
    return false;
  }
  if (message.role === "system") {
    return true;
  }
  if (historyRecord(message.openclawSystem)) {
    return true;
  }
  // A flow's message is platform input and still the conversation: its
  // provenance names the flow, and it is labelled as the flow's (#770).
  if (historyRecord(message.provenance)?.kind === "internal_system" && !readFlowInputSource(message.provenance)) {
    return true;
  }
  const marker = historyRecord(message.__openclaw);
  if (historyRecord(marker?.system)) {
    return true;
  }
  return typeof marker?.kind === "string" && SYSTEM_HISTORY_KINDS.has(marker.kind);
}

export function isChatHistoryMessage(value: unknown, opts: { includeSystem: boolean; includeTools: boolean }): boolean {
  const message = historyRecord(value);
  if (!message) {
    return false;
  }
  if (isSystemHistoryMessage(message)) {
    return opts.includeSystem;
  }
  if (message.role === "user" || message.role === "assistant") {
    return true;
  }
  return opts.includeTools && (message.role === "tool" || message.role === "toolResult");
}

function historyBlockText(block: unknown, includeTools: boolean): string | undefined {
  if (typeof block === "string") {
    return block;
  }
  const record = historyRecord(block);
  if (!record) {
    return undefined;
  }
  if (typeof record.text === "string") {
    return record.text;
  }
  if (typeof record.thinking === "string") {
    return `[Reasoning]\n${record.thinking}`;
  }
  if (record.type === "image") {
    return "[Image omitted]";
  }
  if (!includeTools) {
    return undefined;
  }
  const toolName =
    typeof record.name === "string" ? record.name : typeof record.toolName === "string" ? record.toolName : undefined;
  if (record.type === "toolCall" || record.type === "tool_use") {
    return `[Tool call${toolName ? `: ${toolName}` : ""}]`;
  }
  if (record.type === "toolResult" || record.type === "tool_result") {
    return `[Tool result${toolName ? `: ${toolName}` : ""}]`;
  }
  return undefined;
}

export function historyMessageText(value: unknown, includeTools: boolean): string {
  const message = historyRecord(value);
  if (!message) {
    return NON_TEXT_HISTORY_MESSAGE;
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    const text = message.content
      .map((block) => historyBlockText(block, includeTools))
      .filter((part): part is string => Boolean(part))
      .join("\n");
    if (text) {
      return text;
    }
  }
  if (typeof message.text === "string") {
    return message.text;
  }
  return NON_TEXT_HISTORY_MESSAGE;
}

/**
 * Who said a user-role message, in the words the model's own tag uses
 * (`sessions/remote-author.ts`), without its brackets.
 *
 * A user row is not always the operator. A coding harness's message and a
 * connected instance's both arrive as `remote_peer` with their author, the
 * owner's private message in a chat another instance opened carries its own
 * block, an app's message on the API names its surface, and a flow's names the
 * flow. Labelled `User`, a harness reading a chat through `chat_read` or its
 * inbox, or an agent reading one through `sessions_history`, was told the
 * operator said what somebody else did.
 *
 * Built without a contact, so it claims nothing only a live turn can resolve:
 * no ✓, no handle, and a harness reads as `not the operator` even when its key
 * carries the owner switch, which only the key as of a turn can say. That is
 * the tag the model itself gets when the chat names no contact.
 */
function userSpeakerLabel(message: Record<string, unknown>): string {
  // An app on the API (#772) or a flow (#770): a local source, named by its own tag.
  const localSource = localSourceModelMarker(message.provenance);
  if (localSource) {
    return localSource.slice(1, -1);
  }
  const provenance = normalizeInputProvenance(message.provenance);
  if (provenance?.kind === "remote_peer") {
    const marker = provenance.remoteAuthor
      ? buildRemoteAuthorModelMarker(provenance.remoteAuthor)
      : UNNAMED_REMOTE_AUTHOR_MODEL_MARKER;
    return marker.slice(1, -1);
  }
  if (provenance?.localAuthor?.kind === "owner") {
    return OWNER_PRIVATE_AUTHOR_MODEL_MARKER.slice(1, -1);
  }
  return "User";
}

export function historyMessageLabel(value: unknown): string {
  const message = historyRecord(value);
  if (!message) {
    return "Message";
  }
  if (isSystemHistoryMessage(message)) {
    const system = historyRecord(message.openclawSystem) ?? historyRecord(historyRecord(message.__openclaw)?.system);
    const type = typeof system?.type === "string" ? system.type : undefined;
    return type ? `System:${type}` : "System";
  }
  if (message.role === "user") {
    return userSpeakerLabel(message);
  }
  if (message.role === "assistant") {
    return "Agent";
  }
  if (message.role === "toolResult") {
    return "Tool result";
  }
  if (message.role === "tool") {
    return "Tool";
  }
  return typeof message.role === "string" ? message.role : "Message";
}

function isReasoningBlock(block: unknown): boolean {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

function truncateHistoryText(text: string): {
  text: string;
  truncated: boolean;
  redacted: boolean;
} {
  // Redact credentials, API keys, tokens before returning session history.
  // Prevents sensitive data leakage via sessions_history tool (OC-07).
  const sanitized = redactSensitiveText(text);
  const redacted = sanitized !== text;
  if (sanitized.length <= SESSIONS_HISTORY_TEXT_MAX_CHARS) {
    return { text: sanitized, truncated: false, redacted };
  }
  const cut = truncateUtf16Safe(sanitized, SESSIONS_HISTORY_TEXT_MAX_CHARS);
  return { text: `${cut}\n…(truncated)…`, truncated: true, redacted };
}

function sanitizeHistoryContentBlock(block: unknown): {
  block: unknown;
  truncated: boolean;
  redacted: boolean;
} {
  if (!block || typeof block !== "object") {
    return { block, truncated: false, redacted: false };
  }
  const entry = { ...(block as Record<string, unknown>) };
  let truncated = false;
  let redacted = false;
  const type = typeof entry.type === "string" ? entry.type : "";
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text);
    entry.text = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if (type === "thinking") {
    if (typeof entry.thinking === "string") {
      const res = truncateHistoryText(entry.thinking);
      entry.thinking = res.text;
      truncated ||= res.truncated;
      redacted ||= res.redacted;
    }
    // The encrypted signature can be extremely large and is not useful for history recall.
    if ("thinkingSignature" in entry) {
      delete entry.thinkingSignature;
      truncated = true;
    }
  }
  if (typeof entry.partialJson === "string") {
    const res = truncateHistoryText(entry.partialJson);
    entry.partialJson = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if (type === "image") {
    const data = typeof entry.data === "string" ? entry.data : undefined;
    const bytes = data ? data.length : undefined;
    if ("data" in entry) {
      delete entry.data;
      truncated = true;
    }
    entry.omitted = true;
    if (bytes !== undefined) {
      entry.bytes = bytes;
    }
  }
  return { block: entry, truncated, redacted };
}

export function sanitizeHistoryMessage(
  message: unknown,
  opts: HistorySanitizeOptions,
): {
  message: unknown;
  truncated: boolean;
  redacted: boolean;
  drop: boolean;
} {
  if (!message || typeof message !== "object") {
    return { message, truncated: false, redacted: false, drop: false };
  }
  const entry = { ...(message as Record<string, unknown>) };
  let truncated = false;
  let redacted = false;
  let drop = false;
  // Tool result details often contain very large nested payloads.
  if ("details" in entry) {
    delete entry.details;
    truncated = true;
  }
  if (!opts.includeTurnInfo) {
    if ("usage" in entry) {
      delete entry.usage;
    }
    if ("cost" in entry) {
      delete entry.cost;
    }
    for (const field of TURN_INFO_FIELDS) {
      if (field in entry) {
        delete entry[field];
      }
    }
  } else {
    const meta =
      entry.__openclaw && typeof entry.__openclaw === "object" && !Array.isArray(entry.__openclaw)
        ? (entry.__openclaw as Record<string, unknown>)
        : undefined;
    if (Number.isSafeInteger(meta?.turnNo) && (meta?.turnNo as number) > 0) {
      entry.turnLabel = `Turn ${String(meta!.turnNo)}`;
    }
  }

  if (typeof entry.content === "string") {
    const res = truncateHistoryText(entry.content);
    entry.content = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  } else if (Array.isArray(entry.content)) {
    const blocks = opts.includeReasoning ? entry.content : entry.content.filter((block) => !isReasoningBlock(block));
    // A reasoning-only message has nothing left to show once its thinking
    // blocks are excluded; drop it rather than returning an empty shell.
    if (blocks.length === 0 && entry.content.length > 0) {
      drop = true;
    }
    const updated = blocks.map((block) => sanitizeHistoryContentBlock(block));
    entry.content = updated.map((item) => item.block);
    truncated ||= updated.some((item) => item.truncated);
    redacted ||= updated.some((item) => item.redacted);
  }
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text);
    entry.text = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  return { message: entry, truncated, redacted, drop };
}

export function readHistoryMarker(value: unknown): HistoryMarker | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const meta = (value as { __openclaw?: unknown }).__openclaw;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const record = meta as Record<string, unknown>;
  if (!Number.isSafeInteger(record.seq) || (record.seq as number) < 1) {
    return undefined;
  }
  return {
    ...(typeof record.id === "string" && record.id ? { id: record.id } : {}),
    seq: record.seq as number,
    ...(Number.isSafeInteger(record.ts) ? { ts: record.ts as number } : {}),
    ...(Number.isSafeInteger(record.turnNo) ? { turnNo: record.turnNo as number } : {}),
    ...(typeof record.kind === "string" && record.kind ? { kind: record.kind } : {}),
  };
}

/**
 * The line the compact chat puts above a message: `[Speaker | coordinates]`.
 * The coordinates are the message's own `__openclaw` marker, so a reader can
 * page or expand from exactly this message.
 */
export function formatHistoryMessageHeader(message: unknown): string {
  const marker = readHistoryMarker(message);
  const coordinates = marker
    ? [
        `seq=${marker.seq}`,
        ...(marker.id ? [`entryId=${marker.id}`] : []),
        ...(marker.turnNo === undefined ? [] : [`turnNo=${marker.turnNo}`]),
        ...(marker.ts === undefined ? [] : [`ts=${marker.ts}`]),
      ].join(" ")
    : "unmarked";
  return `[${historyMessageLabel(message)} | ${coordinates}]`;
}

/** One message as the compact chat shows it: its header line, then its text. */
export function formatHistoryMessage(message: unknown, includeTools: boolean): string {
  return `${formatHistoryMessageHeader(message)}\n${historyMessageText(message, includeTools)}`;
}
