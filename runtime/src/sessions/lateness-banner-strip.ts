/**
 * Strip runtime-authored lateness banners from preview text on read without
 * changing what is stored in transcripts or `session_index`, and without
 * changing what the agent receives.
 *
 * Kept as a zero-dependency leaf so `gateway/server-methods/session-index.ts`
 * and `gateway/session-utils.fs.ts` can both call it without creating import
 * cycles or pulling database/agent modules into callers.
 *
 * The exact shapes match `agents/session-input/queued-message-lateness.ts` and
 * `agents/session-input/timer-callback-lateness.ts`.
 */

const ISO_UTC_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/;
const AGE_LABEL_RE = /\d+ (?:s|min)|\d+ h(?: \d+ min)?/;

const DELAYED_QUEUED_MESSAGE_LINE =
  `\\[Delayed queued message: sent ${ISO_UTC_RE.source} \\((?:${AGE_LABEL_RE.source}) ago\\); ` +
  `(?:crossed|no) gateway restart(?:; superseded by ${ISO_UTC_RE.source} message)?\\. ` +
  `Verify it is still current before acting\\.\\]`;

const LATE_TIMER_CALLBACK_LINE =
  `\\[Late timer callback: due at ${ISO_UTC_RE.source}, delivered \\d+ min late\\.` +
  `(?: The scheduler fired it \\d+ min late, at ${ISO_UTC_RE.source}, and it then waited \\d+ min for this chat\\.` +
  `| It fired on time and waited \\d+ min for this chat's turn to end\\.)?` +
  `(?: The load governor had deferred it \\([^)\\r\\n]+\\)\\.)?\\]`;

const EARLIER_MESSAGE_WAITING_LINE =
  `\\[Earlier message waiting: (?:1 earlier message from this sender \\(sent ${ISO_UTC_RE.source}\\) was still waiting when this one was passed on\\. If you haven't had it yet, it comes separately` +
  `|\\d+ earlier messages from this sender \\(the oldest sent ${ISO_UTC_RE.source}\\) were still waiting when this one was passed on\\. Any you haven't had yet come separately)\\.\\]`;
const EARLIER_MESSAGE_WAITING_PREFIX_RE = new RegExp(`^${EARLIER_MESSAGE_WAITING_LINE}(?:\\r?\\n)+`);

const DELAYED_QUEUED_MESSAGE_PREFIX_RE = new RegExp(`^${DELAYED_QUEUED_MESSAGE_LINE}(?:\\r?\\n)+`);
const DELAYED_QUEUED_MESSAGE_EXACT_RE = new RegExp(`^${DELAYED_QUEUED_MESSAGE_LINE}(?:(?:\\r?\\n)+|$)`);
const LATE_TIMER_CALLBACK_PREFIX_RE = new RegExp(`^${LATE_TIMER_CALLBACK_LINE}(?:\\r?\\n)+`);
const LATE_TIMER_CALLBACK_EXACT_RE = new RegExp(`^${LATE_TIMER_CALLBACK_LINE}(?:(?:\\r?\\n)+|$)`);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Strip a leading `[Delayed queued message: ...]` banner emitted by
 * `applyQueuedMessageLateness`.
 *
 * When `allowEmptyRemainder` is false (shape-only reads where no provenance was
 * recorded), a standalone pasted banner with no message body after it is left
 * alone so a person pasting the line keeps their text.
 */
export function stripDelayedQueuedMessageBanner(text: string, opts?: { allowEmptyRemainder?: boolean }): string {
  const waiting = EARLIER_MESSAGE_WAITING_PREFIX_RE.exec(text);
  if (waiting) {
    const rest = stripDelayedQueuedMessageBanner(text.slice(waiting[0].length), opts);
    return !opts?.allowEmptyRemainder && !rest.trim() ? text : rest;
  }
  if (!text.startsWith("[Delayed queued message: sent ")) {
    return text;
  }
  const pattern = opts?.allowEmptyRemainder ? DELAYED_QUEUED_MESSAGE_EXACT_RE : DELAYED_QUEUED_MESSAGE_PREFIX_RE;
  const match = pattern.exec(text);
  if (!match) {
    return text;
  }
  const remainder = text.slice(match[0].length);
  if (!opts?.allowEmptyRemainder && !remainder.trim()) {
    return text;
  }
  return remainder;
}

/**
 * Strip a leading `[Late timer callback: ...]` banner emitted by
 * `applyTimerCallbackLateness`.
 */
export function stripLateTimerCallbackBanner(text: string, opts?: { allowEmptyRemainder?: boolean }): string {
  if (!text.startsWith("[Late timer callback: due at ")) {
    return text;
  }
  const pattern = opts?.allowEmptyRemainder ? LATE_TIMER_CALLBACK_EXACT_RE : LATE_TIMER_CALLBACK_PREFIX_RE;
  const match = pattern.exec(text);
  if (!match) {
    return text;
  }
  const remainder = text.slice(match[0].length);
  if (!opts?.allowEmptyRemainder && !remainder.trim()) {
    return text;
  }
  return remainder;
}

/**
 * Strip either runtime lateness banner by exact shape at the very start of
 * `text`. Used on `session_index` wire reads, which store no message
 * provenance.
 */
export function stripRuntimeLatenessBanner(text: string): string {
  if (!text) {
    return text;
  }
  const withoutQueued = stripDelayedQueuedMessageBanner(text);
  if (withoutQueued !== text) {
    return withoutQueued;
  }
  return stripLateTimerCallbackBanner(text);
}

function hasDelayedQueuedMessageProvenance(message: unknown): boolean {
  const record = asRecord(message);
  if (!record || record.role !== "user") {
    return false;
  }
  const provenance = asRecord(record.provenance);
  if (provenance?.kind === "internal_system" && provenance.sourceTool === "tools_load") {
    return false;
  }
  if (provenance?.kind === "inter_session") {
    return true;
  }
  const teamChat = asRecord(record.teamChat);
  return teamChat?.direction === "incoming";
}

function hasLateTimerCallbackProvenance(message: unknown): boolean {
  const record = asRecord(message);
  if (!record) {
    return false;
  }
  const systemEntry = asRecord(record.playerOneSystem);
  if (systemEntry?.type === "timer-callback") {
    return true;
  }
  const provenance = asRecord(record.provenance);
  return provenance?.kind === "internal_system" && provenance.sourceTool === "timer-callback";
}

/**
 * Strip a runtime lateness banner from transcript message text ONLY when the
 * stored transcript record proves the runtime could have emitted it:
 * - delayed queued message: `provenance.kind === "inter_session"` (excluding
 *   `tools_load` continuations) or `teamChat.direction === "incoming"`;
 * - late timer callback: `playerOneSystem.type === "timer-callback"` or
 *   `provenance.kind === "internal_system"` with `sourceTool === "timer-callback"`.
 *
 * A person who types or pastes the exact banner line in an ordinary message has
 * none of those marks and keeps their text untouched.
 */
export function stripTranscriptMessageLatenessBanner(message: unknown, text: string): string {
  if (!text) {
    return text;
  }
  if (hasDelayedQueuedMessageProvenance(message)) {
    return stripDelayedQueuedMessageBanner(text, { allowEmptyRemainder: true });
  }
  if (hasLateTimerCallbackProvenance(message)) {
    return stripLateTimerCallbackBanner(text, { allowEmptyRemainder: true });
  }
  return text;
}
