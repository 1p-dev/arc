/**
 * Flowdown execution engine -- runtime cycle detection for RUN FLOW.
 *
 * Before spawning a child run, walk the parent chain and check if
 * `childFlowName` already appears. This catches dynamic cycles that the
 * linter's R4 static check cannot catch (e.g. flow A calls flow B which
 * calls A depending on runtime inputs).
 */

import type { FlowRun } from "./types.js";

export interface CycleDetectionContext {
  getRun: (runId: string) => FlowRun | null;
}

/**
 * Returns true if spawning a child named `childFlowName` from `parentRun`
 * would create a cycle (same flow already appears in the ancestor chain
 * including parent itself).
 */
export function wouldCreateCycle(parentRun: FlowRun, childFlowName: string, ctx: CycleDetectionContext): boolean {
  if (parentRun.flowName === childFlowName) {
    return true;
  }

  let cursor: FlowRun | null = parentRun;
  const seen = new Set<string>();
  while (cursor && cursor.parentRunId) {
    if (seen.has(cursor.id)) {
      return false;
    } // defensive -- should not happen
    seen.add(cursor.id);
    const parent = ctx.getRun(cursor.parentRunId);
    if (!parent) {
      return false;
    }
    if (parent.flowName === childFlowName) {
      return true;
    }
    cursor = parent;
  }
  return false;
}

/**
 * Build a human-readable cycle description, walking up the parent chain.
 * Returns something like: "client-onboarding -> enterprise-setup -> client-onboarding"
 */
export function describeCycle(parentRun: FlowRun, childFlowName: string, ctx: CycleDetectionContext): string {
  const chain: string[] = [childFlowName, parentRun.flowName];
  let cursor: FlowRun | null = parentRun;
  while (cursor && cursor.parentRunId) {
    const parent = ctx.getRun(cursor.parentRunId);
    if (!parent) {
      break;
    }
    chain.push(parent.flowName);
    cursor = parent;
  }
  return chain.toReversed().join(" -> ");
}
