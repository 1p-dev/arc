import { withTimeout } from "../../../infra/timeout.js";
import { log } from "../logger.js";

/**
 * How long a sessions_yield stop waits for the session's own abort to settle
 * before the run moves on. The abort normally settles at once; the bound exists
 * so a hung abort cannot deadlock the whole run.
 */
const SESSIONS_YIELD_ABORT_SETTLE_TIMEOUT_MS = process.env.PLAYER_ONE_TEST_FAST === "1" ? 250 : 2_000;
const MIN_SESSIONS_YIELD_ABORT_SETTLE_TIMEOUT_MS = 25;

/** The settle budget: the caller's own, else the default, never under the floor. */
export function resolveSessionsYieldAbortSettleTimeoutMs(timeoutMs?: number): number {
  return Math.max(MIN_SESSIONS_YIELD_ABORT_SETTLE_TIMEOUT_MS, timeoutMs ?? SESSIONS_YIELD_ABORT_SETTLE_TIMEOUT_MS);
}

/**
 * Wait for a sessions_yield abort to settle, within its budget. A failure or a
 * hang is logged, never thrown: the yield already ended the turn cleanly.
 */
export async function waitForSessionsYieldAbortSettle(params: {
  settlePromise: Promise<void> | null;
  runId: string;
  sessionId: string;
  timeoutMs?: number;
}): Promise<void> {
  const settle = params.settlePromise;
  if (!settle) {
    return;
  }
  const timeoutMs = resolveSessionsYieldAbortSettleTimeoutMs(params.timeoutMs);
  let deadline: AbortSignal | undefined;
  try {
    await withTimeout(
      (signal) => {
        deadline = signal;
        return settle;
      },
      { timeoutMs, label: "sessions_yield abort settle" },
    );
  } catch (err) {
    if (deadline?.aborted && err === deadline.reason) {
      log.warn(
        `sessions_yield abort settle timed out: runId=${params.runId} sessionId=${params.sessionId} timeoutMs=${timeoutMs}`,
      );
      return;
    }
    log.warn(
      `sessions_yield abort settle failed: runId=${params.runId} sessionId=${params.sessionId} err=${String(err)}`,
    );
  }
}
