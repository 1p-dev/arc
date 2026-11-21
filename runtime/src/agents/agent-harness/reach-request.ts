/**
 * The `harness-reach` card's two checks and its apply
 * (`canon/permission-requests-harness-reach.ts`): the permission host asks
 * `checkHarnessReachRequest` when the card is raised, and
 * `applyHarnessReachRequest` on the operator's yes.
 *
 * Both read the agent as it is then. The card stands only while the harness
 * agent still exists, still runs on the computer the card names, still changes
 * only its folder, and while an agent's widening there still needs the
 * operator (`harnessScopeVerdict` answers ask). Anything else since, a move, a
 * narrowing to read-only or a widening the operator made themselves, leaves
 * the agent as it is, and the card says nothing was changed. The apply is the
 * operator's own change, through the one check every change takes
 * (`update.ts`), naming `mayChange` alone.
 */

import type { HarnessReachRequestChange } from "../../canon/permission-requests-harness-reach.js";
import { harnessScopeVerdict } from "../harness-permissions/index.js";
import { scopeOf } from "./scope.js";
import type { AgentHarnessRow } from "./store.js";
import type { HarnessUpdateDeps } from "./update.js";
import { updateHarnessAgent } from "./update.js";

/** Why the card no longer stands for the agent as it is, or null when it does. Pure. */
export function harnessReachRequestStale(
  row: AgentHarnessRow | undefined,
  agentId: string,
  change: HarnessReachRequestChange,
): string | null {
  if (!row) {
    return `${agentId} is no longer a harness agent`;
  }
  if (row.machine !== change.machine) {
    return `${agentId} no longer runs on ${change.machine}`;
  }
  if (scopeOf(row) !== change.from) {
    return `${agentId} no longer changes only its folder there`;
  }
  const verdict = harnessScopeVerdict({ kind: "agent" }, { machine: row.machine, before: "folder", after: change.to });
  return verdict.verdict === "ask" ? null : `letting ${agentId} change anything no longer waits for a card`;
}

/** The host's check as the card is raised: the same staleness, read from the store. */
export function checkHarnessReachRequest(
  agentId: string,
  change: HarnessReachRequestChange,
  deps: Pick<HarnessUpdateDeps, "getHarness">,
): string | null {
  return harnessReachRequestStale(deps.getHarness(agentId), agentId, change);
}

/**
 * The operator's yes: the agent may change anything on that computer, written as the operator's own change. Throws
 * "Nothing was changed: ..." when the card no longer stands, or the change is refused, so the card says so.
 */
export async function applyHarnessReachRequest(
  params: { agentId: string; change: HarnessReachRequestChange },
  deps: HarnessUpdateDeps,
): Promise<void> {
  const stale = checkHarnessReachRequest(params.agentId, params.change, deps);
  if (stale) {
    throw new Error(`Nothing was changed: ${stale}.`);
  }
  // Read again against the row the change itself finds, so nothing that moved it in between is written over.
  const result = await updateHarnessAgent(
    {
      agentId: params.agentId,
      patch: { mayChange: params.change.to },
      editor: { kind: "operator" },
      stale: (row) => harnessReachRequestStale(row, params.agentId, params.change),
    },
    deps,
  );
  if (!result.ok) {
    throw new Error(`Nothing was changed: ${result.message}${result.error === "stale_request" ? "." : ""}`);
  }
}
