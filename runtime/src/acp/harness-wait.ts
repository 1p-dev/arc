import type { SessionAcpMeta, SessionAcpWaiting } from "../config/sessions/types.js";

/**
 * The record of a harness session that waits for an account to reset
 * (private-repo, `1p/tasks/arc-harness-models-routed-through-arc-fall-over-at-a-limit.md`):
 * every account the harness may use is resting, so its turn was cut off, and
 * the first reset is the earliest it can carry on.
 *
 * It is one record with two owners and one place, the session row's `acp.waiting`
 * (`SessionAcpWaiting`, `config/sessions/types.ts`). The pool lane writes it,
 * through `AcpSessionManager.recordWait`, when a turn meets a limit that every
 * account of the harness's pool shares. The heartbeat reads it
 * (`gateway/harness-heartbeat.ts`) and sends the continue turn once `until` has
 * passed. The next state write, which is the next turn starting, drops it.
 */

/** A waiting session, with its key, as a reader sees it. */
export type HarnessWait = SessionAcpWaiting & { sessionKey: string };

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The session's wait, or undefined when it has none or the record is not whole. */
export function harnessWaitOf(
  sessionKey: string,
  meta: Pick<SessionAcpMeta, "waiting"> | undefined,
): HarnessWait | undefined {
  const waiting = meta?.waiting;
  if (!waiting || !isTime(waiting.until) || !isTime(waiting.since)) {
    return undefined;
  }
  return { sessionKey, until: waiting.until, since: waiting.since, reason: waiting.reason };
}

/** The record for a turn that met the limit at `now`, to wait until `until`. */
export function buildHarnessWait(params: { until: number; now: number }): SessionAcpWaiting {
  return { until: params.until, since: params.now, reason: "all-accounts-resting" };
}

/** Has the reset the session waited for come? */
export function harnessWaitIsOver(wait: Pick<SessionAcpWaiting, "until">, now: number): boolean {
  return wait.until <= now;
}
