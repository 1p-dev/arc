/**
 * Whether a coding harness uses an account by itself in a way that can add to a bill and that the account's own chat
 * row doesn't say: for the Accounts page's line. Two ways:
 * - from the harness's own list, whose yes stands apart from the account's place for chat: the account can be off for
 *   Chat, in no pool, or a router's own connection;
 * - on an account that itself can't bill, in the harness's list or in the pool its chats are on: a model of it that
 *   bills per use, which a harness is served like any other model of the providers it runs on.
 *
 * The operator can also pick a pool for one chat, whatever its project and agent have. So an account with the yes it needs
 * counts in any pool that lets the harness chat, whether or not a chat is on that pool now.
 *
 * An account that bills and that a harness reaches only as a pool's member, on its place for chat, is not one: the chat
 * row says that.
 */

import { type AgentHarnessRow, listAgentHarnesses } from "../../agents/agent-harness/store.js";
import { accountUseRefusal } from "../../agents/auth-profiles/account-use-refusal.js";
import { perUseModelsServed } from "../../agents/auth-profiles/per-use-models.js";
import {
  billingPhraseOfStoredProfile,
  modelWaitsForYes,
  storedProfileCanBill,
} from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import {
  listAccountPools,
  listAgentPools,
  resolvePoolAllowedHarnessesPolicy,
} from "../../agents/routing/pools-store.js";
import { HARNESS_IDS, type HarnessId, isEndpointRoutedHarness, isHarnessId } from "../../canon/harnesses/index.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { DEFAULT_PROJECT_ID, listProjectPoolBindingsStrict } from "../../projects/pool-read.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { credentialIdentity } from "./credential-identity.js";
import { type HarnessPoolScope, readEffectiveHarnessListedAccounts } from "./effective-pool.js";
import { readHarnessPoolRecordStrict } from "./list-store.js";
import type { HarnessListedAccount } from "./list.js";
import { keptForPick } from "./only-when-picked.js";
import { chainEntryCandidate, readHarnessSessionCandidates } from "./session-profile.js";

const log = createSubsystemLogger("gateway/harness-pool");

/**
 * `unread`: it could, but a harness's or a project's pools can't be read, so nobody can say. `chatCanBill`: the account's
 * own chat row can bill (a plan's key also allowed for the vendor's per-use models).
 */
export function harnessListBills(params: {
  store: AuthProfileStore;
  profileId: string;
  chatCanBill: boolean;
}): "bills" | "unread" | undefined {
  const { store, profileId } = params;
  const canBill = storedProfileCanBill(store, profileId);
  if (
    accountUseRefusal(store, profileId) ||
    !(canBill || params.chatCanBill || perUseModelsServed(store, profileId).length > 0)
  ) {
    return undefined;
  }
  const cfg = loadConfig();
  const provider = store.profiles[profileId]?.provider;
  let unread = false;
  const bills = HARNESS_IDS.filter((harness) => isEndpointRoutedHarness(harness)).some((harness) => {
    try {
      // One that bills joins a list by itself only while it is on for chat, which the row says; any other counts where the agent runs on its provider.
      const listed = canBill ? listEntry(harness, profileId) : undefined;
      if (canBill && !listed) {
        return false;
      }
      // Its yes is for chats of agents on that harness; any other chat has it on its place for chat, which the row says.
      const agents = agentsOn(harness).filter((agent) =>
        canBill ? agent.poolHarness === harness : runsOn(agent, provider, cfg),
      );
      if (agents.length === 0) {
        return false;
      }
      const allowed = canBill
        ? listed?.yes?.phrase === billingPhraseOfStoredProfile(store, profileId) &&
          listed.yes.fingerprint === credentialIdentity(store, profileId)
        : hasAllowedPerUseModel(store, profileId) && !keptForPick(store, profileId);
      if (allowed && inPoolForHarness(harness, profileId)) {
        return true;
      }
      const { scopes, complete } = scopesOf(agents);
      unread ||= !complete;
      return scopes.some(({ poolHarness, scope }) =>
        // As a chat of that agent in that project: the project's pool or its own, else its harness's pool or list.
        readEffectiveHarnessListedAccounts({ harness, poolHarness, scope, store, cfg }).some(
          (account) => account.profileId === profileId && pays(account),
        ),
      );
    } catch (error) {
      log.debug(`evt=harness-list-bills-unread harness=${harness} error=${String(error)}`);
      unread = true;
      return false;
    }
  });
  return bills ? "bills" : unread ? "unread" : undefined;
}

/** Whether a model that bills per use on the account has the operator's yes, or needs none. */
function hasAllowedPerUseModel(store: AuthProfileStore, profileId: string): boolean {
  const provider = store.profiles[profileId]?.provider;
  return perUseModelsServed(store, profileId).some(
    (model) => !modelWaitsForYes(store, profileId, "chat", model, provider),
  );
}

/** Whether a pool the operator could pick for a chat of the harness has the account. */
function inPoolForHarness(harness: HarnessId, profileId: string): boolean {
  return listAccountPools().some((pool) => {
    if (pool.disabledKinds?.chat === true || !pool.accountOrder.includes(profileId)) {
      return false;
    }
    const policy = resolvePoolAllowedHarnessesPolicy(pool);
    return policy.mode === "all-compatible" || (policy.mode === "restricted" && policy.harnesses.includes(harness));
  });
}

/** The account's entry in the harness's stored list. */
function listEntry(harness: string, profileId: string) {
  const read = readHarnessPoolRecordStrict(harness);
  if (read.status === "unavailable" || read.status === "malformed") {
    throw new Error(`the harness's stored list is ${read.status}`);
  }
  return read.status === "present" ? read.record.accounts.find((entry) => entry.profileId === profileId) : undefined;
}

type HarnessAgent = Pick<AgentHarnessRow, "harness" | "model" | "models" | "routingProfile"> & {
  /** Absent: any ordinary agent with no pool of its own. */
  agentId?: string;
  /** Whose pool or list pays when no project or agent names one (`resolveEffectiveHarnessPool`). */
  poolHarness: string;
};

/**
 * Every agent whose chats can run on the harness: its own, those set to run on it, those of another harness, and the
 * ordinary ones, whose last resort is Default Pool (`ordinary-agent-pool.ts`).
 */
function agentsOn(harness: HarnessId): HarnessAgent[] {
  const plain = { harness, model: null, models: [], routingProfile: null };
  const rows = listAgentHarnesses();
  const onHarness = new Set(rows.map((row) => normalizeAgentId(row.agentId)));
  const ordinary = Object.keys(listAgentPools()).filter((id) => !onHarness.has(id) && !isHarnessId(id));
  return [
    { ...plain, agentId: harness, poolHarness: harness },
    ...rows.map((row) =>
      row.harness === harness
        ? { ...row, poolHarness: harness }
        : { ...plain, agentId: row.agentId, models: row.models, poolHarness: row.harness },
    ),
    { ...plain, poolHarness: "arc" },
    ...ordinary.map((agentId) => ({ ...plain, agentId, poolHarness: "arc" })),
  ];
}

/** Whether the agent's sessions are served the models of this provider (`served-models.ts`), or may be started on one. */
function runsOn(agent: HarnessAgent, provider: string | undefined, cfg: PlayerOneConfig): boolean {
  const { providers } = readHarnessSessionCandidates({
    harness: agent.harness,
    cfg,
    ...(agent.model ? { pinned: agent.model } : {}),
    profile: agent.routingProfile,
  });
  const wanted = normalizeProviderIdForAuth(provider ?? "");
  return [...providers, ...agent.models.flatMap((ref) => chainEntryCandidate(ref)?.provider ?? [])].some(
    (one) => normalizeProviderIdForAuth(one) === wanted,
  );
}

/**
 * One scope for each pair of an agent's own pool and a project's pools, so many agents and projects are few reads. Not
 * `complete` when the projects' pools can't be read.
 */
function scopesOf(agents: readonly HarnessAgent[]): {
  scopes: Array<{ poolHarness: string; scope: HarnessPoolScope }>;
  complete: boolean;
} {
  const agentPools = listAgentPools();
  const byPool = new Map(
    agents.map((agent) => {
      const own = agent.agentId ? agentPools[normalizeAgentId(agent.agentId)] : undefined;
      return [`${agent.poolHarness}\u0000${own ?? ""}`, agent] as const;
    }),
  );
  const read = listProjectPoolBindingsStrict();
  const byPolicy = new Map([
    ["", DEFAULT_PROJECT_ID],
    ...(read.status === "present" ? read.projects : []).map(
      ({ id, defaultPoolId, allowedPools }) =>
        [id === DEFAULT_PROJECT_ID ? "" : JSON.stringify([defaultPoolId, allowedPools]), id] as const,
    ),
  ]);
  return {
    scopes: [...byPool.values()].flatMap(({ agentId, poolHarness }) =>
      [...byPolicy.values()].map((projectId) => ({
        poolHarness,
        scope: { projectId, ...(agentId ? { agentId } : {}) },
      })),
    ),
    complete: read.status === "present",
  };
}

function pays(account: HarnessListedAccount): boolean {
  if (account.needsOk || account.onlyWhenPicked) {
    return false;
  }
  // One that bills counts on the list's own yes; a pool's member on its place for chat is on the chat row.
  return (
    !account.canBill || (account.yes?.phrase === account.phrase && account.yes.fingerprint === account.fingerprint)
  );
}
