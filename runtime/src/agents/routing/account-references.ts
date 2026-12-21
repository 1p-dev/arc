/**
 * Everything stored outside the credential store that names one account by its id: the routing table's chains (every
 * named list, every rule's own chain, the default), harness agents' allowed and chosen models, pools' account order and
 * sign-in lists, and migration redirects. These are the same places a removal's clean-up
 * (`profiles.ts` `cleanRoutingAfterRemoval`) rewrites, read the same way, so a caller that refuses while any is named
 * (`forgetSignInHome`, Frank's D-1221 "refuse and name the fix, don't silently move") and the clean-up can never
 * disagree on what counts. Reads only; never writes.
 */

import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { listAgentHarnesses, type AgentHarnessRow } from "../agent-harness/store.js";
import { readMigratedModelRefs, readMigratedProfiles } from "./migration-redirects.js";
import { listAccountPools, type AccountPool } from "./pools-store.js";
import { accountsNamedInRouting, chainEntryProfile, routingNamingAccounts } from "./removed-account-entries.js";
import { readRoutingTable } from "./store.js";

export type AccountReferences = {
  /** Named routing lists whose models name it (a rule or an agent's routing profile may use them). */
  routingLists: string[];
  /** Rule ids whose chain names it, directly or through the list they use. */
  routingRules: string[];
  /** The default chain names it. */
  defaultChain: boolean;
  /** Harness agents whose allowed `models` or chosen `model` names it. */
  harnessAgents: string[];
  /** Pools naming it, in their account order or their sign-in list (`harnessSignInRefs`), by name. */
  pools: string[];
  /** Pools whose sign-in list cannot be read, so may name it, by name. */
  unreadablePools: string[];
  /** Migration redirects (old to new account, or old to new model reference) on either side of which it stands. */
  redirects: number;
};

export type AccountReferenceReads = {
  readTable: () => ModelRoutingConfig;
  listHarnesses: () => Array<Pick<AgentHarnessRow, "agentId" | "models" | "model">>;
  listPools: () => Array<
    Pick<AccountPool, "id" | "name" | "accountOrder" | "harnessSignInRefs" | "harnessSignInRefsError">
  >;
  readRedirects: () => { profiles: ReadonlyMap<string, string>; modelRefs: ReadonlyMap<string, string> };
};

export const LIVE_ACCOUNT_REFERENCE_READS: AccountReferenceReads = {
  readTable: readRoutingTable,
  listHarnesses: listAgentHarnesses,
  listPools: listAccountPools,
  readRedirects: () => ({ profiles: readMigratedProfiles(), modelRefs: readMigratedModelRefs() }),
};

const names = (entry: unknown, profileId: string): boolean =>
  typeof entry === "string" && chainEntryProfile(entry) === profileId;

/** Where `profileId` is named outside the credential store. Throws when a place cannot be read: a caller fails closed. */
export function findAccountReferences(
  profileId: string,
  reads: AccountReferenceReads = LIVE_ACCOUNT_REFERENCE_READS,
): AccountReferences {
  const table = reads.readTable();
  const named = accountsNamedInRouting(table).has(profileId);
  const routing = named ? routingNamingAccounts(table, new Set([profileId])) : { rules: [], defaultChain: false };
  const routingLists = named
    ? Object.entries(table.lists ?? {})
        .filter(([, list]) => (list.models ?? []).some((entry) => names(entry, profileId)))
        .map(([id]) => id)
    : [];
  const harnessAgents = reads
    .listHarnesses()
    .filter((row) => row.models.some((entry) => names(entry, profileId)) || names(row.model, profileId))
    .map((row) => row.agentId);
  const pools: string[] = [];
  const unreadablePools: string[] = [];
  for (const pool of reads.listPools()) {
    if (pool.accountOrder?.includes(profileId) || pool.harnessSignInRefs?.includes(profileId)) {
      pools.push(pool.name || pool.id);
    } else if (pool.harnessSignInRefsError !== undefined) {
      unreadablePools.push(pool.name || pool.id);
    }
  }
  const redirectReads = reads.readRedirects();
  let redirects = 0;
  for (const [from, to] of redirectReads.profiles) {
    if (from === profileId || to === profileId) {
      redirects += 1;
    }
  }
  for (const [from, to] of redirectReads.modelRefs) {
    if (names(from, profileId) || names(to, profileId)) {
      redirects += 1;
    }
  }
  return {
    routingLists,
    routingRules: routing.rules,
    defaultChain: routing.defaultChain,
    harnessAgents,
    pools,
    unreadablePools,
    redirects,
  };
}

/** True when nothing outside the credential store names the account. */
export function hasNoAccountReferences(refs: AccountReferences): boolean {
  return (
    refs.routingLists.length === 0 &&
    refs.routingRules.length === 0 &&
    !refs.defaultChain &&
    refs.harnessAgents.length === 0 &&
    refs.pools.length === 0 &&
    refs.unreadablePools.length === 0 &&
    refs.redirects === 0
  );
}
