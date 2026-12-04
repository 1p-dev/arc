import type { CompactionBoundaries } from "../../compaction-boundaries.js";
import {
  isAskedCompactionCause,
  type AskedCompactionCause,
  type PlayerOneCompactionScheduler,
} from "../../compaction-scheduler.js";
import { createRunHandlers } from "./run-handlers.js";

/**
 * A compaction someone asks for from outside the attempt while its turn runs
 * (private-repo/1p/plans/compaction/sections/01-ownership.md): the session's
 * own agent (`oc_subagents` action `compact`, cause `agent_requested`), or the
 * operator ("Compact now" and `/compact` through agents/compaction-request.ts,
 * cause `user_requested`).
 *
 * The live attempt's handler asks the attempt's own scheduler for the cause.
 * The attempt pauses at its next safe seam, run.ts compacts through the one
 * managed path with the matching request source, and the turn resumes in a
 * fresh attempt. Built as the mid-turn model switch is (model-switch-seam.ts);
 * nothing here compacts.
 */
export type AgentCompactionOffer =
  | { accepted: true }
  | { accepted: false; reason: "no_live_run" | "unavailable" | "model_switch_pending" };

const handlers = createRunHandlers<
  (cause: AskedCompactionCause, confirmedPins?: readonly string[]) => AgentCompactionOffer
>("__g1_runAgentCompactionHandlers");

export const registerRunAgentCompaction = handlers.register;

/** Offers a compaction to the session's running turn, made at its next seam. */
export function offerRunCompaction(
  sessionKeys: readonly string[],
  cause: AskedCompactionCause,
  confirmedPins?: readonly string[],
): AgentCompactionOffer {
  return handlers.find(sessionKeys)?.(cause, confirmedPins) ?? { accepted: false, reason: "no_live_run" };
}

/** The agent's own request (`oc_subagents` action `compact`). */
export function offerRunAgentCompaction(
  sessionKeys: readonly string[],
  confirmedPins?: readonly string[],
): AgentCompactionOffer {
  return offerRunCompaction(sessionKeys, "agent_requested", confirmedPins);
}

export const resetRunAgentCompactionHandlersForTests = handlers.clear;

/**
 * Pure. A turn meets one seam, and at it either compacts or switches model:
 * run.ts takes the switch first and the next attempt has a fresh scheduler, so
 * a compaction asked for beside a pending switch would be dropped while the
 * asker was told it would run. So whichever was asked first holds the seam,
 * and the other is refused, saying so (review of 2026-11-10, finding 5).
 */
export function requestAgentCompaction(params: {
  switchPending: boolean;
  scheduler: PlayerOneCompactionScheduler | undefined;
  boundaries: CompactionBoundaries | undefined;
  cause?: AskedCompactionCause;
  confirmedPins?: readonly string[];
}): AgentCompactionOffer {
  if (params.switchPending) {
    return { accepted: false, reason: "model_switch_pending" };
  }
  if (!params.scheduler || !params.boundaries) {
    return { accepted: false, reason: "unavailable" };
  }
  return params.scheduler.requestImmediateCompaction(
    params.cause ?? "agent_requested",
    params.boundaries,
    params.confirmedPins,
  )
    ? { accepted: true }
    : { accepted: false, reason: "unavailable" };
}

/** Pure. The other half: a switch offered while an asked-for compaction is pending waits for the next run. */
export function agentCompactionHoldsSeam(scheduler: PlayerOneCompactionScheduler | undefined): boolean {
  return isAskedCompactionCause(scheduler?.getPendingRequest()?.cause);
}
