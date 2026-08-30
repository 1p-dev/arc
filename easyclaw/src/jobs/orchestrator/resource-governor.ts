// Load-governor consumer for the orchestrator's recovery paths (#138 Phase 3).
// The governor computes posture (pressure state -> normal/conserve/shed/halt)
// and owns every decision, including dark mode and the fail-open rules; this
// module only asks it the two questions the orchestration side has.
//
// It used to reach the governor through a cached, feature-detected dynamic
// import of `easy/plugin-sdk/resource-monitor`, so that a plugin running
// against an older gateway degraded to "no governing" instead of failing at
// load. Both halves now ship from one commit and one restart, so that layer
// could only turn a real fault into a silent allow. The fail-open rules that
// matter -- a governor that cannot answer must never be why a job stops -- are
// the try/catch below, and they are unchanged.

import { getTurnBudgetSnapshot } from "../../process/turn-budget.js";
import { checkGovernor, getResourceGovernorStatus } from "../../infra/resource-governor.js";
import type {
  GovernorCheckContext,
  GovernorChoke,
  GovernorGateDecision,
} from "../../infra/resource-governor.js";
import { readCachedDiskSafeguardStatus } from "./disk-safeguard.js";

/**
 * Admission check for an orchestration choke point. Returns null when the
 * governor could not answer at all -- treat null exactly like an allow.
 */
export async function governorCheck(
  choke: GovernorChoke,
  ctx?: GovernorCheckContext,
): Promise<GovernorGateDecision | null> {
  try {
    return checkGovernor(choke, ctx);
  } catch {
    return null;
  }
}

/**
 * Whether orchestrator auto-recovery (the stuck-task reaper and resume
 * arming) should hold this tick. Only in enforce mode at shed/halt: a worker
 * idled by throttled lanes looks exactly like a dead worker to the 15-minute
 * reaper, and resetting it turns a pause into churn. Dark mode never holds.
 */
export async function governorHoldsRecovery(): Promise<boolean> {
  try {
    // A low-disk episode is a harder stop than the memory governor posture.
    // Holding here prevents the health loop from turning cancelled or blocked
    // workers into fresh coordinator resume attempts while the latch is active.
    if ((await readCachedDiskSafeguardStatus())?.active) {
      return true;
    }
    // Turn budget (#223): a held queue idles workers for exactly the reason
    // this function exists. A worker whose turn is waiting writes no
    // transcript, so the liveness gate cannot see it is alive and the
    // 15-minute reaper would reset the claim and respawn -- turning a
    // deliberate pause into duplicate work. Same standing-down rule as
    // shed/halt.
    try {
      if (getTurnBudgetSnapshot().backgroundHeld) {
        return true;
      }
    } catch {
      // Fail open to the governor checks below, never to a throw.
    }
    const status = getResourceGovernorStatus();
    return (
      status.enabled &&
      status.mode === "enforce" &&
      (status.posture === "shed" || status.posture === "halt")
    );
  } catch {
    return false;
  }
}
