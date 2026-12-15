/**
 * Generic status-corner usage entry helpers for machine-held vendor-CLI sign-ins: reads the account and its active
 * usage-cooldown rest state, lists paired Sidekick computers running agents on a harness, and assembles an
 * `OwnSignInUsageEntry`. Provider-free; extensions supply their own display name and policy.
 */

import { isUsageCooldownActive } from "../../canon/availability.js";
import {
  MACHINE_SIGN_IN_METADATA,
  parseMachineSignInPlanAt,
  type MachineSignInProvider,
  machineSignInProfileId,
} from "../../canon/machine-sign-in.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { listAgentHarnesses, type AgentHarnessRow } from "../agent-harness/store.js";
import { isMachineSignInCredential } from "../auth-profiles/machine-sign-in-credential.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { HarnessSignInComputer, HarnessSignInRest, OwnSignInUsageEntry } from "./types.js";

/** The account of `provider`'s sign-in on `nodeId` in `store`, with its rest when resting now. */
export function machineSignInAccountState(
  store: AuthProfileStore,
  nodeId: string,
  provider: MachineSignInProvider,
  now: number,
): { account?: MachineSignInCredential; resting?: HarnessSignInRest } {
  const profileId = machineSignInProfileId(nodeId, provider);
  const found = store.profiles[profileId];
  if (!isMachineSignInCredential(found)) {
    return {};
  }
  const stats = store.usageStats?.[profileId];
  const until = stats?.usageCooldownUntil;
  return {
    account: found,
    ...(isUsageCooldownActive(stats, now) && typeof until === "number"
      ? { resting: { until, reason: stats?.usageCooldownReason ?? "limit" } }
      : {}),
  };
}

/** One computer's usage entry, from the machine sign-in account Arc keeps for it, when there is one. */
export function buildOwnSignInUsageEntry(params: {
  provider: MachineSignInProvider;
  harness: string;
  displayName: string;
  computer: HarnessSignInComputer;
  agentIds: string[];
  account?: MachineSignInCredential;
  resting?: HarnessSignInRest;
  windows?: ProviderUsageSnapshot["windows"];
  observedAt?: number;
  lastSuccessAt?: number;
  stale?: boolean;
  nextRefreshAt?: number;
  quotaStatus?: "ok" | "not_reported";
  quotaReason?: string;
}): OwnSignInUsageEntry {
  const {
    provider,
    harness,
    displayName,
    computer,
    agentIds,
    account,
    resting,
    windows,
    observedAt,
    lastSuccessAt,
    stale,
    nextRefreshAt,
    quotaStatus,
    quotaReason,
  } = params;
  const plan = account?.metadata?.[MACHINE_SIGN_IN_METADATA.plan];
  const planAt = plan ? parseMachineSignInPlanAt(account?.metadata) : undefined;
  return {
    provider: harness,
    displayName,
    windows: windows ?? [],
    ...(plan ? { plan } : {}),
    ...(planAt !== undefined ? { planObservedAt: planAt } : {}),
    ...(resting ? { resting } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
    ...(stale ? { stale: true } : {}),
    ...(nextRefreshAt !== undefined ? { nextRefreshAt } : {}),
    profileId: machineSignInProfileId(computer.nodeId, provider),
    signIn: {
      harness,
      nodeId: computer.nodeId,
      computerName: computer.name,
      agentIds,
      ...(account ? { status: account.status } : {}),
      ...(account?.email ? { email: account.email } : {}),
      ...(account?.email && account.metadata?.[MACHINE_SIGN_IN_METADATA.emailTold] === "1"
        ? { emailTold: true as const }
        : {}),
      ...(quotaStatus ? { quotaStatus } : {}),
      ...(quotaReason ? { quotaReason } : {}),
    },
  };
}

export type MachineSignInUsageDeps = {
  agents: () => Array<Pick<AgentHarnessRow, "agentId" | "harness" | "machine">>;
  readMachine: (name: string) => MachineRecord | undefined;
  store: () => AuthProfileStore;
  now: () => number;
};

const liveDeps: MachineSignInUsageDeps = {
  agents: listAgentHarnesses,
  readMachine,
  store: () => loadAuthProfileStore(),
  now: Date.now,
};

/**
 * Paired Sidekick computers that run at least one harness agent on `harness`, grouped by Sidekick `nodeId`
 * (since a vendor CLI keeps one sign-in per OS user, shared by every agent on that computer).
 */
export function listHarnessSidekickComputers(
  harness: string,
  deps: Pick<MachineSignInUsageDeps, "agents" | "readMachine"> = liveDeps,
): Array<{ harness: string; computer: HarnessSignInComputer; agentIds: string[] }> {
  const target = harness.trim().toLowerCase();
  const byNode = new Map<string, { harness: string; computer: HarnessSignInComputer; agentIds: string[] }>();
  for (const agent of deps.agents()) {
    if (agent.harness.trim().toLowerCase() !== target || !agent.machine) {
      continue;
    }
    const machine = deps.readMachine(agent.machine);
    if (machine?.kind !== "sidekick") {
      continue;
    }
    const found = byNode.get(machine.nodeId);
    if (found) {
      found.agentIds.push(agent.agentId);
    } else {
      byNode.set(machine.nodeId, {
        harness: agent.harness,
        computer: { name: machine.name, nodeId: machine.nodeId },
        agentIds: [agent.agentId],
      });
    }
  }
  return [...byNode.values()];
}

/** Build all usage entries for a machine-held sign-in harness using `displayName` formatter and `deps`. */
export function buildMachineSignInUsageEntries(
  params: {
    provider: MachineSignInProvider;
    harness: string;
    displayName: (computerName: string) => string;
  },
  deps: MachineSignInUsageDeps = liveDeps,
): OwnSignInUsageEntry[] {
  const computers = listHarnessSidekickComputers(params.harness, deps);
  if (computers.length === 0) {
    return [];
  }
  const store = deps.store();
  const now = deps.now();
  return computers.map((signIn) =>
    buildOwnSignInUsageEntry({
      provider: params.provider,
      harness: signIn.harness,
      displayName: params.displayName(signIn.computer.name),
      computer: signIn.computer,
      agentIds: signIn.agentIds,
      ...machineSignInAccountState(store, signIn.computer.nodeId, params.provider, now),
    }),
  );
}
