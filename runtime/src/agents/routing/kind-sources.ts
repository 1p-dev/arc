import type { NotRoutableReason } from "../../canon/account-routability.js";
import type { AvailabilityVerdict } from "../../canon/availability-verdict.js";
import { MODEL_ACCOUNT_REFUSAL_TTL_MS } from "../../canon/model-account-refusal.js";
import { isModelRefusedForKind, isRefusalKind } from "../../canon/model-kind-refusal.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import { blendedPricePerMillion } from "../../catalog/catalogue-format.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { needsOkAccountOf, type ProviderRoutability, providerRoutability } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { createBatchAvailabilityEvaluator, type EvaluateAvailabilityDeps } from "../availability/evaluate.js";
import { accountsServeModel } from "../providers/github-copilot-models.js";
import { everyAccountDeclinesModel, newDefaultWouldBill } from "../providers/model-declined-by-accounts.js";
import { describeNotInPool } from "../providers/provider-access-message.js";
import { poolIdOfCall, refusalMayNameAccounts, type TurnContextInput } from "../turn-use-scope.js";
import { noteNeedsOk } from "./consent-held.js";
import { isTurnedOff, type KindRow, type ListedKind, type KindStoredLists } from "./kind-resolver.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  deriveProviderOrderFromPool,
  isHardPoolFenceId,
  readAccountPool,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "./pools-store.js";
import { modelRefusedSince, readKindLists, readOperatorIgnoredModelKeys, readRoutingTable } from "./store.js";

/**
 * What a kind's row builder reads besides the rows (routable model lists plan,
 * phase 5): what the operator placed in the kind's lists, the operator's
 * provider order and the models the operator ignored. A caller hands these in
 * as values, so a test, a page and a call all ask the resolver the same
 * question; production reads the routing store.
 */
export type KindSources = {
  stored: () => KindStoredLists;
  providerOrder: () => readonly string[];
  ignored: () => ReadonlySet<string>;
};

/**
 * The production readers. The provider order is that of the pool the call pays from (`poolIdOfCall`: the turn's own
 * pool), read when the sources are made, so a chat's jobs try its own pool's accounts first; with no chat, Default's.
 */
export function productionKindSources(
  kind: ListedKind,
  options?: { poolId?: string; turnContext?: TurnContextInput; authStore?: AuthProfileStore; agentDir?: string },
): KindSources {
  const poolId = poolIdOfCall(options);
  return {
    stored: () => readKindLists(kind),
    providerOrder: () => {
      try {
        const legacy = readRoutingTable().providerOrder ?? [];
        const pool = readAccountPool(poolId ?? DEFAULT_ACCOUNT_POOL_ID);
        if (!pool || pool.accountOrder.length === 0) {
          return legacy;
        }
        let store = options?.authStore;
        if (!store) {
          try {
            store = ensureAuthProfileStore(options?.agentDir ?? resolvePlayerOneCodingAgentDir(), {
              allowKeychainPrompt: false,
            });
          } catch {
            store = undefined;
          }
        }
        const fromPool = deriveProviderOrderFromPool(
          pool.accountOrder,
          store ? (profileId) => store?.profiles?.[profileId]?.provider : undefined,
        );
        if (fromPool.length === 0) {
          return legacy;
        }
        const seen = new Set(fromPool);
        return [...fromPool, ...legacy.filter((provider) => !seen.has(provider))];
      } catch {
        // No routing store (embedded and test contexts): no operator order.
        return [];
      }
    },
    ignored: readOperatorIgnoredModelKeys,
  };
}

/**
 * The provider order of the named pool the call pays from, or undefined on Default Pool and with no chat: for the kinds
 * that still read the installation's older provider order there (web search, transcription).
 */
export function namedPoolProviderOrder(
  kind: ListedKind,
  turnContext?: TurnContextInput,
): readonly string[] | undefined {
  const poolId = poolIdOfCall({ turnContext });
  return isHardPoolFenceId(poolId) ? productionKindSources(kind, { poolId }).providerOrder() : undefined;
}

/**
 * Whether the operator turned `key` off for `kind` (its "off" switch): the one
 * question every path that runs a row named on purpose asks before it runs it,
 * so a call, an agent's own voice or the operator's pick is refused there with
 * `turnedOffRefusal`. A store that cannot be read turns nothing off.
 */
export function isTurnedOffForKind(kind: ListedKind, key: string, sources?: Pick<KindSources, "stored">): boolean {
  return isTurnedOff((sources ?? productionKindSources(kind)).stored(), key);
}

/** A stored key as `provider` and `model`, or undefined when it has no model part. */
export function splitKindKey(key: string): { provider: string; model: string } | undefined {
  const slash = key.indexOf("/");
  return slash > 0 && slash < key.length - 1
    ? { provider: key.slice(0, slash), model: key.slice(slash + 1) }
    : undefined;
}

/**
 * A kind's catalogue `rows` with the rows the operator wrote by hand after
 * them: a model the catalogue does not list, on a provider that serves the
 * kind (a custom connection, Ollama). Every key the operator set makes one, the
 * order's and each switch's alike, so a key held only by its switch (turned
 * off, then left out by a later order write) is still a row: drawn under
 * Turned off with Turn back on, and refused when a call names it.
 * `providerOf` answers the row's provider for a key's provider part, or
 * undefined when that provider does not serve the kind.
 */
export function withHandWrittenRows(
  rows: readonly KindRow[],
  stored: KindStoredLists,
  providerOf: (provider: string) => string | undefined,
): KindRow[] {
  const all = [...rows];
  const known = new Set(rows.map((row) => row.key));
  for (const key of [...stored.routable, ...stored.notRoutable, ...(stored.allowed ?? []), ...(stored.off ?? [])]) {
    const parts = splitKindKey(key);
    const provider = parts ? providerOf(parts.provider) : undefined;
    if (provider && !known.has(key)) {
      known.add(key);
      all.push({ key, provider, tier: 9, offeredOnly: true });
    }
  }
  return all;
}

/** A row's blended list price, or undefined when the catalogue gives none. */
function listPrice(key: string): number | undefined {
  const parts = splitKindKey(key);
  const row = parts && curatedRowsForProvider(parts.provider).find((entry) => entry.id === parts.model);
  return row?.cost ? blendedPricePerMillion(row.cost) : undefined;
}

/** The accounts a named pool holds: none for one that is missing or can't be read. */
function accountsOfPool(poolId: string, readPool: EvaluateAvailabilityDeps["readPool"]): ReadonlySet<string> {
  try {
    return new Set((readPool ?? readAccountPool)(poolId)?.accountOrder ?? []);
  } catch {
    return new Set();
  }
}

/** The account level of a kind's rows, as the kind resolver takes it (`KindFacts`). */
export type KindAccountFacts = {
  accountReason: (row: Pick<KindRow, "provider"> & { key?: string }) => NotRoutableReason | undefined;
  accountCanBill: (row: Pick<KindRow, "provider"> & { key?: string }) => boolean;
  /** The account the operator's OK would allow for the kind, for a row held for it. */
  needsOkAccount: (row: Pick<KindRow, "provider"> & { key?: string }) => string | undefined;
  noteNeedsOk: (row: Pick<KindRow, "key">) => void;
  /** Why the row's account does not serve its model (GitHub Copilot's plan), or undefined when it does. */
  modelUnserved?: (row: Pick<KindRow, "key" | "provider">) => string | undefined;
  /** The provider refused the row's model within the last day, for this kind or for chat (images and PDFs alone). */
  modelRefused?: (row: Pick<KindRow, "key" | "provider">) => boolean;
  /** Whether `row` may answer for `refused`, as chat's rule has it: for no more money, by the catalogue's prices. */
  noDearer?: (row: Pick<KindRow, "key">, refused: Pick<KindRow, "key">) => boolean;
  /** Whether the credential store could be read: unreadable, every answer above reads "kept nothing out". */
  storeReadable: () => boolean;
};

/**
 * THE account level of every kind's rows (routing experience, lane 3): whether
 * the row's provider has an account Player One may use by itself for `kind`,
 * from the place stored for that kind (`providerRoutability`, the one reader),
 * and whether the accounts that keep it out can add to a bill. A kind's file
 * never computes the verdict itself: it spreads these into the kind resolver's
 * facts, and an allowed model is lifted above a kept-out account there only
 * when that account cannot bill (canon `resolveRowRoutability`); one that can
 * waits for the operator's OK, logged once per boot (`noteNeedsOk`).
 *
 * A provider with no stored account (a keyless endpoint, the platform's own
 * transcriber, the voice that needs no key) has nothing to keep out. A store
 * that cannot be read keeps nothing out either, so a read error never strips
 * an instance of its providers: the provider access seam still refuses the
 * call. Read once for each provider and call.
 *
 * THE CHAT'S POOL DECIDES: the pool is the one the call pays from (`poolIdOfCall`), as the provider access seam reads
 * it. In a chat on a named pool only that pool's accounts and switches count; one that can't be read holds no account,
 * so every stored account is passed over and none of Default's stands in. With no chat it is Default Pool.
 */
export function kindAccountFacts(params: {
  kind: RoutingKind;
  /** The credential store in hand. Absent: the agent's own, read when first asked. */
  authStore?: AuthProfileStore;
  agentDir?: string;
  /** The turn the choice is for, when the caller holds it and is not in its scope. */
  turnContext?: TurnContextInput;
  /** The chat's pool, for a caller outside any turn: the turn's own wins. With neither, Default Pool. */
  poolId?: string;
  /** Optional pool reader override for tests (defaults to `readAccountPool`). */
  readPool?: EvaluateAvailabilityDeps["readPool"];
}): KindAccountFacts & { availability: (row: Pick<KindRow, "key" | "provider">) => AvailabilityVerdict | undefined } {
  const poolId = poolIdOfCall(params);
  const hidePoolName = poolId !== undefined && !refusalMayNameAccounts(params.turnContext);
  let store: AuthProfileStore | null | undefined = params.authStore;
  const readStore = (): AuthProfileStore | undefined => {
    if (store === undefined) {
      try {
        store = ensureAuthProfileStore(params.agentDir ?? resolvePlayerOneCodingAgentDir(), {
          allowKeychainPrompt: false,
        });
      } catch {
        store = null;
      }
    }
    return store ?? undefined;
  };
  // A named pool's own accounts, read once; undefined on Default Pool and with no chat, where every account counts.
  let poolAccounts: ReadonlySet<string> | undefined;
  const readPoolAccounts = (): ReadonlySet<string> | undefined => {
    if (poolId !== undefined && isHardPoolFenceId(poolId)) {
      poolAccounts ??= accountsOfPool(poolId, params.readPool);
    }
    return poolAccounts;
  };
  let storeInPool: AuthProfileStore | undefined;
  const readStoreInPool = (): AuthProfileStore | undefined => {
    const accounts = readStore();
    const inPool = readPoolAccounts();
    if (!accounts || !inPool) {
      return accounts;
    }
    storeInPool ??= {
      ...accounts,
      profiles: Object.fromEntries(Object.entries(accounts.profiles ?? {}).filter(([id]) => inPool.has(id))),
    };
    return storeInPool;
  };
  const modelIdOf = (row: { key?: string }): string | undefined =>
    typeof row.key === "string" ? splitKindKey(row.key)?.model : undefined;
  const verdicts = new Map<string, ProviderRoutability | undefined>();
  const verdictOf = (provider: string, modelId?: string): ProviderRoutability | undefined => {
    const cacheKey = modelId ? `${provider}\u0000${modelId.trim().toLowerCase()}` : provider;
    if (!verdicts.has(cacheKey)) {
      const accounts = readStore();
      const inPool = readPoolAccounts();
      verdicts.set(
        cacheKey,
        accounts
          ? providerRoutability({
              store: accounts,
              provider,
              kind: params.kind,
              ...(modelId ? { modelId } : {}),
              ...(inPool ? { poolAccounts: inPool } : {}),
            })
          : undefined,
      );
    }
    return verdicts.get(cacheKey);
  };
  const availabilityCache = new Map<string, AvailabilityVerdict | undefined>();
  // Call-local batch evaluator and virtual-provider set: snapshotted once for
  // this `kindAccountFacts` call only, never shared across calls.
  let batchEvaluator: ReturnType<typeof createBatchAvailabilityEvaluator> | undefined;
  let virtualProviders: ReadonlySet<string> | undefined;
  const availabilityOf = (row: Pick<KindRow, "key" | "provider">): AvailabilityVerdict | undefined => {
    const model = splitKindKey(row.key)?.model;
    if (!model) {
      return undefined;
    }
    const cacheKey = `${row.provider}\u0000${model.trim().toLowerCase()}`;
    if (!availabilityCache.has(cacheKey)) {
      const accounts = readStore();
      if (!accounts) {
        availabilityCache.set(cacheKey, undefined);
      } else {
        if (!batchEvaluator) {
          batchEvaluator = createBatchAvailabilityEvaluator({
            kind: params.kind,
            ...(poolId ? { poolId } : {}),
            caller: "automatic",
            deps: {
              store: accounts,
              // Model-level switches/ignores are applied by `resolveKindOrder` itself from its stored lists.
              ignoredModelKeys: new Set(),
              modelSwitches: { allowed: [], blocked: [], off: [] },
              // Let keyless / provider-block checks stay handled by the kind's own `providerBlock`.
              providers: [],
              ...(params.readPool ? { readPool: params.readPool } : {}),
            },
          });
          const virtualSet = new Set<string>();
          for (const cred of Object.values(accounts.profiles ?? {})) {
            if (isVirtualAccountCredential(cred)) {
              virtualSet.add(cred.provider.trim().toLowerCase());
            }
          }
          virtualProviders = virtualSet;
        }
        const verdict = batchEvaluator({ provider: row.provider, model });
        // Only surface availability blocks when accounts actually exist for the provider or pool disables the kind,
        // and never block non-curated direct sign-in test/plugin adapters as `model_not_served_by_account` when the
        // provider has no virtual accounts.
        const hasVirtualAccount = virtualProviders?.has(row.provider.trim().toLowerCase()) ?? false;
        const suppress =
          (verdict.reason === "not_connected" && verdict.accounts.length === 0) ||
          (verdict.reason === "model_not_served_by_account" && !hasVirtualAccount);
        availabilityCache.set(cacheKey, suppress ? undefined : verdict);
      }
    }
    return availabilityCache.get(cacheKey);
  };
  const { kind } = params;
  // A new default gives way as a refused one does where none of the kind's accounts offers it, or where it would move the
  // kind's work onto a bill.
  const givesWay = (key: string): boolean => {
    const row = splitKindKey(key);
    if (!row) {
      return false;
    }
    const asked = {
      cfg: undefined,
      store: readStore() ?? null,
      provider: row.provider,
      modelId: row.model,
      kind,
      ...(poolId ? { poolId } : {}),
    };
    return everyAccountDeclinesModel(asked) || newDefaultWouldBill(asked);
  };
  return {
    availability: availabilityOf,
    accountReason: (row) => {
      const answer = verdictOf(row.provider, modelIdOf(row));
      if (answer && !answer.routable) {
        return answer.reason;
      }
      if (typeof row.key === "string") {
        const verdict = availabilityOf({ key: row.key, provider: row.provider });
        if (
          verdict &&
          !verdict.automatic &&
          (verdict.reason === "only_when_picked_account" || verdict.reason === "billing_hold")
        ) {
          return "placed_not_routable";
        }
      }
      return undefined;
    },
    // A model the account's plan does not serve (GitHub Copilot or a virtual account's servedModels/servedKinds)
    // or a capability disabled in the active pool is passed over so a kind's default never lands on it.
    modelUnserved: (row) => {
      const model = splitKindKey(row.key)?.model;
      if (!model) {
        return undefined;
      }
      if (!accountsServeModel(readStoreInPool(), row.provider, model)) {
        return "the account's plan does not serve this model";
      }
      const verdict = availabilityOf(row);
      if (
        verdict &&
        (verdict.reason === "model_not_served_by_account" ||
          verdict.reason === "disabled_capability_for_pool" ||
          verdict.reason === "disabled_upstream" ||
          verdict.reason === "not_in_pool")
      ) {
        if (hidePoolName) {
          // The verdict's sentence names the pool, which is the operator's to know.
          return verdict.reason === "not_in_pool"
            ? describeNotInPool({ provider: row.provider, outside: true })
            : "it can't be used in this chat";
        }
        return poolId === UNREADABLE_ACCOUNT_POOL_ID ? "this chat's account pools can't be read" : verdict.explanation;
      }
      return undefined;
    },
    ...(isRefusalKind(kind)
      ? {
          modelRefused: (row: Pick<KindRow, "key">) =>
            isModelRefusedForKind(kind, row.key) ||
            modelRefusedSince(row.key, Date.now() - MODEL_ACCOUNT_REFUSAL_TTL_MS) ||
            givesWay(row.key),
          noDearer: (row: Pick<KindRow, "key">, refused: Pick<KindRow, "key">) => {
            const [price, limit] = [listPrice(row.key), listPrice(refused.key)];
            // A price of 0 can be a price nobody listed: such a row stands in only for one that lists 0 too.
            return price !== undefined && limit !== undefined && price <= limit && (price > 0 || limit === 0);
          },
        }
      : {}),
    // Asked only of a kept-out row, whose answer was read: anything else is read as an account that can bill.
    accountCanBill: (row) => {
      const answer = verdictOf(row.provider, modelIdOf(row));
      return answer && !answer.routable ? answer.canBill : true;
    },
    needsOkAccount: (row) => {
      const accounts = readStore();
      const modelId = modelIdOf(row);
      const answer = verdictOf(row.provider, modelId);
      return accounts && answer ? needsOkAccountOf(accounts, answer, modelId, row.provider) : undefined;
    },
    noteNeedsOk: (row) => noteNeedsOk(params.kind, row.key),
    storeReadable: () => readStore() !== undefined,
  };
}
