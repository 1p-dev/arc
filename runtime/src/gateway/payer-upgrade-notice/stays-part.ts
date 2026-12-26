/** The entry's part on a chat that stays on the account it moved to: for pools in which that, or its way back, is new. */

import { accountUsableInArc } from "../../agents/auth-profiles/account-use-refusal.js";
import { resolvePlacementStrategy } from "../../agents/auth-profiles/place-session-account.js";
import { accountKindOfStoredProfile, chatRoutabilityOfProfile } from "../../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import {
  type AccountPool,
  listAccountPools,
  resolvePoolAllowedHarnessesPolicy,
} from "../../agents/routing/pools-store.js";
import { openRoutingStoreHandle } from "../../agents/routing/store.js";
import { ENDPOINT_HARNESS_IDS } from "../../canon/harnesses/index.js";
import type { PoolHarnessId } from "../../canon/harnesses/pool-harnesses.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { listedAccountsFromPool } from "../harness-pool/effective-pool.js";
import { readHarnessPoolRecordStrict } from "../harness-pool/list-store.js";
import { LIMIT_STEP } from "./account-wording.js";
import { accountsBillingIn } from "./what-stays.js";
import { bullets, type EntryText } from "./wording.js";

type Accounts = { cfg: PlayerOneConfig; store: AuthProfileStore };

function poolAllows(pool: AccountPool, id: PoolHarnessId): boolean {
  const policy = resolvePoolAllowedHarnessesPolicy(pool);
  return policy.mode === "all-compatible" || (policy.mode === "restricted" && policy.harnesses.includes(id));
}

/** The coding harnesses whose chats can pay from the pool, whether or not one has a chat there now. */
const harnessesOn = (pool: AccountPool) => ENDPOINT_HARNESS_IDS.filter((id) => poolAllows(pool, id));

/** The pool's accounts Arc can use, now or after a pause that ends, where their provider allows a move between them. */
function movableAccounts(pool: AccountPool, store: AuthProfileStore): string[] {
  return pool.accountOrder.filter((id) => {
    const provider = store.profiles[id]?.provider;
    const paused = store.operatorDisabled?.[id];
    return (
      provider !== undefined &&
      accountUsableInArc(store, id) &&
      !(paused && paused.until === undefined) &&
      curatedProviderAccount(normalizeProviderIdForAuth(provider))?.noAccountRotation !== true
    );
  });
}

/** A chat on Arc now stays where it moved: two accounts of one provider serve chat there by themselves. */
function chatsOnArcMove(pool: AccountPool, ids: readonly string[], store: AuthProfileStore): boolean {
  const providers = ids
    .filter((profileId) => chatRoutabilityOfProfile({ store, profileId })?.routable === true)
    .map((id) => normalizeProviderIdForAuth(store.profiles[id].provider));
  return poolAllows(pool, "arc") && new Set(providers).size < providers.length;
}

/** A harness's chat stayed where it moved already. New is its way from an account that bills per use to a plan. */
function harnessGoesToPlan(
  pool: AccountPool,
  ids: readonly string[],
  harness: string,
  { cfg, store }: Accounts,
): boolean {
  const read = readHarnessPoolRecordStrict(harness);
  const serving = listedAccountsFromPool({
    pool: { ...pool, accountOrder: [...ids] },
    harness,
    store,
    cfg,
    record: read.status === "present" ? read.record : undefined,
  }).filter(({ needsOk, onlyWhenPicked }) => !needsOk && !onlyWhenPicked);
  const accounts = serving.map(({ profileId, provider }) => ({
    provider: normalizeProviderIdForAuth(provider),
    kind: accountKindOfStoredProfile(store, profileId),
  }));
  // Where the pool fills in order, an account that bills and stands first is where its chats are meant to be.
  const inOrder = resolvePlacementStrategy(cfg, { poolId: pool.id }) === "fill";
  return accounts.some(
    (key, at) =>
      key.kind === "api" &&
      accounts.some(
        (plan, planAt) =>
          plan.provider === key.provider &&
          (plan.kind === "subscription" || plan.kind === "included") &&
          (!inOrder || planAt < at),
      ),
  );
}

export function poolsWhereChatsMove(pools: readonly AccountPool[], accounts: Accounts): AccountPool[] {
  return pools.filter((pool) => {
    if (pool.disabledKinds?.chat === true) {
      return false;
    }
    const ids = movableAccounts(pool, accounts.store);
    return (
      chatsOnArcMove(pool, ids, accounts.store) ||
      harnessesOn(pool).some((harness) => harnessGoesToPlan(pool, ids, harness, accounts))
    );
  });
}

export function chatStaysText(since: string, billing: string[]): EntryText {
  const lines = [
    `When a chat's account can't answer, another account in its pool can take over. Since the update on ${since}, the chat then stays on that account while it can answer and has room, so that account pays. Before, a chat on Arc could go back by itself; coding-harness chats already stayed.`,
    "If, after the update, a chat starts on or moves to an account that bills per use only because no plan could answer, it can go to a plan of the same provider in its pool once one can answer. A chat that was on such an account before the update may stay on it.",
    "To avoid going back and forth, a plan that has taken a chat back once takes it again only after its limit has reset. If Arc doesn't know when that is, it tries the plan at most every 5 hours while the chat is in use.",
    "An account you picked for a chat stays that chat's account. When it can't answer, another account may pay for that turn.",
  ];
  return {
    question: "An update changed who pays when an account can't answer",
    context: `**When a chat's account can't answer**\n\n${bullets(lines)}`,
    step: LIMIT_STEP,
    payers: { billing },
  };
}

/** Undefined where no pool has such a chat. */
export function staysPartOf(all: readonly AccountPool[], accounts: Accounts, updatedOn: string): EntryText | undefined {
  const pools = poolsWhereChatsMove(all, accounts);
  const billing = pools.flatMap((pool) => accountsBillingIn(pool.id, harnessesOn(pool), all, accounts.store));
  return pools.length > 0 ? chatStaysText(updatedOn, [...new Set(billing)]) : undefined;
}

export async function readStaysPart(deps: { cfg: PlayerOneConfig; updatedOn: string }): Promise<EntryText | undefined> {
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  if (!openRoutingStoreHandle() || getAuthStoreLoadError()) {
    throw new Error("routing or accounts can't be read");
  }
  return staysPartOf(listAccountPools(), { cfg: deps.cfg, store }, deps.updatedOn);
}
