import { perUseModelsServed } from "../../agents/auth-profiles/per-use-models.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { evaluateAvailability } from "../../agents/availability/evaluate.js";
import { canonicalModelKey } from "../../agents/model-key.js";
import { DEFAULT_ACCOUNT_POOL_ID, listAccountPools } from "../../agents/routing/pools-store.js";
import type { AvailabilityReasonCode } from "../../canon/availability-verdict.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import type { KindProviders } from "./kind-positions.js";

/** The verdicts on a model Arc uses by itself: ready, or kept only by a rest, an outage or a sign-in that lapsed. */
const USED_BY_ITSELF: ReadonlySet<AvailabilityReasonCode> = new Set([
  "ready",
  "cooldown_account",
  "cooldown_account_model",
  "connection_unreachable",
  "auth_expired",
]);

/**
 * The models that bill per use on an account that itself can't add to a bill (one set so on a router on Flat rate or
 * Free, or a local Ollama's cloud model), where Arc uses them by itself for `kind`. The account's own Used for row says how the account bills, so these are named
 * beside it. Whether a model is used is the availability verdict's answer, asked in each pool that holds the account.
 */
export function billingModelsUsedByItself(params: {
  store: AuthProfileStore;
  profileId: string;
  kind: RoutingKind;
  orders: ReadonlyMap<RoutingKind, KindProviders>;
}): string[] {
  const { store, profileId, kind } = params;
  const provider = store.profiles[profileId]?.provider;
  const perUse = perUseModelsServed(store, profileId);
  if (!provider || perUse.length === 0) {
    return [];
  }
  const pools = listAccountPools();
  const poolIds = pools.filter((pool) => pool.accountOrder.includes(profileId)).map((pool) => pool.id);
  if (!pools.some((pool) => pool.id === DEFAULT_ACCOUNT_POOL_ID)) {
    // Default Pool with no row of its own yet: the verdict knows what it holds.
    poolIds.push(DEFAULT_ACCOUNT_POOL_ID);
  }
  // A rest is answered before the place, the yes and the model's switch, so the verdict is asked as if none rested.
  const rested = { ...store, usageStats: undefined };
  // The kind's list, where it lists models, is Default Pool's view: it says which of them a call there would try.
  const listed = params.orders.get(kind)?.automaticModels?.map(comparable);
  return perUse.filter((model) =>
    poolIds.some((poolId) => {
      if (poolId === DEFAULT_ACCOUNT_POOL_ID && listed && !listed.includes(comparable(`${provider}/${model}`))) {
        return false;
      }
      const verdict = evaluateAvailability(
        { kind, modelRef: { provider, model }, profileId, poolId, caller: "automatic" },
        { store: rested },
      );
      return USED_BY_ITSELF.has(verdict.reason) && verdict.accounts.some((account) => account.canBill);
    }),
  );
}

/** Overrides match a model id in any letter case, so the keys are compared that way too. */
const comparable = (key: string): string => canonicalModelKey(key).toLowerCase();
