/**
 * What the agent-use rule (`agent-use.ts`) reads of a harness agent's account, loaded on demand so the rules' entry
 * stays light for the doors that only ask the switches: the agent's row, its harness's sign-in hook, the account on
 * its computer (in its sign-in home there, when it has one), and its harness's pool on Arc's endpoint.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { loadConfig } from "../../config/config.js";
import {
  readEffectiveHarnessListedAccounts,
  resolveHarnessScopeForSession,
  resolveHarnessScopeForStart,
} from "../../gateway/harness-pool/effective-pool.js";
import { readMachine } from "../../machines/store.js";
import { getAgentHarness } from "../agent-harness/store.js";
import { accountAgentUse, agentsMayUseAccount } from "../auth-profiles/agent-use.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { harnessSignIn } from "../harnesses/sign-in.js";
import type { HarnessAgentUseFacts, HarnessAgentUseFactsContext } from "./agent-use.js";

export async function readHarnessAgentUseFacts(
  agentId: string,
  context?: HarnessAgentUseFactsContext,
): Promise<HarnessAgentUseFacts> {
  const row = getAgentHarness(agentId);
  if (!row) {
    return { kind: "untouched" };
  }
  const signIn = harnessSignIn(row.harness);
  if (signIn) {
    if (!signIn.agentUseSwitch) {
      return { kind: "untouched" };
    }
    const home = row.signInHome || undefined;
    const fixed = {
      kind: "fixed" as const,
      accountWords: signIn.accountWords,
      computer: row.machine ?? agentId,
      ...(home ? { home } : {}),
    };
    try {
      const machine = row.machine ? readMachine(row.machine) : undefined;
      const nodeId = machine?.kind === "sidekick" ? machine.nodeId : undefined;
      // Not found reads as off (`agent-use.ts` says why).
      const state = nodeId
        ? accountAgentUse(loadAuthProfileStore(), machineSignInProfileId(nodeId, signIn.provider, home))
        : undefined;
      return { ...fixed, computer: machine?.name ?? fixed.computer, allowed: state?.allowed ?? false };
    } catch {
      // Known to be a harness agent on one account, and that account unread: off, since no pool stands behind it.
      return { ...fixed, allowed: false };
    }
  }
  const harnessName = harnessDefinitionOf(row.harness)?.displayName ?? row.harness;
  let store: AuthProfileStore;
  let listed: string[];
  try {
    store = loadAuthProfileStore();
    const cfg = loadConfig();
    const sessionKey = context?.sessionKey?.trim() || undefined;
    const starterSessionKey = context?.starterSessionKey?.trim() || undefined;
    const projectId = context?.projectId?.trim() || undefined;
    const sessionPoolId = context?.sessionPoolId?.trim() || undefined;
    const scope = sessionKey
      ? resolveHarnessScopeForSession({
          sessionKey,
          agentId,
          ...(projectId ? { projectId } : {}),
          ...(sessionPoolId ? { sessionPoolId } : {}),
          ...(context?.sessionPoolAssignedBy ? { sessionPoolAssignedBy: context.sessionPoolAssignedBy } : {}),
        })
      : starterSessionKey
        ? resolveHarnessScopeForStart({
            starterSessionKey,
            agentId,
            ...(projectId ? { projectId } : {}),
          })
        : {
            agentId,
            ...(projectId ? { projectId } : {}),
            ...(sessionPoolId ? { sessionPoolId } : {}),
            ...(context?.sessionPoolAssignedBy ? { sessionPoolAssignedBy: context.sessionPoolAssignedBy } : {}),
          };
    const listedAccounts = readEffectiveHarnessListedAccounts({
      harness: row.harness,
      ...(scope ? { scope } : {}),
      store,
      cfg,
    });
    listed = listedAccounts.filter((account) => !account.needsOk).map((account) => account.profileId);
  } catch {
    // Fail closed when the session's pool, project setting, or auth store cannot be read:
    // never pass the early check on a guess.
    return { kind: "pooled", harness: harnessName, anyAllowed: false, unreadable: true };
  }
  if (listed.length === 0) {
    return { kind: "untouched" };
  }
  return {
    kind: "pooled",
    harness: harnessName,
    anyAllowed: listed.some((profileId) => agentsMayUseAccount(store, profileId)),
  };
}
