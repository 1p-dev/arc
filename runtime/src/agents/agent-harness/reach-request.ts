/**
 * The `harness-reach` card's two checks and its apply
 * (`canon/permission-requests-harness-reach.ts`): the permission host asks
 * `checkHarnessReachRequest` when the card is raised, and
 * `applyHarnessReachRequest` on the operator's yes.
 *
 * No card is raised any more: an agent confirms that widening itself
 * (A-1127-07, `harness-permissions/settings.ts`). A card raised before still
 * stands, and its yes is applied here.
 *
 * Both read the agent as it is then. The card stands only while the harness
 * agent still exists, still runs on the computer the card names, and still
 * changes only its folder. Anything else since, a move, a narrowing to
 * read-only or a widening made meanwhile, leaves the agent as it is, and the
 * card says nothing was changed. The apply is the operator's own change,
 * through the one check every change takes (`update.ts`), naming `mayChange`
 * alone.
 */

import { harnessDefinition } from "../../canon/harnesses/index.js";
import type { HarnessReachRequestChange } from "../../canon/permission-requests-harness-reach.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import {
  grantOrdinaryHarnessComputerConsent,
  hasOrdinaryHarnessComputerConsent,
  ordinaryHarnessNeedsComputerReach,
} from "./ordinary-computer-consent.js";
import { checkOrdinaryAgentGatewayEligibility } from "./ordinary-eligibility.js";
import { scopeOf } from "./scope.js";
import type { AgentHarnessRow } from "./store.js";
import type { HarnessUpdateDeps } from "./update.js";
import { updateHarnessAgent } from "./update.js";

/** Why the card no longer stands for a harness agent as it is, or null when it does. Pure. */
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
  return null;
}

export type HarnessReachCheckDeps = Pick<HarnessUpdateDeps, "getHarness"> & {
  readMachine?: (name: string) => MachineRecord | undefined;
  config?: () => PlayerOneConfig;
};

function checkOrdinaryHarnessReachRequest(
  agentId: string,
  change: HarnessReachRequestChange,
  deps: HarnessReachCheckDeps,
): { ok: true; machine: Extract<MachineRecord, { kind: "sidekick" }> } | { ok: false; reason: string } {
  if (!change.harness) {
    return { ok: false, reason: `${agentId} is no longer a harness agent` };
  }
  const expectedNodeId = change.nodeId?.trim();
  if (!expectedNodeId) {
    return { ok: false, reason: `${change.machine} is missing its paired computer identity` };
  }
  const displayName = harnessDefinition(change.harness).displayName;
  if (!ordinaryHarnessNeedsComputerReach(change.harness)) {
    return {
      ok: false,
      reason: `${displayName} enforces folder-only reach on ${change.machine} and does not need unsandboxed approval`,
    };
  }
  const cfg = (deps.config ?? loadConfig)();
  const eligibility = checkOrdinaryAgentGatewayEligibility(agentId, cfg);
  if (!eligibility.ok) {
    return { ok: false, reason: eligibility.messageFor(displayName).replace(/\s*Nothing was started\.$/u, "") };
  }
  const machine = (deps.readMachine ?? readMachine)(change.machine);
  if (machine?.kind !== "sidekick") {
    return { ok: false, reason: `${change.machine} is no longer a paired computer` };
  }
  if (machine.nodeId !== expectedNodeId) {
    return {
      ok: false,
      reason: `${change.machine} now refers to a different paired computer than the one this card was raised for`,
    };
  }
  if (hasOrdinaryHarnessComputerConsent({ agentId, nodeId: machine.nodeId })) {
    return { ok: false, reason: `${agentId} is already approved to run without a sandbox on ${change.machine}` };
  }
  return { ok: true, machine };
}

/** The host's check as the card is raised: the same staleness, read from the store. */
export function checkHarnessReachRequest(
  agentId: string,
  change: HarnessReachRequestChange,
  deps: HarnessReachCheckDeps,
): string | null {
  const row = deps.getHarness(agentId);
  if (row) {
    return harnessReachRequestStale(row, agentId, change);
  }
  const ordinary = checkOrdinaryHarnessReachRequest(agentId, change, deps);
  return ordinary.ok ? null : ordinary.reason;
}

/**
 * The operator's yes: the agent may change anything on that computer, written as the operator's own change.
 * For an ordinary trusted agent (no `agent_harness` row) with an unsandboxed harness request, records the
 * per-(agent, computer) consent instead. Throws "Nothing was changed: ..." when the card no longer stands,
 * or the change is refused, so the card says so.
 */
export async function applyHarnessReachRequest(
  params: {
    agentId: string;
    change: HarnessReachRequestChange;
    resolvedBy?: string;
    requestId?: string;
  },
  deps: HarnessUpdateDeps,
): Promise<void> {
  const row = deps.getHarness(params.agentId);
  if (!row && params.change.harness) {
    const checked = checkOrdinaryHarnessReachRequest(params.agentId, params.change, deps);
    if (!checked.ok) {
      throw new Error(`Nothing was changed: ${checked.reason}.`);
    }
    grantOrdinaryHarnessComputerConsent({
      agentId: params.agentId,
      nodeId: checked.machine.nodeId,
      machine: checked.machine.name,
      approvedBy: params.resolvedBy?.trim() || "operator",
      ...(params.requestId ? { requestId: params.requestId } : {}),
    });
    return;
  }
  const stale = harnessReachRequestStale(row, params.agentId, params.change);
  if (stale) {
    throw new Error(`Nothing was changed: ${stale}.`);
  }
  // Read again against the row the change itself finds, so nothing that moved it in between is written over.
  const result = await updateHarnessAgent(
    {
      agentId: params.agentId,
      patch: { mayChange: params.change.to },
      editor: { kind: "operator" },
      stale: (liveRow) => harnessReachRequestStale(liveRow, params.agentId, params.change),
    },
    deps,
  );
  if (!result.ok) {
    throw new Error(`Nothing was changed: ${result.message}${result.error === "stale_request" ? "." : ""}`);
  }
}
