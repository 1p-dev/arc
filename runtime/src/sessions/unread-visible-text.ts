import {
  A2A_REPLY_SKIP_TOKEN,
  ANNOUNCE_SKIP_TOKEN,
  LEGACY_SENTRY_TOKEN,
  SENTRY_ACK_TOKEN,
  SENTRY_TOKEN,
  SILENT_REPLY_TOKEN,
  isSilentReplyText,
  stripSilentToken,
} from "../auto-reply/tokens.js";
import { MCP_CHANNEL_ID } from "../canon/channel-ids.js";
import {
  DEFAULT_TEAM_CHAT_DISPLAY,
  isTeamChatDisplayMode,
  type TeamChatDisplayMode,
} from "../infra/team-chat-display.js";
import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import { stripProgressNoteLines } from "../shared/text/progress-notes.js";
import { stripReasoningTagsFromText } from "../shared/text/reasoning-tags.js";
import { previewTextWithoutForgedMarkers } from "../ui-cards/compose.js";
import { stripInlineDirectiveTagsForDisplay } from "../utils/directive-tags.js";
import { normalizeInputProvenance } from "./input-provenance.js";
import { stripLargeTranscriptReferenceFromText } from "./large-transcript-reference-strip.js";
import { isAssistantMessageHidden } from "./message-display.js";
import { isMcpHarnessPeerId } from "./remote-author.js";
import { isA2aSessionKeyShape, parseAgentSessionKey } from "./session-key-utils.js";
import { hasReadingSurface as defaultHasReadingSurface } from "./surface-presence.js";
import { isTypedSystemEntry } from "./system-entry-reader.js";
import { normalizeTeamChatRecord } from "./team-chat.js";
import { isUnreadEligibleSession } from "./unread-eligibility.js";

/**
 * Shared "would the person see this in the chat?" decision for unread counts
 * and catalogue preview text (T-1214).
 *
 * One pure rule used by the transcript indexer (`session-index-message.ts`),
 * the direct append path (`gateway/server-methods/chat-append.ts`), and the
 * catalogue write boundary (`chat-catalog/session-index.ts`), so unread state
 * and `firstText` / `lastText` previews never drift apart.
 *
 * Covers:
 * - silent control tokens (`NO_REPLY`, `SENTRY_OK`, `HEARTBEAT_OK`,
 *   `SENTRY_ACK`, `REPLY_SKIP`, `ANNOUNCE_SKIP`);
 * - text that collapses to empty after stripping markers the chat hides
 *   (`<think>`/`<thinking>`/`<thought>`/`<antthinking>`/`<final>`, inline
 *   reply/audio directives, `[*]` progress-note lines on tool-only turns,
 *   empty `[[e:say]]` wrappers, standalone `[[oc:*]]` lines, HTML comments);
 * - non-conversational rows (`internal_system`, typed system entries,
 *   `playerOneDisplay.hidden`, `toolResult`/tool plumbing, remote peer
 *   notices, A2A announce-step nudges, synthetic `[[oc:*]]` / `[[e:*]]`
 *   payloads);
 * - interactive card turns (`ui_show` tool call): count for unread even when
 *   the message carries no visible prose (empty text or `[*]` notes only),
 *   without overwriting `lastText` with notes or blank text;
 * - team-chat records under the chat's effective `team_chat_display` mode:
 *   `hide` suppresses them from unread and previews; `compact` counts like
 *   `show` (only `hide` suppresses).
 */

/** Exact silent/skip protocol tokens the runtime and webchat suppress. */
export const SILENT_CONTROL_TOKENS = [
  SILENT_REPLY_TOKEN,
  SENTRY_TOKEN,
  LEGACY_SENTRY_TOKEN,
  SENTRY_ACK_TOKEN,
  A2A_REPLY_SKIP_TOKEN,
  ANNOUNCE_SKIP_TOKEN,
] as const;

const SILENT_CONTROL_TOKEN_SET: ReadonlySet<string> = new Set(SILENT_CONTROL_TOKENS);

/** Content block types that represent an assistant tool call in transcripts. */
const TOOL_CALL_BLOCK_TYPES: ReadonlySet<string> = new Set(["toolcall", "tool_call", "tool_use"]);

/** Tool name that renders an interactive card directly for the operator. */
const UI_SHOW_TOOL_NAME = "ui_show";

/** Literal A2A ping-pong nudge injected as a user row with inter_session provenance. */
const A2A_ANNOUNCE_STEP_TEXT = "Agent-to-agent announce step.";

/** Roles that carry tool plumbing rather than human-visible messages. */
const TOOL_ROLES: ReadonlySet<string> = new Set(["tool", "toolresult", "tool_result", "toolcall", "tool_call"]);

/**
 * Runtime-injected synthetic markers (`[[oc:<kind>]]`, `[[e:<kind>]]`) except
 * spoken `[[e:say]]` blocks, which carry the agent's visible reply words.
 */
const SYNTHETIC_MARKER_RE = /^\s*(?:\[Team Chat Message\]\s*:\s*)?\[\[(?:oc:|e:(?!say\]\]))/i;

/** Transport wrappers for legacy / appended team-chat messages without a `teamChat` object. */
const TEAM_CHAT_PREFIX_RE = /^\s*\[Team Chat Message\]\s*:\s*/i;
const TEAM_CHAT_MODEL_BLOCK_RE = /^\s*\[Team chat\b[^\]\n]*\]\n\[thread=[^\]\n]*\]\s*/;

/** Spoken-text markers (`[[e:say]]`, `[[/e:say]]`, `[e:say]`, `[/e:say]`). */
const SAY_TAG_RE = /\[{1,2}\/?e:say\]{1,2}/gi;

/** Whole lines carrying an inline `[[oc:*]]` orchestration directive. */
const STANDALONE_OC_LINE_RE = /^\s*\[\[oc:[^\n]*$/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** True when `text` (trimmed) is exactly one of the runtime's silent control tokens. */
export function isSilentControlToken(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  return SILENT_CONTROL_TOKEN_SET.has(trimmed) || isSilentReplyText(trimmed, SILENT_REPLY_TOKEN);
}

/** True when `text` opens with a synthetic `[[oc:*]]` or non-say `[[e:*]]` runtime marker. */
export function isSyntheticRuntimePreviewText(text: string): boolean {
  return SYNTHETIC_MARKER_RE.test(text);
}

/** Extract the raw text from a transcript message's `content` (string or `text` blocks). */
export function extractTranscriptMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("\n");
}

/** Remove `[[e:say]]` / `[e:say]` open and close tags outside code regions, keeping the words inside. */
function stripSayTagsOutsideCode(text: string): string {
  if (!text.toLowerCase().includes("e:say]")) {
    return text;
  }
  const codeRegions = findCodeRegions(text);
  let out = "";
  let cursor = 0;
  SAY_TAG_RE.lastIndex = 0;
  for (const match of text.matchAll(SAY_TAG_RE)) {
    const start = match.index ?? 0;
    if (isInsideCode(start, codeRegions)) {
      continue;
    }
    out += text.slice(cursor, start);
    cursor = start + match[0].length;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

/** Remove whole lines that are standalone `[[oc:*]]` runtime markers outside fenced code blocks. */
function stripStandaloneOcLines(text: string): string {
  if (!text.toLowerCase().includes("[[oc:")) {
    return text;
  }
  const fenced = findCodeRegions(text).filter((region) => /^(?:```|~~~)/.test(text.slice(region.start)));
  const kept: string[] = [];
  let removed = false;
  let offset = 0;
  for (const line of text.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    if (STANDALONE_OC_LINE_RE.test(line) && !isInsideCode(lineStart + line.indexOf("["), fenced)) {
      removed = true;
      continue;
    }
    kept.push(line);
  }
  return removed ? kept.join("\n") : text;
}

/** Remove hidden HTML comments (`<!-- ... -->`) outside code regions in linear time. */
function stripHtmlCommentsOutsideCode(text: string): string {
  if (!text.includes("<!--")) {
    return text;
  }
  const codeRegions = findCodeRegions(text);
  let out = "";
  let from = 0;
  let searchFrom = 0;
  for (;;) {
    const open = text.indexOf("<!--", searchFrom);
    if (open === -1) {
      return from === 0 ? text : out + text.slice(from);
    }
    if (isInsideCode(open, codeRegions)) {
      searchFrom = open + 4;
      continue;
    }
    const close = text.indexOf("-->", open + 4);
    if (close === -1) {
      // Unclosed comment runs to the end (matches `chat-preview-text.ts` `stripComments`).
      return out + text.slice(from, open);
    }
    out += text.slice(from, open);
    from = close + 3;
    searchFrom = from;
  }
}

function stripAssistantTransportWrappers(rawText: string): string {
  if (TEAM_CHAT_PREFIX_RE.test(rawText)) {
    return rawText.replace(TEAM_CHAT_PREFIX_RE, "");
  }
  if (TEAM_CHAT_MODEL_BLOCK_RE.test(rawText)) {
    return rawText.replace(TEAM_CHAT_MODEL_BLOCK_RE, "");
  }
  return rawText;
}

/**
 * Strip invisible runtime/model markers from assistant text and drop silent
 * control tokens. Returns the remaining human-visible text (trimmed), or `""`
 * when nothing visible remains.
 */
export function stripInvisibleAssistantMarkers(rawText: string): string {
  if (!rawText.trim()) {
    return "";
  }
  if (isSyntheticRuntimePreviewText(rawText)) {
    return "";
  }
  let text = stripAssistantTransportWrappers(rawText);
  text = stripReasoningTagsFromText(text);
  text = stripInlineDirectiveTagsForDisplay(text).text;
  text = stripSayTagsOutsideCode(text);
  text = stripProgressNoteLines(text);
  text = stripStandaloneOcLines(text);
  text = stripHtmlCommentsOutsideCode(text);
  const trimmed = text.trim();
  if (!trimmed || isSilentControlToken(trimmed)) {
    return "";
  }
  const withoutTrailingSilent = stripSilentToken(trimmed, SILENT_REPLY_TOKEN);
  if (!withoutTrailingSilent || isSilentControlToken(withoutTrailingSilent)) {
    return "";
  }
  return withoutTrailingSilent;
}

/**
 * Extract the human-visible text from raw message text for a given role.
 *
 * Assistant output is stripped of reasoning tags, inline directives, spoken-tag
 * wrappers, `[*]` progress notes, HTML comments, and silent control tokens.
 * User output keeps the operator's words (including stamped card-answer markers
 * and literal tokens the operator typed) while dropping synthetic runtime
 * payloads and tool/system plumbing.
 */
export function extractVisibleTextForRole(rawText: string, role?: string): string {
  const normalizedRole = typeof role === "string" ? role.trim().toLowerCase() : "";
  if (normalizedRole === "system" || TOOL_ROLES.has(normalizedRole)) {
    return "";
  }
  if (!rawText.trim()) {
    return "";
  }
  if (isSyntheticRuntimePreviewText(rawText)) {
    return "";
  }
  if (normalizedRole === "assistant") {
    return stripInvisibleAssistantMarkers(rawText);
  }
  return rawText.trim();
}

/**
 * Whether this transcript row is a message between agents governed by
 * `team_chat_display` (`show` / `compact` / `hide`):
 * - any row carrying a first-class `teamChat` record (any role, incoming or outgoing);
 * - a `remote_peer` row authored by an agent (a coding harness's report or a connected agent);
 * - legacy / appended text wrapped with `[Team Chat Message]:` or the CLI team-chat block.
 */
export function isTeamChatDisplayMessage(message: unknown, rawText?: string): boolean {
  const record = asRecord(message);
  if (record) {
    if (normalizeTeamChatRecord(record.teamChat)) {
      return true;
    }
    const provenance = normalizeInputProvenance(record.provenance);
    if (provenance?.kind === "remote_peer" && provenance.remoteAuthor?.kind === "agent") {
      return true;
    }
  }
  if (typeof rawText === "string" && rawText.length > 0) {
    return TEAM_CHAT_PREFIX_RE.test(rawText) || TEAM_CHAT_MODEL_BLOCK_RE.test(rawText);
  }
  return false;
}

/**
 * Whether `team_chat_display` is exempt on this chat (matches
 * `ui/src/lib/team-chat-display.ts` `teamChatDisplayExemption` and
 * `sharing/readonly/snapshot-build.ts` `readonlyAgentMessagesOf`):
 * - helper chats (`:subagent:`);
 * - chats opened by another installation (`agent:<id>:a2a:<ctx>`);
 * - a coding harness's own chat (`mcp:` channel key or `startedBy` MCP harness).
 */
export function isTeamChatDisplayExemptSession(params: { sessionKey: string; startedBy?: string }): boolean {
  const key = params.sessionKey.trim();
  if (!key) {
    return false;
  }
  if (key.includes(":subagent:")) {
    return true;
  }
  if (isA2aSessionKeyShape(key)) {
    return true;
  }
  if (isMcpHarnessPeerId(params.startedBy)) {
    return true;
  }
  return parseAgentSessionKey(key)?.rest.startsWith(`${MCP_CHANNEL_ID}:`) === true;
}

/** Effective `team_chat_display` mode for a chat: exempt chats always resolve to `"show"`. */
export function effectiveTeamChatDisplayMode(params: {
  sessionKey: string;
  chatDisplay?: TeamChatDisplayMode;
  operatorDisplay?: TeamChatDisplayMode;
  startedBy?: string;
}): TeamChatDisplayMode {
  if (isTeamChatDisplayExemptSession({ sessionKey: params.sessionKey, startedBy: params.startedBy })) {
    return "show";
  }
  if (isTeamChatDisplayMode(params.chatDisplay)) {
    return params.chatDisplay;
  }
  if (isTeamChatDisplayMode(params.operatorDisplay)) {
    return params.operatorDisplay;
  }
  return DEFAULT_TEAM_CHAT_DISPLAY;
}

export type VisibleMessageHiddenReason =
  | "empty"
  | "internal_system"
  | "typed_system"
  | "system_role"
  | "tool_role"
  | "assistant_hidden"
  | "remote_notice"
  | "a2a_announce_nudge"
  | "synthetic_marker"
  | "silent_token"
  | "team_chat_hidden";

export type VisibleIndexMessageInput = {
  sessionKey: string;
  message: unknown;
  /** Optional pre-extracted text (used by `chat.appendMessage` when `displayText` differs from raw `message`). */
  textOverride?: string;
  /**
   * Lazily resolves the chat's effective `team_chat_display` mode when the row
   * is a team-chat message. Defaults to `DEFAULT_TEAM_CHAT_DISPLAY` (`"compact"`).
   */
  resolveTeamChatDisplay?: () => TeamChatDisplayMode;
  /** Optional presence reader for tests; defaults to `surface-presence.ts` `hasReadingSurface`. */
  hasReadingSurface?: (sessionKey: string) => boolean;
};

export type VisibleIndexMessageDecision = {
  role: string | undefined;
  /** Raw text after forged-marker neutralization (used to tell completely empty writes from hidden ones). */
  rawText: string;
  /** Text the person would actually see in the chat, or `""` when nothing is visible. */
  visibleText: string;
  /** True when the row has nothing visible for the person (must not bump unread or overwrite previews). */
  hidden: boolean;
  /**
   * Unread state to pass to `sessionIndexOnMessage`:
   * - `true`: eligible unwatched operator chat received visible assistant text;
   * - `false`: eligible watched operator chat received visible assistant text;
   * - `undefined`: do not alter unread state.
   */
  unread: boolean | undefined;
  hiddenReason?: VisibleMessageHiddenReason;
};

function hiddenDecision(
  role: string | undefined,
  rawText: string,
  hiddenReason: VisibleMessageHiddenReason,
): VisibleIndexMessageDecision {
  return {
    role,
    rawText,
    visibleText: "",
    hidden: true,
    unread: undefined,
    hiddenReason,
  };
}

/** True when `content` holds a `ui_show` tool call (a card shown to the operator). */
export function hasUiShowToolCall(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  for (const block of content) {
    const record = asRecord(block);
    if (!record || typeof record.type !== "string" || !TOOL_CALL_BLOCK_TYPES.has(record.type.toLowerCase())) {
      continue;
    }
    const name = typeof record.name === "string" ? record.name.trim().replace(/^oc_/, "") : "";
    if (name === UI_SHOW_TOOL_NAME) {
      return true;
    }
  }
  return false;
}

/**
 * Decide whether a transcript or appended message produces text or a card the
 * person would actually see in the chat, what preview text it yields, and
 * whether it should update unread state.
 */
export function evaluateVisibleIndexMessage(params: VisibleIndexMessageInput): VisibleIndexMessageDecision {
  const record = asRecord(params.message);
  const role = typeof record?.role === "string" ? record.role : undefined;
  const normalizedRole = role?.trim().toLowerCase() ?? "";
  const rawCandidate =
    typeof params.textOverride === "string" ? params.textOverride : extractTranscriptMessageText(record?.content);
  const rawText = previewTextWithoutForgedMarkers(params.message, rawCandidate);

  if (normalizedRole === "system") {
    return hiddenDecision(role, rawText, "system_role");
  }
  if (TOOL_ROLES.has(normalizedRole)) {
    return hiddenDecision(role, rawText, "tool_role");
  }
  const provenance = normalizeInputProvenance(record?.provenance);
  if (provenance?.kind === "internal_system") {
    return hiddenDecision(role, rawText, "internal_system");
  }
  if (isTypedSystemEntry(params.message)) {
    return hiddenDecision(role, rawText, "typed_system");
  }
  if (isAssistantMessageHidden(params.message)) {
    return hiddenDecision(role, rawText, "assistant_hidden");
  }
  if (provenance?.kind === "remote_peer" && provenance.remoteAuthor?.kind === "notice") {
    return hiddenDecision(role, rawText, "remote_notice");
  }
  if (normalizedRole === "user" && provenance?.kind === "inter_session" && rawText.trim() === A2A_ANNOUNCE_STEP_TEXT) {
    return hiddenDecision(role, rawText, "a2a_announce_nudge");
  }

  const hasVisibleCard = normalizedRole === "assistant" && hasUiShowToolCall(record?.content);
  if (!rawText.trim() && !hasVisibleCard) {
    return hiddenDecision(role, rawText, "empty");
  }
  if (rawText.trim() && isSyntheticRuntimePreviewText(rawText) && !hasVisibleCard) {
    return hiddenDecision(role, rawText, "synthetic_marker");
  }

  // Team-chat records follow the chat's effective `team_chat_display` setting:
  // only `hide` suppresses unread and previews; `compact` counts like `show`.
  if (isTeamChatDisplayMessage(params.message, rawText)) {
    const mode = params.resolveTeamChatDisplay ? params.resolveTeamChatDisplay() : DEFAULT_TEAM_CHAT_DISPLAY;
    if (mode === "hide") {
      return hiddenDecision(role, rawText, "team_chat_hidden");
    }
  }

  const displayRawText =
    normalizedRole === "user" ? stripLargeTranscriptReferenceFromText(params.message, rawText) : rawText;
  const visibleText = displayRawText.trim() ? extractVisibleTextForRole(displayRawText, role) : "";
  if (!visibleText && !hasVisibleCard) {
    const isSilent = normalizedRole === "assistant" && isSilentAfterMarkers(rawText);
    return hiddenDecision(role, rawText, isSilent ? "silent_token" : "empty");
  }

  const reading = params.hasReadingSurface ?? defaultHasReadingSurface;
  const unread =
    normalizedRole === "assistant" && isUnreadEligibleSession({ sessionKey: params.sessionKey })
      ? !reading(params.sessionKey)
      : undefined;

  return {
    role,
    rawText,
    visibleText,
    hidden: false,
    unread,
  };
}

function isSilentAfterMarkers(rawText: string): boolean {
  const stripped = stripHtmlCommentsOutsideCode(
    stripStandaloneOcLines(
      stripProgressNoteLines(
        stripSayTagsOutsideCode(
          stripInlineDirectiveTagsForDisplay(stripReasoningTagsFromText(stripAssistantTransportWrappers(rawText))).text,
        ),
      ),
    ),
  ).trim();
  return (
    stripped.length > 0 && (isSilentControlToken(stripped) || stripSilentToken(stripped, SILENT_REPLY_TOKEN) === "")
  );
}
