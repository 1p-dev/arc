/**
 * Whether a filed decision is still open (not decided yet), by its status: the one place the rule lives (A-1126-12,
 * 26 Nov 2026). The feed stamps each decision it answers with `open`, filters by it when asked, and the live arc's
 * Decisions page reads the stamp; it keeps no copy of the rule.
 *
 * A status is a lower-case phrase (`parse.ts`); it counts as open by the whole phrase or by its first word, so
 * "proposed, day 2" is open as "proposed" is.
 */

const OPEN_DECISION_STATUSES: ReadonlySet<string> = new Set([
  "open",
  "proposed",
  "pending",
  "draft",
  "undecided",
  "not decided",
  "under discussion",
  "in discussion",
]);

/** A status phrase's first word ("proposed" of "proposed, day 2"). */
function firstWord(status: string): string {
  return /^[a-z]+/.exec(status)?.[0] ?? "";
}

export function isOpenDecision(status: string | null): boolean {
  if (!status) {
    return false;
  }
  return OPEN_DECISION_STATUSES.has(status) || OPEN_DECISION_STATUSES.has(firstWord(status));
}
