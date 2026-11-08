/**
 * Whether this browser hides the decision-model notice. Two ways, both kept in
 * localStorage:
 *
 * - Closed: the close button hides it on this device for good.
 * - Snoozed: starting the setup chat hides it for two weeks, time enough to get
 *   a key, and it comes back after that if there is still no decision model.
 *
 * Best effort, as the upgrade notice's dismissal is: storage that throws reads
 * as "not hidden", and a write that fails still hides it for the visit.
 */
export const DECISION_MODEL_NOTICE_DISMISSED_KEY = "player-one:decision-model-notice:dismissed";
export const DECISION_MODEL_NOTICE_SNOOZED_UNTIL_KEY = "player-one:decision-model-notice:snoozed-until";
export const DECISION_MODEL_NOTICE_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* not remembered past this visit */
  }
}

/** True while this browser hides the notice: closed for good, or snoozed until later than `now`. */
export function readDecisionModelNoticeHidden(now: number): boolean {
  if (read(DECISION_MODEL_NOTICE_DISMISSED_KEY) === "1") return true;
  const until = Number(read(DECISION_MODEL_NOTICE_SNOOZED_UNTIL_KEY));
  return Number.isFinite(until) && until > now;
}

/** The close button: hidden on this device for good. */
export function writeDecisionModelNoticeDismissed(): void {
  write(DECISION_MODEL_NOTICE_DISMISSED_KEY, "1");
}

/** The setup chat was started: hidden for two weeks from `now`. */
export function writeDecisionModelNoticeSnoozed(now: number): void {
  write(DECISION_MODEL_NOTICE_SNOOZED_UNTIL_KEY, String(now + DECISION_MODEL_NOTICE_SNOOZE_MS));
}
