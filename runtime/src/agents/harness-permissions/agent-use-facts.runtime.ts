/**
 * What the agent-use rule (`agent-use.ts`) reads of a harness agent's account, loaded on demand so the rules' entry
 * stays light for the doors that only ask the switches: the agent's row, its harness's sign-in hook, the account on
 * its computer, and its harness's pool on Arc's endpoint.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { loadConfig } from "../../config/config.js";
import { readHarnessPoolList } from "../../gateway/harness-pool/list-store.js";
import { readMachine } from "../../machines/store.js";
import { getAgentHarness } from "../agent-harness/store.js";
import { accountAgentUse, agentsMayUseAccount } from "../auth-profiles/agent-use.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import { harnessSignIn } from "../harnesses/sign-in.js";
import type { HarnessAgentUseFacts } from "./agent-use.js";

export async function readHarnessAgentUseFacts(agentId: string): Promise<HarnessAgentUseFacts> {
  const row = getAgentHarness(agentId);
  if (!row) {
    return { kind: "untouched" };
  }
  const signIn = harnessSignIn(row.harness);
  const store = loadAuthProfileStore();
  if (signIn) {
    if (!signIn.agentUseSwitch) {
      return { kind: "untouched" };
    }
    const machine = row.machine ? readMachine(row.machine) : undefined;
    const nodeId = machine?.kind === "sidekick" ? machine.nodeId : undefined;
    // Not found reads as off (`agent-use.ts` says why).
    const state = nodeId ? accountAgentUse(store, machineSignInProfileId(nodeId, signIn.provider)) : undefined;
    return {
      kind: "fixed",
      accountWords: signIn.accountWords,
      computer: machine?.name ?? row.machine ?? agentId,
      allowed: state?.allowed ?? false,
    };
  }
  let listed: string[];
  try {
    listed = readHarnessPoolList({ harness: row.harness, store, cfg: loadConfig() })
      .filter((account) => !account.needsOk)
      .map((account) => account.profileId);
  } catch {
    // The pool reads its list again at each request and skips every account that is off for this turn.
    return { kind: "untouched" };
  }
  if (listed.length === 0) {
    return { kind: "untouched" };
  }
  return {
    kind: "pooled",
    harness: harnessDefinitionOf(row.harness)?.displayName ?? row.harness,
    anyAllowed: listed.some((profileId) => agentsMayUseAccount(store, profileId)),
  };
}
