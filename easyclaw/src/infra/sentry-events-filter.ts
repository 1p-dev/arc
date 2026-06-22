import { LEGACY_SENTRY_TOKEN, SENTRY_TOKEN } from "../auto-reply/tokens.js";

// Build a dynamic prompt for cron events by embedding the actual event content.
// This ensures the model sees the reminder text directly instead of relying on
// "shown in the system messages above" which may not be visible in context.
export function buildCronEventPrompt(
  pendingEvents: string[],
  opts?: {
    deliverToUser?: boolean;
  },
): string {
  const deliverToUser = opts?.deliverToUser ?? true;
  const eventText = pendingEvents.join("\n").trim();
  if (!eventText) {
    if (!deliverToUser) {
      return (
        "A scheduled cron event was triggered, but no event content was found. " +
        `Handle this internally and reply ${SENTRY_TOKEN} when nothing needs user-facing follow-up.`
      );
    }
    return (
      "A scheduled cron event was triggered, but no event content was found. " +
      `Reply ${SENTRY_TOKEN}.`
    );
  }
  if (!deliverToUser) {
    return (
      "A scheduled reminder has been triggered. The reminder content is:\n\n" +
      eventText +
      "\n\nHandle this reminder internally. Do not relay it to the user unless explicitly requested."
    );
  }
  return (
    "A scheduled reminder has been triggered. The reminder content is:\n\n" +
    eventText +
    "\n\nPlease relay this reminder to the user in a helpful and friendly way."
  );
}

export function buildExecEventPrompt(opts?: { deliverToUser?: boolean }): string {
  const deliverToUser = opts?.deliverToUser ?? true;
  if (!deliverToUser) {
    return (
      "An async command you ran earlier has completed. The result is shown in the system messages above. " +
      "Handle the result internally. Do not relay it to the user unless explicitly requested."
    );
  }
  return (
    "An async command you ran earlier has completed. The result is shown in the system messages above. " +
    "Please relay the command output to the user in a helpful way. If the command succeeded, share the relevant output. " +
    "If it failed, explain what went wrong."
  );
}

// Ack token prefixes accepted on input. The new canonical token plus the legacy
// "HEARTBEAT_OK" token, lowercased for case-insensitive prefix matching.
const SENTRY_OK_PREFIXES = [SENTRY_TOKEN.toLowerCase(), LEGACY_SENTRY_TOKEN.toLowerCase()];

// Detect Sentry-specific noise so cron reminders don't trigger on non-reminder events.
function isSentryAckEvent(evt: string): boolean {
  const trimmed = evt.trim();
  if (!trimmed) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  const prefix = SENTRY_OK_PREFIXES.find((candidate) => lower.startsWith(candidate));
  if (!prefix) {
    return false;
  }
  const suffix = lower.slice(prefix.length);
  if (suffix.length === 0) {
    return true;
  }
  return !/[a-z0-9_]/.test(suffix[0]);
}

function isSentryNoiseEvent(evt: string): boolean {
  const lower = evt.trim().toLowerCase();
  if (!lower) {
    return false;
  }
  return (
    isSentryAckEvent(lower) ||
    // Match both the new "sentry poll/wake" wording and the legacy
    // "heartbeat poll/wake" wording so older queued events stay filtered.
    lower.includes("sentry poll") ||
    lower.includes("sentry wake") ||
    lower.includes("heartbeat poll") ||
    lower.includes("heartbeat wake")
  );
}

export function isExecCompletionEvent(evt: string): boolean {
  return evt.toLowerCase().includes("exec finished");
}

// Returns true when a system event should be treated as real cron reminder content.
export function isCronSystemEvent(evt: string) {
  if (!evt.trim()) {
    return false;
  }
  return !isSentryNoiseEvent(evt) && !isExecCompletionEvent(evt);
}
