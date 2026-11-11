import type { CompactionBoundaries } from "../../compaction-boundaries.js";
import type { PlayerOneCompactionScheduler } from "../../compaction-scheduler.js";
import { createRunHandlers } from "./run-handlers.js";

/**
 * An agent starting a compaction of its own session from inside its running
 * turn (private-repo/1p/plans/compaction/sections/01-ownership.md).
 *
 * `oc_subagents` action `compact` offers the request here; the live attempt's
 * handler asks the attempt's own scheduler for `agent_requested`. The attempt
 * pauses at its next safe seam, run.ts compacts through the one managed path
 * with request source `agent`, and the turn resumes in a fresh attempt. Built
 * as the mid-turn model switch is (model-switch-seam.ts); nothing here compacts.
 */
export type AgentCompactionOffer =
  | { accepted: true }
  | { accepted: false; reason: "no_live_run" | "unavailable" | "model_switch_pending" };

const handlers = createRunHandlers<() => AgentCompactionOffer>("__g1_runAgentCompactionHandlers");

export const registerRunAgentCompaction = handlers.register;

export function offerRunAgentCompaction(sessionKeys: readonly string[]): AgentCompactionOffer {
  return handlers.find(sessionKeys)?.() ?? { accepted: false, reason: "no_live_run" };
}

export const resetRunAgentCompactionHandlersForTests = handlers.clear;

/**
 * Pure. A turn meets one seam, and at it either compacts or switches model:
 * run.ts takes the switch first and the next attempt has a fresh scheduler, so
 * a compaction asked for beside a pending switch would be dropped while the
 * agent was told it would run. So whichever was asked first holds the seam,
 * and the other is refused, saying so (review of 2026-11-10, finding 5).
 */
export function requestAgentCompaction(params: {
  switchPending: boolean;
  scheduler: PlayerOneCompactionScheduler | undefined;
  boundaries: CompactionBoundaries | undefined;
}): AgentCompactionOffer {
  if (params.switchPending) {
    return { accepted: false, reason: "model_switch_pending" };
  }
  if (!params.scheduler || !params.boundaries) {
    return { accepted: false, reason: "unavailable" };
  }
  return params.scheduler.requestImmediateCompaction("agent_requested", params.boundaries)
    ? { accepted: true }
    : { accepted: false, reason: "unavailable" };
}

/** Pure. The other half: a switch offered while the agent's compaction is pending waits for the next run. */
export function agentCompactionHoldsSeam(scheduler: PlayerOneCompactionScheduler | undefined): boolean {
  return scheduler?.getPendingRequest()?.cause === "agent_requested";
}
