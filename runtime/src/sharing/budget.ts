/**
 * What a share chat lets its members cost (private-repo/1p/plans/shared-documents/ D9, Q11;
 * security review finding 9). Two pure deciders over the chat's one
 * `share_chat_budget` row; the reservations that read and write it in one
 * immediate transaction are `files/budget-store.ts`.
 *
 * A remote-started turn (an Always wake) is at most one a minute per chat and
 * at most the chat's daily limit (100 unless the operator set another; null is
 * none) in a rolling 24-hour window that opens at its first counted start. A
 * refusal writes nothing. Wake now is the operator's own press and counts
 * against neither (Q11).
 *
 * An injection (a member's words or a send steered into a turn already
 * running) is at most one a minute per chat and five per run per sender; the
 * rest are appended for the next boundary and counted on the wake card, so a
 * member never decides how long a turn runs.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const SHARE_REMOTE_TURN_MIN_GAP_MS = MINUTE_MS;
export const SHARE_DAY_WINDOW_MS = DAY_MS;
export const SHARE_DEFAULT_DAILY_WAKE_LIMIT = 100;
export const SHARE_INJECTION_MIN_GAP_MS = MINUTE_MS;
export const SHARE_INJECTIONS_PER_RUN_PER_SENDER = 5;

/** What a chat's daily wake limit may be, said to whoever asked for something else. */
export const SHARE_DAILY_WAKE_LIMIT_RULE = "The daily wake limit is a whole number of at least 1, or none.";

/**
 * A chat's daily wake limit: null for none, or a positive safe integer. Read
 * by every caller before a limit is classified or stored (code review AG-1,
 * AG-3): SQLite binds NaN as NULL, which is no limit, and a fraction as REAL.
 */
export function isShareDailyWakeLimit(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1);
}

/** The budget row's counters, as `files/budget-store.ts` reads them. */
export type ShareChatBudget = {
  lastRemoteStartAt: number | null;
  dayWindowStartedAt: number | null;
  dayCount: number;
  /** Null: no daily limit. */
  dayLimit: number | null;
  lastInjectionAt: number | null;
  injectionRunId: string | null;
  /** Sender key to injections in `injectionRunId`. */
  injectionCounts: Readonly<Record<string, number>>;
};

export const EMPTY_SHARE_CHAT_BUDGET: ShareChatBudget = {
  lastRemoteStartAt: null,
  dayWindowStartedAt: null,
  dayCount: 0,
  dayLimit: SHARE_DEFAULT_DAILY_WAKE_LIMIT,
  lastInjectionAt: null,
  injectionRunId: null,
  injectionCounts: {},
};

export type ShareRemoteTurnDecision =
  | { verdict: "start"; next: Pick<ShareChatBudget, "lastRemoteStartAt" | "dayWindowStartedAt" | "dayCount"> }
  | { verdict: "later"; dueAt: number }
  | { verdict: "spent"; resetsAt: number };

function finite(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

/** The day window as it stands at `now`: rolled over when 24 hours have passed since it opened. */
export function currentShareDayWindow(
  budget: Pick<ShareChatBudget, "dayWindowStartedAt" | "dayCount">,
  now: number,
): { startedAt: number | null; count: number } {
  if (!finite(budget.dayWindowStartedAt) || now - budget.dayWindowStartedAt >= DAY_MS) {
    return { startedAt: null, count: 0 };
  }
  return { startedAt: budget.dayWindowStartedAt, count: budget.dayCount };
}

/** May a member's arrival start a turn in this chat now? */
export function decideShareRemoteTurn(budget: ShareChatBudget, now: number): ShareRemoteTurnDecision {
  const window = currentShareDayWindow(budget, now);
  if (budget.dayLimit !== null && window.count >= budget.dayLimit && window.startedAt !== null) {
    return { verdict: "spent", resetsAt: window.startedAt + DAY_MS };
  }
  if (finite(budget.lastRemoteStartAt) && now - budget.lastRemoteStartAt < SHARE_REMOTE_TURN_MIN_GAP_MS) {
    return { verdict: "later", dueAt: budget.lastRemoteStartAt + SHARE_REMOTE_TURN_MIN_GAP_MS };
  }
  return {
    verdict: "start",
    next: { lastRemoteStartAt: now, dayWindowStartedAt: window.startedAt ?? now, dayCount: window.count + 1 },
  };
}

export type ShareInjectionDecision =
  | {
      verdict: "steer";
      next: Pick<ShareChatBudget, "lastInjectionAt" | "injectionRunId" | "injectionCounts">;
    }
  | { verdict: "append" };

/** The run id a reservation without one is counted under. */
const UNKNOWN_RUN = "unknown-run";

/** May one more arrival from this sender be steered into the running turn? */
export function decideShareInjection(
  budget: ShareChatBudget,
  params: { runId?: string; senderKey: string; now: number },
): ShareInjectionDecision {
  if (finite(budget.lastInjectionAt) && params.now - budget.lastInjectionAt < SHARE_INJECTION_MIN_GAP_MS) {
    return { verdict: "append" };
  }
  const runId = params.runId?.trim() || UNKNOWN_RUN;
  const counts = budget.injectionRunId === runId ? budget.injectionCounts : {};
  const used = counts[params.senderKey] ?? 0;
  if (used >= SHARE_INJECTIONS_PER_RUN_PER_SENDER) {
    return { verdict: "append" };
  }
  return {
    verdict: "steer",
    next: {
      lastInjectionAt: params.now,
      injectionRunId: runId,
      injectionCounts: { ...counts, [params.senderKey]: used + 1 },
    },
  };
}
