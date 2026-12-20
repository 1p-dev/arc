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
} from "../../gateway/harness-pool/effective-pool.js";
import { readHarnessPoolList } from "../../gateway/harness-pool/list-store.js";
import { readMachine } from "../../machines/store.js";
import { readSessionTarget } from "../../sessions/session-target.js";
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
  let sessionHarness: HarnessId | undefined = context?.harness ?? row?.harness;
  let sessionSignInHome =
    context?.signInHome ??
    (row && sessionHarness && isMachineSignedInHarness(sessionHarness) ? row.signInHome || undefined : undefined);
  let sessionMachineName: string | undefined = context?.machine ?? row?.machine ?? undefined;
  let sessionMachineNodeId: string | undefined;
  if (!context?.harness && context?.sessionKey?.trim()) {
    try {
      const entry = readAcpSessionEntry({ sessionKey: context.sessionKey })?.entry;
      const target = readSessionTarget({ sessionKey: context.sessionKey, entry });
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
    } catch {
      // Fall back to the agent row when the session row is not readable yet.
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
      const state = nodeId
        ? accountAgentUse(loadAuthProfileStore(), machineSignInProfileId(nodeId, signIn.provider, home))
        : undefined;
      return { ...fixed, computer: machine?.name ?? fixed.computer, allowed: state?.allowed ?? false };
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
    const hasSessionOrProjectScope = Boolean(
      ordinaryAgent || context?.sessionKey?.trim() || context?.projectId?.trim() || context?.sessionPoolId?.trim(),
    );
    const listedAccounts = hasSessionOrProjectScope
      ? (() => {
          const scope = context?.sessionKey
            ? resolveHarnessScopeForSession({
                sessionKey: context.sessionKey,
                agentId,
                ...(context.projectId ? { projectId: context.projectId } : {}),
                ...(context.sessionPoolId ? { sessionPoolId: context.sessionPoolId } : {}),
                ...(context.sessionPoolAssignedBy ? { sessionPoolAssignedBy: context.sessionPoolAssignedBy } : {}),
              })
            : {
                agentId,
                ...(context?.projectId ? { projectId: context.projectId } : {}),
                ...(context?.sessionPoolId ? { sessionPoolId: context.sessionPoolId } : {}),
                ...(context?.sessionPoolAssignedBy ? { sessionPoolAssignedBy: context.sessionPoolAssignedBy } : {}),
              };
          return readEffectiveHarnessListedAccounts({
            harness: sessionHarness,
            ...(ordinaryAgent ? { poolHarness: "arc" } : {}),
            ...(scope ? { scope } : {}),
            store,
            cfg,
          });
        })()
      : // Known gap to be closed: a teammate start with neither a session nor a project
        // keeps the any-pool check so a start inside a pooled project is not wrongly checked
        // against Default Project before project context is passed here.
        readHarnessPoolList({
          harness: sessionHarness,
          store,
          cfg,
          anyPool: true,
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
