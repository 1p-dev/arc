import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { readAbortReason } from "../abort-reason.js";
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
 * Every run waits the full bound, so a tool still settling lands its real
 * result, except two. A yield waits its own settle bound. A run its manager
 * stopped (`manager_stop`) waits the same short bound: waiting out a tool
 * that ignores the stop (a `process` poll sleeping to its timeout) held the
 * stopped session's lane for 30 s (arc live test on mai, 2026-11-10), and a
 * manager stopping a branch wants the branch quiet.
 *
 * The operator's Stop and every other abort keep the full wait. A tool that
 * ignores the stop may still finish its work, a channel send landing 3 s
 * later, and clearing its call would leave the next turn a missing result for
 * a send that happened, inviting a second one (arc lane E review). The late
 * result of a manager-stopped run is not written: the session is disposed
 * right after.
 */
export function resolveTeardownIdleWaitMs(params: {
  yieldDetected: boolean;
  yieldSettleTimeoutMs?: number;
  /** The run's own facts, as the attempt holds them when its prompt ends. */
  run?: { aborted: boolean; timedOut: boolean; abortSignalReason: unknown };
}): number | undefined {
  if (params.yieldDetected) {
    return resolveSessionsYieldAbortSettleTimeoutMs(params.yieldSettleTimeoutMs);
  }
  const run = params.run;
  const stoppedByManager =
    run !== undefined && run.aborted && !run.timedOut && readAbortReason(run.abortSignalReason) === "manager_stop";
  return stoppedByManager ? resolveSessionsYieldAbortSettleTimeoutMs() : undefined;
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
