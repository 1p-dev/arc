/**
 * Generic status-corner usage entry helpers for machine-held vendor-CLI sign-ins: reads the account and its active
 * usage-cooldown rest state, lists paired Sidekick computers running agents on a harness, and assembles an
 * `OwnSignInUsageEntry`. Provider-free; extensions supply their own display name and policy.
 */

import { authProfileDisplayName } from "../../canon/account-name.js";
import { isUsageCooldownActive } from "../../canon/availability.js";
import {
  MACHINE_SIGN_IN_METADATA,
  parseMachineSignInPlanAt,
  type MachineSignInProvider,
  type MachineSignInTarget,
  machineSignInProfileId,
  machineSignInProviderOfHarness,
  machineSignInTargetKey,
} from "../../canon/machine-sign-in.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { listMachines, readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { DEFAULT_PROJECT_ID, listProjectIdsForEntities } from "../../projects/store.js";
import { listAgentHarnesses, type AgentHarnessRow } from "../agent-harness/store.js";
import { isMachineSignInCredential, storedSignInHomes } from "../auth-profiles/machine-sign-in-credential.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import type { HarnessSignInComputer, HarnessSignInRest, OwnSignInUsageEntry } from "./types.js";

/** The account of `provider`'s sign-in `target` names in `store`, with its rest when resting now. */
export function machineSignInAccountState(
  store: AuthProfileStore,
  target: MachineSignInTarget,
  provider: MachineSignInProvider,
  now: number,
): { account?: MachineSignInCredential; resting?: HarnessSignInRest } {
  const profileId = machineSignInProfileId(target.nodeId, provider, target.home);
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
  const customName = authProfileDisplayName(account);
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
    profileId: machineSignInProfileId(computer.nodeId, provider, computer.home),
    signIn: {
      harness,
      nodeId: computer.nodeId,
      ...(computer.home ? { home: computer.home } : {}),
      computerName: computer.name,
      ...(customName ? { customName } : {}),
      agentIds,
      ...(account ? { status: account.status } : {}),
      ...(account?.email ? { email: account.email } : {}),
      ...(account?.email && account.metadata?.[MACHINE_SIGN_IN_METADATA.emailTold] === "1"
        ? { emailTold: true as const }
        : {}),
      ...identityFieldsOf(account),
      ...(quotaStatus ? { quotaStatus } : {}),
      ...(quotaReason ? { quotaReason } : {}),
    },
  };
}

/**
 * The account's identity state for Accounts (`machine-sign-in-identity.ts`): `identityCheck` when an older account's
 * first probe took another email than it was told (shown, never refused), `identityDrift` with both emails while a
 * probe saw another account than the expected one (starts and resumes refused until the operator confirms), and
 * `identityRecheckDue` after a restore until a probe here has read it.
 */
function identityFieldsOf(
  account: MachineSignInCredential | undefined,
): Pick<OwnSignInUsageEntry["signIn"], "identityCheck" | "identityDrift" | "identityRecheckDue"> {
  const meta = account?.metadata;
  if (!account || !meta) {
    return {};
  }
  const seen = meta[MACHINE_SIGN_IN_METADATA.seenEmail];
  return {
    ...(meta[MACHINE_SIGN_IN_METADATA.identityCheck] === "1" ? { identityCheck: true as const } : {}),
    ...(meta[MACHINE_SIGN_IN_METADATA.identityDriftAt] && account.email && seen
      ? {
          identityDrift: {
            expected: account.email,
            seen,
            since: Number(meta[MACHINE_SIGN_IN_METADATA.identityDriftAt]),
          },
        }
      : {}),
    ...(meta[MACHINE_SIGN_IN_METADATA.identityRecheckDue] === "1" ? { identityRecheckDue: true as const } : {}),
  };
}

export type MachineSignInUsageDeps = {
  agents: () => Array<Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">>;
  readMachine: (name: string) => MachineRecord | undefined;
  store: () => AuthProfileStore;
  now: () => number;
  /** The homes the store keeps an account for, on their paired computers (`liveStoredHomes`); none when absent. */
  storedHomes?: (harness: string) => HarnessSignInComputer[];
};

const liveDeps: MachineSignInUsageDeps = {
  agents: listAgentHarnesses,
  readMachine,
  store: () => loadAuthProfileStore(),
  now: Date.now,
  storedHomes: liveStoredHomes,
};

/**
 * The sign-in homes of `harness` the store keeps an account for, each on the paired computer that holds it: a home is
 * known by its account as well as by the agents that use it. A home whose computer is no paired one is left out.
 */
function liveStoredHomes(harness: string): HarnessSignInComputer[] {
  const provider = machineSignInProviderOfHarness(harness);
  if (!provider) {
    return [];
  }
  try {
    const homes = storedSignInHomes(loadAuthProfileStore(), provider);
    if (homes.length === 0) {
      return [];
    }
    const byNode = new Map(
      listMachines().flatMap((machine) =>
        machine.kind === "sidekick" && machine.nodeId ? [[machine.nodeId, machine] as const] : [],
      ),
    );
    return homes.flatMap(({ nodeId, home }) => {
      const machine = byNode.get(nodeId);
      return machine ? [{ name: machine.name, nodeId, home }] : [];
    });
  } catch {
    // An unreadable store or machines list never hides the homes the agents name.
    return [];
  }
}

/**
 * The sign-ins of `harness`: one per paired Sidekick computer and home there (a vendor CLI keeps one sign-in per home,
 * shared by every agent that runs in it), the account's own home for an agent with none. A home is listed while an
 * agent uses it or the store keeps its account (`storedHomes`), so it is read and maintained with no agent on it; such a
 * home has no `agentIds`.
 */
export function listHarnessSidekickComputers(
  harness: string,
  deps: Pick<MachineSignInUsageDeps, "agents" | "readMachine" | "storedHomes"> = liveDeps,
): Array<{ harness: string; computer: HarnessSignInComputer; agentIds: string[] }> {
  const target = harness.trim().toLowerCase();
  const byTarget = new Map<string, { harness: string; computer: HarnessSignInComputer; agentIds: string[] }>();
  for (const agent of deps.agents()) {
    if (agent.harness.trim().toLowerCase() !== target || !agent.machine) {
      continue;
    }
    const machine = deps.readMachine(agent.machine);
    if (machine?.kind !== "sidekick") {
      continue;
    }
    const home = agent.signInHome || undefined;
    const key = machineSignInTargetKey({ nodeId: machine.nodeId, ...(home ? { home } : {}) });
    const found = byTarget.get(key);
    if (found) {
      found.agentIds.push(agent.agentId);
    } else {
      byTarget.set(key, {
        harness: agent.harness,
        computer: { name: machine.name, nodeId: machine.nodeId, ...(home ? { home } : {}) },
        agentIds: [agent.agentId],
      });
    }
  }
  for (const computer of deps.storedHomes?.(target) ?? []) {
    const key = machineSignInTargetKey({ nodeId: computer.nodeId, ...(computer.home ? { home: computer.home } : {}) });
    if (computer.home && !byTarget.has(key)) {
      byTarget.set(key, { harness: target, computer, agentIds: [] });
    }
  }
  return [...byTarget.values()];
}

/**
 * Map a set of harness agent IDs to the deduplicated, sorted project IDs they work in, using the same Default Project
 * fallback when an agent has no explicit project links. Shared by the usage pop-over (`usage.status`) and pool
 * sign-in approval cards so both surfaces always agree.
 */
export function resolveProjectIdsForAgentIds(
  agentIds: readonly string[],
  linksByAgent: ReadonlyMap<string, readonly string[]>,
): string[] {
  return [
    ...new Set(
      agentIds.flatMap((agentId) => {
        const linked = linksByAgent.get(agentId);
        return linked && linked.length > 0 ? linked : [DEFAULT_PROJECT_ID];
      }),
    ),
  ].toSorted();
}

/**
 * Derive the project IDs for one machine sign-in (`harness`, `nodeId`, optional `home`) via the same rule as the
 * usage pop-over (`listHarnessSidekickComputers` -> `project_links` with `DEFAULT_PROJECT_ID` fallback).
 * Returns an empty list when no harness agent uses that sign-in yet.
 */
export function resolveMachineSignInProjectIds(
  params: { harness: string; nodeId: string; home?: string },
  deps: Pick<MachineSignInUsageDeps, "agents" | "readMachine"> & {
    listProjectIdsForAgents?: (agentIds: readonly string[]) => Map<string, string[]>;
  } = liveDeps,
): string[] {
  const targetKey = machineSignInTargetKey({ nodeId: params.nodeId, ...(params.home ? { home: params.home } : {}) });
  const match = listHarnessSidekickComputers(params.harness, deps).find(
    (entry) => machineSignInTargetKey(entry.computer) === targetKey,
  );
  if (!match || match.agentIds.length === 0) {
    return [];
  }
  let linksByAgent = new Map<string, string[]>();
  try {
    linksByAgent = deps.listProjectIdsForAgents
      ? deps.listProjectIdsForAgents(match.agentIds)
      : listProjectIdsForEntities("agent", match.agentIds);
  } catch {
    linksByAgent = new Map();
  }
  return resolveProjectIdsForAgentIds(match.agentIds, linksByAgent);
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
      ...machineSignInAccountState(store, signIn.computer, params.provider, now),
    }),
  );
}
