/**
 * Pure helpers, defaults, validation, and turn-context formatting for live
 * questions held in the chat before entering the unified inbox.
 *
 * Kept as a leaf module (no store or registry imports) so both `store.ts`,
 * `registry.ts`, `open-questions.ts`, and gateway config handlers share one
 * source of truth without circular dependencies.
 */

export const DEFAULT_INBOX_HOLD_MINUTES = 10;
export const DEFAULT_INBOX_HOLD_MAX_MINUTES = 60;
export const MIN_INBOX_HOLD_MINUTES = 1;
export const MAX_INBOX_HOLD_MINUTES = 1_440;

const MINUTE_MS = 60_000;
const MAX_REMINDER_ITEMS = 5;
const MAX_REMINDER_TITLE_CHARS = 160;

export type InboxHoldSettings = {
  readonly inboxHoldMinutes: number;
  readonly inboxHoldMaxMinutes: number;
};

export type InboxHoldSettingsValidation =
  | { readonly ok: true; readonly value: InboxHoldSettings }
  | { readonly ok: false; readonly error: string; readonly message: string };

/**
 * Clamp persisted or defaulted hold settings into valid bounds.
 * Used when reading stored values from SQLite so null or legacy rows always
 * resolve cleanly to sensible defaults.
 */
export function normalizeStoredInboxHoldSettings(raw?: {
  inboxHoldMinutes?: number | null;
  inboxHoldMaxMinutes?: number | null;
}): InboxHoldSettings {
  const holdRaw =
    typeof raw?.inboxHoldMinutes === "number" && Number.isFinite(raw.inboxHoldMinutes)
      ? Math.round(raw.inboxHoldMinutes)
      : DEFAULT_INBOX_HOLD_MINUTES;
  const hold = Math.max(MIN_INBOX_HOLD_MINUTES, Math.min(MAX_INBOX_HOLD_MINUTES, holdRaw));
  const maxRaw =
    typeof raw?.inboxHoldMaxMinutes === "number" && Number.isFinite(raw.inboxHoldMaxMinutes)
      ? Math.round(raw.inboxHoldMaxMinutes)
      : DEFAULT_INBOX_HOLD_MAX_MINUTES;
  const max = Math.max(hold, Math.min(MAX_INBOX_HOLD_MINUTES, maxRaw));
  return {
    inboxHoldMinutes: hold,
    inboxHoldMaxMinutes: max,
  };
}

/**
 * Strictly validate an operator config update to `inboxHoldMinutes` /
 * `inboxHoldMaxMinutes`, merged against existing settings when one field is omitted.
 */
export function validateInboxHoldSettingsUpdate(
  input: { inboxHoldMinutes?: unknown; inboxHoldMaxMinutes?: unknown },
  existing: InboxHoldSettings,
): InboxHoldSettingsValidation {
  let nextHold = existing.inboxHoldMinutes;
  let nextMax = existing.inboxHoldMaxMinutes;

  if (input.inboxHoldMinutes !== undefined) {
    if (
      typeof input.inboxHoldMinutes !== "number" ||
      !Number.isInteger(input.inboxHoldMinutes) ||
      input.inboxHoldMinutes < MIN_INBOX_HOLD_MINUTES ||
      input.inboxHoldMinutes > MAX_INBOX_HOLD_MINUTES
    ) {
      return {
        ok: false,
        error: "invalid_config",
        message: `inboxHoldMinutes must be an integer between ${MIN_INBOX_HOLD_MINUTES} and ${MAX_INBOX_HOLD_MINUTES}.`,
      };
    }
    nextHold = input.inboxHoldMinutes;
  }

  if (input.inboxHoldMaxMinutes !== undefined) {
    if (
      typeof input.inboxHoldMaxMinutes !== "number" ||
      !Number.isInteger(input.inboxHoldMaxMinutes) ||
      input.inboxHoldMaxMinutes < MIN_INBOX_HOLD_MINUTES ||
      input.inboxHoldMaxMinutes > MAX_INBOX_HOLD_MINUTES
    ) {
      return {
        ok: false,
        error: "invalid_config",
        message: `inboxHoldMaxMinutes must be an integer between ${MIN_INBOX_HOLD_MINUTES} and ${MAX_INBOX_HOLD_MINUTES}.`,
      };
    }
    nextMax = input.inboxHoldMaxMinutes;
  }

  if (nextMax < nextHold) {
    return {
      ok: false,
      error: "invalid_config",
      message: "inboxHoldMaxMinutes must be greater than or equal to inboxHoldMinutes.",
    };
  }

  return {
    ok: true,
    value: {
      inboxHoldMinutes: nextHold,
      inboxHoldMaxMinutes: nextMax,
    },
  };
}

/**
 * Compute the initial release timestamp (`heldUntil`) for a newly filed held question.
 * Respects `inboxHoldMinutes`, caps at `inboxHoldMaxMinutes` from creation, and never
 * schedules release past an earlier explicit question deadline.
 */
export function computeInitialHeldUntil(
  createdAtMs: number,
  settings: InboxHoldSettings,
  deadlineIso?: string | null,
): string {
  const effectiveHoldMs = Math.min(settings.inboxHoldMinutes, settings.inboxHoldMaxMinutes) * MINUTE_MS;
  let releaseMs = createdAtMs + effectiveHoldMs;
  if (deadlineIso) {
    const deadlineMs = Date.parse(deadlineIso);
    if (Number.isFinite(deadlineMs) && deadlineMs < releaseMs) {
      releaseMs = deadlineMs;
    }
  }
  return new Date(releaseMs).toISOString();
}

function boundedTitle(text: string): string {
  const compact = text.trim().replace(/\s+/g, " ");
  return compact.length > MAX_REMINDER_TITLE_CHARS ? `${compact.slice(0, MAX_REMINDER_TITLE_CHARS - 1)}…` : compact;
}

/**
 * Format the per-turn trailing reminder listing this chat's own currently held
 * live questions. Bounded so prompt size stays small.
 */
export function formatHeldOperatorQuestionsSection(
  held: readonly { readonly id: string; readonly question: string }[],
): string {
  if (held.length === 0) {
    return "";
  }
  const shown = held.slice(0, MAX_REMINDER_ITEMS);
  const lines = shown.map((item, idx) => `${idx + 1}. ${item.id}: "${boundedTitle(item.question)}"`);
  const extra = held.length - shown.length;
  if (extra > 0) {
    lines.push(`(+${extra} more; use questions with action "list" to see all.)`);
  }
  return [
    "## Open held questions from this chat",
    "Asked live and hidden from the inbox while waiting for a reply here:",
    ...lines,
    'If the operator\'s reply in this chat answers one, settle it with questions (action: "answered_here", requestId, answer) using their words. If you cannot tell which question a reply answers, ask them instead of guessing.',
  ].join("\n");
}
