/**
 * Consistency check between an already-bound `HarnessSessionTarget` and an agent's
 * currently resolved `agent_harness` binding.
 *
 * Keeps execution-target binding (harness, gateway vs paired machine nodeId, and
 * fixed sign-in home) distinct from agent preferences (model, effort, routing
 * profile, model allowlist, MCP servers), which may change without revoking or
 * breaking an existing session.
 */

import { type HarnessId, isMachineSignedInHarness } from "../../canon/harnesses/index.js";
import type { HarnessSessionTarget } from "../../config/sessions/types.js";

export type ResolvedHarnessBinding = {
  harness?: HarnessId;
  row: { harness: HarnessId; signInHome?: string | null };
  machine: { name: string; nodeId: string } | null;
};

/** Return a plain conflict reason when `bound` disagrees with `resolved`, or `undefined` when compatible. */
export function boundHarnessTargetConflict(params: {
  bound: HarnessSessionTarget;
  resolved: ResolvedHarnessBinding;
  agentId: string;
  redactLocations?: boolean;
}): string | undefined {
  const { bound, resolved, agentId } = params;
  if (bound.place.kind === "gateway" && resolved.machine !== null) {
    return params.redactLocations
      ? "bound to the gateway and cannot move to another computer"
      : `bound to the gateway and cannot move to paired computer "${resolved.machine.name}"`;
  }
  if (bound.place.kind === "sidekick") {
    if (resolved.machine === null || resolved.machine.nodeId !== bound.place.nodeId) {
      return params.redactLocations
        ? "bound to another computer and cannot run on a different machine or this installation"
        : `bound to paired computer "${bound.place.name}" and cannot run on another machine or this installation`;
    }
    if (
      isMachineSignedInHarness(bound.harness) &&
      (resolved.row.harness === bound.harness || Boolean(resolved.row.signInHome)) &&
      (resolved.row.signInHome ?? undefined) !== (bound.signIn?.home ?? undefined)
    ) {
      return `bound to a different sign-in home than agent "${agentId}" currently uses`;
    }
  }
  return undefined;
}
