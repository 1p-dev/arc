import { LEGACY_TRANSCRIPT_KEYS } from "../../canon/legacy-names.js";
import { isPlayerOneAiModel, isPlayerOneTrialAccount } from "../../canon/player-one-plans.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { redactRunNoticeMessage } from "../../run-notice/redact.js";
import { externalSenderLabel } from "../../sessions/chat-row-speaker.js";
import {
  formatAudioTranscriptReferenceLine,
  readAudioTranscriptReference,
} from "../../sessions/large-transcript-reference-strip.js";
import {
  OPERATOR_SPEAKER_LABEL,
  STRANGER_USER_SPEAKER_KINDS,
  userSpeakerKind,
  userSpeakerLabel,
} from "../../sessions/message-speaker.js";
import {
  isNonSandboxedAccountFailoverEntry,
  redactFailureMessageForNonOwner,
} from "../../sessions/owner-failure-redaction.js";
import { shortenOwnerFailureIn } from "../../sessions/owner-failure-text.js";
import { PLAYED_SOUND_KEY } from "../../sessions/played-sound-key.js";
import {
  isRunRefusalEntry,
  isTypedSystemEntry,
  readSystemEntryType,
  systemEntryLabel,
} from "../../sessions/system-entry-reader.js";
import { truncateUtf16Safe } from "../../utils.js";

/**
 * The compact form of a chat transcript: which messages are the conversation,
 * what each says, who said it, and where it sits (`__playerOne` coordinates),
 * with oversized text cut, and credentials redacted for a reader that can carry them outside.
 *
 * Lifted out of the `sessions_history` tool so every reader of a chat renders
 * it the same way: the tool's `chat` and `summary` formats, and the MCP tools
 * a coding harness reads chats with (`chat_read`, and the inbox after it;
 * private-repo/1p/plans/easy-mcp/PLAN.md, "Rows"). The bodies are the tool's, unchanged.
 */

/** What a message with nothing readable in it renders as. */
export const NON_TEXT_HISTORY_MESSAGE = "[Non-text message omitted]";

const SESSIONS_HISTORY_TEXT_MAX_CHARS = 100000;

// Turn metadata fields stripped when `includeTurnInfo` is false (not an allowlist).
// `responseModel` is stripped here when turn info is off, and stripped unconditionally
// for Player One AI plan rows below even when `includeTurnInfo` is true.
const TURN_INFO_FIELDS = ["api", "provider", "model", "responseId", "responseModel", "stopReason", "errorMessage"];

export type HistorySanitizeOptions = {
  includeReasoning: boolean;
  includeTurnInfo: boolean;
  /** For a reader that can carry text outside: a sandboxed agent, an outside person's turn, a program on the MCP. */
  hideKeys?: boolean;
};

export type HistoryMarker = {
  id?: string;
  seq: number;
  ts?: number;
  turnNo?: number;
  kind?: string;
};

const SYSTEM_HISTORY_KINDS = new Set(["system", "compaction", "model_change", "thinking_level_change"]);

export function historyRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function isSystemHistoryMessage(value: unknown): boolean {
  const message = historyRecord(value);
  if (!message) {
    return false;
  }
  // A typed entry in any shape, by the test every transcript reader shares
  // (a flow's message stays the conversation there, #770).
  if (message.role === "system" || isTypedSystemEntry(message)) {
    return true;
  }
  // The reader's own dividers: compaction, model and thinking-level changes.
  const marker = historyRecord(message.__playerOne);
  return typeof marker?.kind === "string" && SYSTEM_HISTORY_KINDS.has(marker.kind);
}

export function isChatHistoryMessage(
  value: unknown,
  opts: {
    includeSystem: boolean;
    includeTools: boolean;
    /**
     * Keep the record of a refused or failed run among the messages. Without
     * it a harness reading a chat sees the turn it sent and nothing after, and
     * cannot tell a run refused at once from one still thinking.
     */
    includeRunRefusals?: boolean;
  },
): boolean {
  const message = historyRecord(value);
  if (!message) {
    return false;
  }
  if (isSystemHistoryMessage(message)) {
    return opts.includeSystem || (opts.includeRunRefusals === true && isRunRefusalEntry(message));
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
  let baseText: string | undefined;
  if (typeof message.content === "string") {
    baseText = message.content;
  } else if (Array.isArray(message.content)) {
    const text = message.content
      .map((block) => historyBlockText(block, includeTools))
      .filter((part): part is string => Boolean(part))
      .join("\n");
    if (text) {
      baseText = text;
    }
  }
  if (baseText === undefined && typeof message.text === "string") {
    baseText = message.text;
  }
  const transcript = readAudioTranscriptReference(message);
  if (transcript) {
    const refLine = formatAudioTranscriptReferenceLine(transcript);
    if (baseText) {
      return baseText.includes(transcript.path) ? baseText : `${baseText}\n\n${refLine}`;
    }
    return refLine;
  }
  return baseText !== undefined ? baseText : NON_TEXT_HISTORY_MESSAGE;
}

/**
 * Who said a message. A user row is named by `sessions/message-speaker.ts`,
 * which every reader of a chat shares: `User` for the operator only, and the
 * model's own tag, without brackets or a contact, for a teammate, the agent's
 * own send, another agent, a connected instance, a coding harness, an app on
 * the API or a flow. Labelled `User`, a harness reading a chat through
 * `chat_read` or its inbox, or an agent reading one through
 * `sessions_history`, was told the operator said what somebody else did.
 */
export function historyMessageLabel(value: unknown): string {
  const message = historyRecord(value);
  if (!message) {
    return "Message";
  }
  if (isSystemHistoryMessage(message)) {
    return systemEntryLabel(message);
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

/** Who said a message, and whether a reader gets its text fenced. */
export type HistorySpeaker = { label: string; untrusted: boolean };

/**
 * `historyMessageLabel` for a reader that knows the chat's key. A flow's, an
 * app's or a remote peer's row keeps its name and is fenced. A user row that
 * names nobody (no team-chat, peer or local-source provenance) is the
 * operator's only where the operator writes: in a chat on a channel, an A2A
 * link or an inbound hook it is an external sender's, named by the channel
 * and the sender id the key holds, and its text is fenced (review of audit
 * item A3, S2). Search names the same row the same way
 * (`sessions/chat-row-speaker.ts`).
 */
export function historyMessageSpeaker(value: unknown, sessionKey?: string): HistorySpeaker {
  const label = historyMessageLabel(value);
  const message = historyRecord(value);
  if (!message || message.role !== "user" || isSystemHistoryMessage(message)) {
    return { label, untrusted: false };
  }
  // A flow's, an app's or a remote peer's words keep their name and are
  // fenced, as search fences them (round 2, S3).
  const kind = userSpeakerKind(message);
  const external = sessionKey ? externalSenderLabel(sessionKey) : undefined;
  // A phone caller is one only off a channel: there the label is a contact's own name, and the row is that sender's.
  if (external && (kind === "phone_caller" || label === OPERATOR_SPEAKER_LABEL)) {
    return { label: `${external[0].toUpperCase()}${external.slice(1)}`, untrusted: true };
  }
  return { label, untrusted: STRANGER_USER_SPEAKER_KINDS.has(kind) };
}

function isReasoningBlock(block: unknown): boolean {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

function truncateHistoryText(
  text: string,
  hideKeys: boolean,
): {
  text: string;
  truncated: boolean;
  redacted: boolean;
} {
  const sanitized = hideKeys ? redactSensitiveText(text) : text;
  const redacted = sanitized !== text;
  if (sanitized.length <= SESSIONS_HISTORY_TEXT_MAX_CHARS) {
    return { text: sanitized, truncated: false, redacted };
  }
  const cut = truncateUtf16Safe(sanitized, SESSIONS_HISTORY_TEXT_MAX_CHARS);
  return { text: `${cut}\n…(truncated)…`, truncated: true, redacted };
}

const HISTORY_VALUE_MAX_DEPTH = 8;

function sanitizeHistoryStructuredValue(
  value: unknown,
  depth: number,
  hideKeys: boolean,
): { value: unknown; truncated: boolean; redacted: boolean } {
  if (typeof value === "string") {
    const res = truncateHistoryText(value, hideKeys);
    return { value: res.text, truncated: res.truncated, redacted: res.redacted };
  }
  if (depth >= HISTORY_VALUE_MAX_DEPTH || !value || typeof value !== "object") {
    return { value, truncated: false, redacted: false };
  }
  if (Array.isArray(value)) {
    let truncated = false;
    let redacted = false;
    let changed = false;
    const next = value.map((item) => {
      const res = sanitizeHistoryStructuredValue(item, depth + 1, hideKeys);
      truncated ||= res.truncated;
      redacted ||= res.redacted;
      changed ||= res.value !== item;
      return res.value;
    });
    return { value: changed ? next : value, truncated, redacted };
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return { value, truncated: false, redacted: false };
  }
  let truncated = false;
  let redacted = false;
  let next: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const res = sanitizeHistoryStructuredValue(item, depth + 1, hideKeys);
    truncated ||= res.truncated;
    redacted ||= res.redacted;
    if (res.value !== item) {
      next ??= { ...(value as Record<string, unknown>) };
      next[key] = res.value;
    }
  }
  return { value: next ?? value, truncated, redacted };
}

function sanitizeHistoryContentBlock(
  block: unknown,
  hideKeys: boolean,
): {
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
  delete entry[PLAYED_SOUND_KEY];
  const type = typeof entry.type === "string" ? entry.type : "";
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text, hideKeys);
    entry.text = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if (type === "thinking") {
    if (typeof entry.thinking === "string") {
      const res = truncateHistoryText(entry.thinking, hideKeys);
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
    const res = truncateHistoryText(entry.partialJson, hideKeys);
    entry.partialJson = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if ("arguments" in entry && entry.arguments !== undefined) {
    const res = sanitizeHistoryStructuredValue(entry.arguments, 0, hideKeys);
    entry.arguments = res.value;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if ("input" in entry && entry.input !== undefined) {
    const res = sanitizeHistoryStructuredValue(entry.input, 0, hideKeys);
    entry.input = res.value;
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
  const hideKeys = opts.hideKeys === true;
  const runNoticeRedacted = redactRunNoticeMessage(message);
  const entry = { ...(runNoticeRedacted as Record<string, unknown>) };
  let truncated = false;
  let redacted = runNoticeRedacted !== message;
  let drop = false;
  // Tool result details often contain very large nested payloads.
  if ("details" in entry) {
    delete entry.details;
    truncated = true;
  }
  // Player One AI plan rows never expose the real served model in sessions_history,
  // whether includeTurnInfo is requested or not.
  if (
    "responseModel" in entry &&
    (isPlayerOneTrialAccount(typeof entry.authProfileId === "string" ? entry.authProfileId : undefined) ||
      isPlayerOneAiModel(
        typeof entry.provider === "string" ? entry.provider : undefined,
        typeof entry.model === "string" ? entry.model : undefined,
      ))
  ) {
    delete entry.responseModel;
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
      entry.__playerOne && typeof entry.__playerOne === "object" && !Array.isArray(entry.__playerOne)
        ? (entry.__playerOne as Record<string, unknown>)
        : undefined;
    if (Number.isSafeInteger(meta?.turnNo) && (meta?.turnNo as number) > 0) {
      entry.turnLabel = `Turn ${String(meta!.turnNo)}`;
    }
  }

  if (typeof entry.content === "string") {
    const res = truncateHistoryText(entry.content, hideKeys);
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
    const updated = blocks.map((block) => sanitizeHistoryContentBlock(block, hideKeys));
    entry.content = updated.map((item) => item.block);
    truncated ||= updated.some((item) => item.truncated);
    redacted ||= updated.some((item) => item.redacted);
  }
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text, hideKeys);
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
  const meta = (value as { __playerOne?: unknown }).__playerOne;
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
 * The coordinates are the message's own `__playerOne` marker, so a reader can
 * page or expand from exactly this message.
 */
export function formatHistoryMessageHeader(message: unknown, speaker?: string): string {
  const marker = readHistoryMarker(message);
  const coordinates = marker
    ? [
        `seq=${marker.seq}`,
        ...(marker.id ? [`entryId=${marker.id}`] : []),
        ...(marker.turnNo === undefined ? [] : [`turnNo=${marker.turnNo}`]),
        ...(marker.ts === undefined ? [] : [`ts=${marker.ts}`]),
      ].join(" ")
    : "unmarked";
  return `[${speaker ?? historyMessageLabel(message)} | ${coordinates}]`;
}

/**
 * One message as the compact chat shows it: its header line, then its text.
 * `speaker` names who said it when the caller decided that itself, as a public
 * chat's reader does (`sessions-public-chat.ts`).
 */
export function formatHistoryMessage(message: unknown, includeTools: boolean, speaker?: string): string {
  return `${formatHistoryMessageHeader(message, speaker)}\n${historyMessageText(message, includeTools)}`;
}

/** The fields of a system entry's data a sandboxed reader keeps: its state, never who or what it names. */
const SANDBOXED_SYSTEM_DATA_FIELDS = ["state", "reason", "operationId"] as const;

function sandboxedSystemCopy(value: unknown, standIns: (text: string) => string): { copy: unknown; cardOnly: boolean } {
  const record = historyRecord(value);
  if (!record) {
    return { copy: value, cardOnly: false };
  }
  // The keys an entry folds and dedupes by are built from ids, an account's among them.
  const { rollupKey: _rollupKey, idempotencyKey: _idempotencyKey, ...system } = record;
  const data = historyRecord(system.data);
  if (!data) {
    return { copy: system, cardOnly: false };
  }
  const kept: Record<string, unknown> = {};
  for (const field of SANDBOXED_SYSTEM_DATA_FIELDS) {
    if (data[field] !== undefined) {
      kept[field] = data[field];
    }
  }
  if (typeof kept.reason === "string") {
    kept.reason = standIns(kept.reason);
  }
  return { copy: { ...system, data: kept }, cardOnly: data.cardOnly === true };
}

function standInsInContent(content: unknown, standIns: (text: string) => string): unknown {
  if (typeof content === "string") {
    return standIns(content);
  }
  if (!Array.isArray(content)) {
    return content;
  }
  return content.map((block) => {
    const rec = historyRecord(block);
    if (rec && typeof rec.text === "string") {
      return { ...rec, text: standIns(rec.text) };
    }
    return block;
  });
}

const SANDBOXED_HIDDEN_CONNECTION_DATA_KEYS = [
  "source",
  "adapter",
  "provider",
  "providerId",
  "profileId",
  "accountEmail",
  "connectionRef",
  "path",
  "planIds",
] as const;

function systemEntryDataRecord(message: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const candidate of [
    message.playerOneSystem,
    message[LEGACY_TRANSCRIPT_KEYS.system],
    historyRecord(message.__playerOne)?.system,
  ]) {
    const data = historyRecord(historyRecord(candidate)?.data);
    if (data) {
      return data;
    }
  }
  return undefined;
}

function isHiddenFromSandboxedHistory(message: Record<string, unknown>): boolean {
  const type = readSystemEntryType(message);
  if (type === "usage-notice" || type === "provider-sign-in") {
    return true;
  }
  const data = systemEntryDataRecord(message);
  if (type === "connection-status") {
    return data !== undefined && SANDBOXED_HIDDEN_CONNECTION_DATA_KEYS.some((key) => data[key] !== undefined);
  }
  if (type === "agent-confirmed") {
    return typeof data?.operatorSummary !== "string";
  }
  return false;
}

/**
 * Pure. What a sandboxed reader is given of a transcript, before any format is built: no entry the operator's card
 * alone shows (`data.cardOnly`), and in the rest no system data beyond its state (an approval's command, an account's
 * name or id) nor the keys built from ids, in each copy a message carries (`playerOneSystem`, its legacy key and
 * `__playerOne.system`). A routed answer's `routerTrace` goes too: `whoami` withholds the same handle. The reason it
 * keeps was saved for the owner and may hold an account's id, so it passes through `standIns` (`standInsInText`).
 */
export function historyForSandboxedReader(messages: readonly unknown[], standIns: (text: string) => string): unknown[] {
  const out: unknown[] = [];
  for (const rawEntry of messages) {
    const raw = shortenOwnerFailureIn(redactFailureMessageForNonOwner(rawEntry));
    const message = historyRecord(raw);
    if (!message) {
      out.push(raw);
      continue;
    }
    if (isHiddenFromSandboxedHistory(message) || isNonSandboxedAccountFailoverEntry(message)) {
      continue;
    }
    let cardOnly = false;
    let hasSystemMeta = false;
    const next: Record<string, unknown> = { ...message };
    delete next.routerTrace;
    for (const key of ["playerOneSystem", LEGACY_TRANSCRIPT_KEYS.system]) {
      if (key in message) {
        hasSystemMeta = true;
        const stripped = sandboxedSystemCopy(message[key], standIns);
        cardOnly ||= stripped.cardOnly;
        next[key] = stripped.copy;
        delete next.idempotencyKey;
      }
    }
    const marker = historyRecord(message.__playerOne);
    if (marker && "system" in marker) {
      hasSystemMeta = true;
      const stripped = sandboxedSystemCopy(marker.system, standIns);
      cardOnly ||= stripped.cardOnly;
      next.__playerOne = { ...marker, system: stripped.copy };
    }
    if (!cardOnly) {
      if (hasSystemMeta) {
        if ("content" in next) {
          next.content = standInsInContent(next.content, standIns);
        }
        if (typeof next.text === "string") {
          next.text = standIns(next.text);
        }
      }
      out.push(next);
    }
  }
  return out;
}
