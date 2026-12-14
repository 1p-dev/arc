/**
 * Marks an own-process harness session done-idle after a clean turn end when the
 * agent has a machine `seat` configured and no wait is set (T-1213 Part 2), so
 * its adapter process (`agy acp`, `codex`, ...) ends within
 * `acp.runtime.doneProcessIdleSeconds` (default 30 s, 0 disables) and frees its
 * machine seat while keeping the session resumable.
 *
 * Harnesses without a configured `seat`, and seated sessions that still have a
 * wait set — an alive journal `waitsOn`, a pending `run_notice`, a timer/wake,
 * a queued input, a lock wait, or a live child run — stay on the normal
 * `acp.runtime.processIdleMinutes` (20 min) policy.
 */

import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { resolveAgentHarnessSeat } from "../acp/harness-seat.js";
import { localLiveness, OPEN_WAIT_MAX_AGE_MS, OPEN_WAIT_SCAN, type WaitLiveness } from "../agents/open-wait-check.js";
import type { SessionEndRow } from "../agents/session-end-notice.js";
import type { PendingReason } from "../agents/session-pending-work.js";
import { countActiveSessionNoticeEndpoints } from "../infra/webhook-endpoints.js";
import { getJournalDb } from "../journal/database.js";
import { readOpenWaits, type OpenWait } from "../journal/open-waits.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { storeLiveness } from "./open-wait-check.js";
import { gatewaySessionEndDeps } from "./session-end-notices.js";

const log = createSubsystemLogger("gateway/harness-done-reap");

export type HarnessDoneReapDeps = {
  now: () => number;
  hasSeat?: (sessionKey: string) => boolean;
  readOpenWaits: (sessionKey: string, nowMs: number) => OpenWait[];
  liveness: (sessionKey: string, wait: OpenWait, nowMs: number) => WaitLiveness;
  activeRunNotices: (sessionKey: string, nowMs: number) => number;
  pendingWork: (sessionKey: string, row: SessionEndRow) => Promise<readonly PendingReason[]>;
  markDoneIdle: (sessionKey: string) => boolean;
};

export function gatewayHarnessDoneReapDeps(): HarnessDoneReapDeps {
  const sessionEnd = gatewaySessionEndDeps();
  return {
    now: Date.now,
    hasSeat: (sessionKey) => resolveAgentHarnessSeat(sessionKey) !== null,
    readOpenWaits: (sessionKey, nowMs) =>
      readOpenWaits(getJournalDb(), {
        sessionKey,
        nowMs,
        maxAgeMs: OPEN_WAIT_MAX_AGE_MS,
        limit: OPEN_WAIT_SCAN,
      }),
    liveness: (sessionKey, wait, nowMs) => storeLiveness(sessionKey, wait, nowMs),
    activeRunNotices: (sessionKey, nowMs) => countActiveSessionNoticeEndpoints(sessionKey, nowMs),
    pendingWork: sessionEnd.pendingWork,
    markDoneIdle: (sessionKey) => getAcpSessionManager().markSessionDoneIdle(sessionKey),
  };
}

/**
 * Checks whether a harness session whose turn ended cleanly has no open wait or pending work; if none, marks it
 * done-idle so its own-process adapter is reaped promptly. Never throws.
 */
export async function maybeMarkHarnessDoneAtRunEnd(
  params: { sessionKey: string; row: SessionEndRow },
  deps: HarnessDoneReapDeps = gatewayHarnessDoneReapDeps(),
): Promise<{ marked: boolean; keptReason?: string }> {
  const { sessionKey, row } = params;
  try {
    if (deps.hasSeat && !deps.hasSeat(sessionKey)) {
      return { marked: false, keptReason: "no-seat" };
    }
    const nowMs = deps.now();
    const openWaits = deps.readOpenWaits(sessionKey, nowMs);
    for (const wait of openWaits) {
      const liveness = localLiveness(wait, nowMs) ?? deps.liveness(sessionKey, wait, nowMs);
      if (liveness.alive) {
        return { marked: false, keptReason: `journal-wait:${wait.waitsOn?.kind ?? "open"}` };
      }
    }
    if (deps.activeRunNotices(sessionKey, nowMs) > 0) {
      return { marked: false, keptReason: "run-notice" };
    }
    const pending = await deps.pendingWork(sessionKey, row);
    if (pending.length > 0) {
      return { marked: false, keptReason: `pending:${pending[0]}` };
    }
    const marked = deps.markDoneIdle(sessionKey);
    if (marked) {
      log.info(`evt=harness-done-idle-marked session=${sessionKey}`);
    }
    return { marked };
  } catch (error) {
    // Fail safe: if we cannot prove no wait is set, leave the session on the regular idle reaper.
    log.warn(`evt=harness-done-idle-check-failed session=${sessionKey} error=${String(error)}`);
    return { marked: false, keptReason: "check-failed" };
  }
}
