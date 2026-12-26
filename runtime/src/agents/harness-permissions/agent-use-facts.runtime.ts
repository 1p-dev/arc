/**
 * What the agent-use rule (`agent-use.ts`) reads of a harness agent's account, loaded on demand so the rules' entry
 * stays light for the doors that only ask the switches: the agent's row, its harness's sign-in hook, the account on
 * its computer (in its sign-in home there, when it has one), and its harness's pool on Arc's endpoint.
 */

import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { harnessDefinitionOf, type HarnessId, isMachineSignedInHarness } from "../../canon/harnesses/index.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { loadConfig } from "../../config/config.js";
import {
  readEffectiveHarnessListedAccounts,
  resolveHarnessScopeForSession,
  resolveHarnessScopeForStart,
} from "../../gateway/harness-pool/effective-pool.js";
import { HarnessSettingsUnreadableError } from "../../gateway/harness-pool/settings-fault.js";
import { readMachine } from "../../machines/store.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { getAgentHarness } from "../agent-harness/store.js";
import { agentsMayUseAccount, machineSignInAllowedForAgent } from "../auth-profiles/agent-use.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { harnessSignIn } from "../harnesses/sign-in.js";
import type { HarnessAgentUseFacts, HarnessAgentUseFactsContext } from "./agent-use.js";

export async function readHarnessAgentUseFacts(
  agentId: string,
  context?: HarnessAgentUseFactsContext,
): Promise<HarnessAgentUseFacts> {
  const row = getAgentHarness(agentId);
  let sessionHarness: HarnessId | undefined = context?.harness ?? row?.harness;
  let sessionSignInHome =
    context?.signInHome ??
    (row && sessionHarness && isMachineSignedInHarness(sessionHarness) ? row.signInHome || undefined : undefined);
  let sessionMachineName: string | undefined = context?.machine ?? row?.machine ?? undefined;
  let sessionMachineNodeId: string | undefined;
  if (!context?.harness && context?.sessionKey?.trim()) {
    const unreadableSession = (): HarnessAgentUseFacts => ({
      kind: "pooled",
      harness: row ? (harnessDefinitionOf(row.harness)?.displayName ?? row.harness) : "this session",
      anyAllowed: false,
      unreadable: true,
    });
    let sessionRead: ReturnType<typeof readAcpSessionEntry>;
    try {
      sessionRead = readAcpSessionEntry({ sessionKey: context.sessionKey });
    } catch {
      return unreadableSession();
    }
    if (sessionRead?.storeReadFailed) {
      return unreadableSession();
    }
    const target = readSessionTarget({ sessionKey: context.sessionKey, entry: sessionRead?.entry });
    if (target.status === "invalid") {
      return unreadableSession();
    }
    if (target.status === "valid" && target.target.kind === "harness") {
      sessionHarness = target.target.harness;
      if (target.target.place.kind === "sidekick") {
        sessionMachineName = target.target.place.name;
        sessionMachineNodeId = target.target.place.nodeId;
      }
      sessionSignInHome = isMachineSignedInHarness(sessionHarness)
        ? (target.target.signIn?.home ?? row?.signInHome ?? undefined)
        : undefined;
    }
  }
  if (!sessionHarness) {
    return { kind: "untouched" };
  }
  const ordinaryAgent = row === undefined;
  const signIn = harnessSignIn(sessionHarness);
  if (signIn) {
    if (!signIn.agentUseSwitch) {
      return { kind: "untouched" };
    }
    const home = sessionSignInHome;
    const fixed = {
      kind: "fixed" as const,
      accountWords: signIn.accountWords,
      computer: sessionMachineName ?? agentId,
      ...(home ? { home } : {}),
    };
    try {
      const machine = sessionMachineName ? readMachine(sessionMachineName) : undefined;
      const nodeId = sessionMachineNodeId ?? (machine?.kind === "sidekick" ? machine.nodeId : undefined);
      // Not found reads as off (`agent-use.ts` says why).
      const allowed = nodeId
        ? machineSignInAllowedForAgent(loadAuthProfileStore(), machineSignInProfileId(nodeId, signIn.provider, home))
        : false;
      return { ...fixed, computer: machine?.name ?? fixed.computer, allowed };
    } catch {
      // Known to be a harness agent on one account, and that account unread: off, since no pool stands behind it.
      return { ...fixed, allowed: false };
    }
  }
  const harnessName = harnessDefinitionOf(sessionHarness)?.displayName ?? sessionHarness;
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
      harness: sessionHarness,
      ...(ordinaryAgent ? { poolHarness: "arc" } : {}),
      ...(scope ? { scope } : {}),
      store,
      cfg,
    });
    listed = listedAccounts.filter((account) => !account.needsOk).map((account) => account.profileId);
  } catch (error) {
    // Fail closed when the session's pool, project setting, or auth store cannot be read:
    // never pass the early check on a guess.
    return {
      kind: "pooled",
      harness: harnessName,
      anyAllowed: false,
      unreadable: true,
      ...(error instanceof HarnessSettingsUnreadableError ? { settingsFault: error.words } : {}),
    };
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
