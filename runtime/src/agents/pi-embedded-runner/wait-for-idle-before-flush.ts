import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { resolveSessionsYieldAbortSettleTimeoutMs } from "./run/sessions-yield-abort-settle.js";

type IdleAwareAgent = {
  waitForIdle?: (() => Promise<void>) | undefined;
};

type ToolResultFlushManager = {
  flushPendingToolResults?: (() => void) | undefined;
  clearPendingToolResults?: (() => void) | undefined;
};

export const DEFAULT_WAIT_FOR_IDLE_TIMEOUT_MS = 30_000;

/**
 * How long an attempt's teardown waits for pi's loop to go idle before it
 * clears the tool calls still pending; undefined is the full idle bound.
 *
 * A run that ended on its own waits the full bound, so a tool still settling
 * behind an auto-retry lands its real result. A stopped run (Stop, a manager's
 * stop, a shutdown; not a timeout) waits only the settle bound a yield has:
 * its loop goes idle at once unless a tool ignores the stop, and waiting out
 * such a tool (a `process` poll sleeping to its timeout) held the session's
 * lane, and so its chat's "running", for 30 s after the stop (arc live test on
 * mai, 2026-11-10). The tool's late result is not written: the session is
 * disposed right after.
 */
export function resolveTeardownIdleWaitMs(params: {
  yieldDetected: boolean;
  yieldSettleTimeoutMs?: number;
  stopped: boolean;
}): number | undefined {
  if (params.yieldDetected) {
    return resolveSessionsYieldAbortSettleTimeoutMs(params.yieldSettleTimeoutMs);
  }
  return params.stopped ? resolveSessionsYieldAbortSettleTimeoutMs() : undefined;
}

async function waitForAgentIdleBestEffort(
  agent: IdleAwareAgent | null | undefined,
  timeoutMs: number,
): Promise<boolean> {
  const waitForIdle = agent?.waitForIdle;
  if (typeof waitForIdle !== "function") {
    return false;
  }

  try {
    // Stop waiting only: waitForIdle takes no signal.
    await withTimeout(() => waitForIdle.call(agent), { timeoutMs, label: "agent idle wait" });
    return false;
  } catch (error) {
    // The deadline is the answer; any other failure is best-effort during cleanup.
    return TimeoutError.is(error);
  }
}

export async function flushPendingToolResultsAfterIdle(opts: {
  agent: IdleAwareAgent | null | undefined;
  sessionManager: ToolResultFlushManager | null | undefined;
  timeoutMs?: number;
  clearPendingOnTimeout?: boolean;
}): Promise<void> {
  const timedOut = await waitForAgentIdleBestEffort(opts.agent, opts.timeoutMs ?? DEFAULT_WAIT_FOR_IDLE_TIMEOUT_MS);
  if (timedOut && opts.clearPendingOnTimeout && opts.sessionManager?.clearPendingToolResults) {
    opts.sessionManager.clearPendingToolResults();
    return;
  }
  opts.sessionManager?.flushPendingToolResults?.();
}
