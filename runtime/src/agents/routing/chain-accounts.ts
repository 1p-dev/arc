/**
 * What a routing chain's `@profile` entries meet in the credential store (Use in Arc, T-1206, plan section 05): an
 * account that is no longer there (`account_removed`), or one switched off in Arc (`not_used_in_arc`). Compile
 * (`router.ts` `compileChain`) asks this before the catalogue, so a removed router account reads as removed, never as
 * "not in the model catalogue", and never marks its model unavailable.
 *
 * Read once per store generation (`getAuthProfileStoreGeneration`, bumped on every in-process store write), and folded
 * into the compiled routes' cache key as `key`, so a removal or a switch recompiles the chains at once and an ordinary
 * write (usage, cooldowns) leaves the compiled routes alone.
 *
 * Fails open: with no store, or a store holding no accounts at all (unreadable, or a test's synthetic config), nothing
 * is dropped here and the later per-row checks decide as before.
 */

import { createHash } from "node:crypto";
import { accountUsableInArc } from "../auth-profiles/account-use-refusal.js";
import { isAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { ensureAuthProfileStore, getAuthProfileStoreGeneration } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";

export type ChainAccountRefusal = "account_removed" | "not_used_in_arc";

export type ChainAccountFacts = {
  /** Changes whenever an answer below could: the cache key's account part. */
  key: string;
  refusal: (profileId: string) => ChainAccountRefusal | undefined;
};

/** Nothing known: no entry is dropped for its account here. */
export const NO_CHAIN_ACCOUNT_FACTS: ChainAccountFacts = { key: "", refusal: () => undefined };

/**
 * The facts over a store in hand. `removals: false` answers only `not_used_in_arc`: with per-agent credential stores
 * (`PLAYER_ONE_AUTH_SINGLE_STORE` off) an account missing from this one may live in an agent's own.
 */
export function chainAccountFactsFromStore(
  store: AuthProfileStore | null | undefined,
  opts: { removals?: boolean } = {},
): ChainAccountFacts {
  const ids = Object.keys(store?.profiles ?? {});
  if (!store || ids.length === 0) {
    return NO_CHAIN_ACCOUNT_FACTS;
  }
  const present = new Set(ids);
  const off = new Set(ids.filter((profileId) => !accountUsableInArc(store, profileId)));
  const removals = opts.removals !== false;
  const key = createHash("sha256")
    .update(removals ? "removals\u0000" : "")
    .update(ids.toSorted().join("\n"))
    .update("\u0000")
    .update([...off].toSorted().join("\n"))
    .digest("hex")
    .slice(0, 16);
  return {
    key,
    refusal: (profileId) => {
      if (!present.has(profileId)) {
        return removals ? "account_removed" : undefined;
      }
      return off.has(profileId) ? "not_used_in_arc" : undefined;
    },
  };
}

let held: { generation: number; facts: ChainAccountFacts } | undefined;

/** The facts read from the runtime's credential store, once per store generation. */
export function readChainAccountFacts(): ChainAccountFacts {
  const generation = getAuthProfileStoreGeneration();
  if (held?.generation === generation) {
    return held.facts;
  }
  let store: AuthProfileStore | null = null;
  try {
    store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    store = null;
  }
  const facts = chainAccountFactsFromStore(store, { removals: isAuthSingleStoreEnabled() });
  held = { generation, facts };
  return facts;
}

/** Forget the held facts (router cache flush, tests). */
export function resetChainAccountFacts(): void {
  held = undefined;
}
