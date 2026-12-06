/**
 * Routing entries that name a removed account by `@profile` (Use in Arc, T-1206, plan section 05, "A rule row whose
 * named account is removed"). When the operator removes an account, every routing rule, named list and the default
 * chain loses its `@profile` entries for that account, right after the credential store's own write and outside its
 * lock. A router sync that stops listing an account edits nothing (a router may drop one for a moment): the boot pass
 * cleans entries whose account is still gone. The model flags those entries alone caused ("not in the catalogue") are
 * cleared too.
 *
 * Only a removed account is cleaned. An entry naming an account switched off in Arc stays as written, and compile skips
 * it (`chain-accounts.ts`), so turning the account back on restores the rule exactly. A chain left with no entries is
 * kept empty: it reads "Select a model" as today, never a silent substitute.
 *
 * Never throws: a failure here leaves dead entries, which compile already drops with the true reason.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { ModelRoutingConfig, RoutingListRef } from "../../config/types.model-routing.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { modelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { clearCatalogueMissFlags, readRoutingTable, rewriteStoredModelChains } from "./store.js";

const log = createSubsystemLogger("model-router");

/** The event logged once per cleanup that changed something. */
export const REMOVED_ACCOUNT_ENTRIES_EVENT = "routing-removed-account-entries";

/** The account a chain entry names by `@profile`, if any. */
export function chainEntryProfile(entry: string): string | undefined {
  const { ref } = splitTrailingThinkingLevel(entry);
  return splitTrailingAuthProfile(ref).profile?.trim() || undefined;
}

/** The `provider/model` key of a chain entry, as the unavailable flags hold it, or undefined when it names none. */
function chainEntryModelKey(entry: string): string | undefined {
  const { ref } = splitTrailingThinkingLevel(entry);
  const model = splitTrailingAuthProfile(ref).model;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    return undefined;
  }
  return modelKey(model.slice(0, slash), model.slice(slash + 1));
}

/** The chain without the entries naming any of `removed`, or undefined when none does. */
export function withoutEntriesNaming(models: readonly string[], removed: ReadonlySet<string>): string[] | undefined {
  const kept = models.filter((entry) => {
    const profile = typeof entry === "string" ? chainEntryProfile(entry) : undefined;
    return profile === undefined || !removed.has(profile);
  });
  return kept.length === models.length ? undefined : kept;
}

function modelsOf(ref: RoutingListRef | undefined, lists: ModelRoutingConfig["lists"]): readonly string[] {
  if (!ref) {
    return [];
  }
  if ("list" in ref) {
    return lists?.[ref.list]?.models ?? [];
  }
  if ("models" in ref && Array.isArray(ref.models)) {
    return ref.models;
  }
  return [];
}

function chainsOf(table: ModelRoutingConfig): Array<readonly string[]> {
  return [
    ...Object.values(table.lists ?? {}).map((list) => list.models ?? []),
    ...(table.rules ?? []).map((rule) => modelsOf(rule.use, undefined)),
    modelsOf(table.default, undefined),
  ];
}

/** Every account the routing table names by `@profile`. */
export function accountsNamedInRouting(table: ModelRoutingConfig): Set<string> {
  const named = new Set<string>();
  for (const models of chainsOf(table)) {
    for (const entry of models) {
      const profile = typeof entry === "string" ? chainEntryProfile(entry) : undefined;
      if (profile) {
        named.add(profile);
      }
    }
  }
  return named;
}

/**
 * Which rules, and whether the default chain, name any of these accounts by `@profile`. A rule that uses a list counts
 * by the list's models.
 */
export function routingNamingAccounts(
  table: ModelRoutingConfig,
  profileIds: ReadonlySet<string>,
): { rules: string[]; defaultChain: boolean } {
  if (profileIds.size === 0) {
    return { rules: [], defaultChain: false };
  }
  const names = (models: readonly string[]) =>
    models.some((entry) => {
      const profile = typeof entry === "string" ? chainEntryProfile(entry) : undefined;
      return profile !== undefined && profileIds.has(profile);
    });
  return {
    rules: (table.rules ?? []).filter((rule) => names(modelsOf(rule.use, table.lists))).map((rule) => rule.id),
    defaultChain: names(modelsOf(table.default, table.lists)),
  };
}

export type RemovedAccountsCleanup = {
  /** The accounts whose entries were removed. */
  accounts: string[];
  /** The rules that named them. */
  rules: string[];
  /** Whether the default chain named them. */
  defaultChain: boolean;
  /** Chains rewritten (lists, rules, the default). */
  chains: number;
  /** "Not in the catalogue" flags cleared, for models only those entries named. */
  flagsCleared: string[];
};

export type RemovedAccountsCleanupDeps = {
  readTable: () => ModelRoutingConfig;
  rewriteChains: typeof rewriteStoredModelChains;
  clearFlags: typeof clearCatalogueMissFlags;
};

const PRODUCTION_DEPS: RemovedAccountsCleanupDeps = {
  readTable: readRoutingTable,
  rewriteChains: rewriteStoredModelChains,
  clearFlags: clearCatalogueMissFlags,
};

/**
 * Remove every `@profile` entry naming one of `removedProfileIds` from the routing table's rules, lists and default
 * chain, and clear the "not in the catalogue" flags of the models only those entries named. Undefined when nothing
 * named them, or when it failed (logged).
 */
export async function cleanRoutingOfRemovedAccounts(
  removedProfileIds: Iterable<string>,
  deps: RemovedAccountsCleanupDeps = PRODUCTION_DEPS,
): Promise<RemovedAccountsCleanup | undefined> {
  const removed = new Set([...removedProfileIds].map((id) => id.trim()).filter(Boolean));
  if (removed.size === 0) {
    return undefined;
  }
  try {
    const before = deps.readTable();
    const naming = routingNamingAccounts(before, removed);
    const named = accountsNamedInRouting(before);
    const accounts = [...removed].filter((id) => named.has(id));
    if (accounts.length === 0) {
      return undefined;
    }
    const deadModels = new Set<string>();
    for (const models of chainsOf(before)) {
      for (const entry of models) {
        const profile = typeof entry === "string" ? chainEntryProfile(entry) : undefined;
        const key = profile && removed.has(profile) ? chainEntryModelKey(entry) : undefined;
        if (key) {
          deadModels.add(key);
        }
      }
    }
    const chains = await deps.rewriteChains((models) => withoutEntriesNaming(models, removed));
    // A flag is cleared only for a model no entry left in the table still names: one a live entry names keeps its flag.
    const stillNamed = new Set<string>();
    for (const models of chainsOf(deps.readTable())) {
      for (const entry of models) {
        const key = typeof entry === "string" ? chainEntryModelKey(entry) : undefined;
        if (key) {
          stillNamed.add(key);
        }
      }
    }
    const flagsCleared = deps.clearFlags([...deadModels].filter((key) => !stillNamed.has(key)));
    log.info(
      `evt=${REMOVED_ACCOUNT_ENTRIES_EVENT} accounts=${accounts.length} rules=${naming.rules.length} default=${naming.defaultChain} chains=${chains} flagsCleared=${flagsCleared.length}`,
    );
    return { accounts, rules: naming.rules, defaultChain: naming.defaultChain, chains, flagsCleared };
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-failed error=${formatErrorMessage(err)}`);
    return undefined;
  }
}

/**
 * The boot pass: the same cleanup for every account the routing table names that the credential store no longer holds.
 * Cheap: one table read, and a write only when something is dead. Skipped when the store holds no accounts at all
 * (unreadable, or not yet set up), which would read every named account as removed.
 */
export async function cleanRoutingOfAccountsNotInStore(
  profileIdsInStore: ReadonlySet<string>,
  deps: RemovedAccountsCleanupDeps = PRODUCTION_DEPS,
): Promise<RemovedAccountsCleanup | undefined> {
  if (profileIdsInStore.size === 0) {
    return undefined;
  }
  let named: Set<string>;
  try {
    named = accountsNamedInRouting(deps.readTable());
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-failed error=${formatErrorMessage(err)}`);
    return undefined;
  }
  const dead = [...named].filter((id) => !profileIdsInStore.has(id));
  return dead.length > 0 ? cleanRoutingOfRemovedAccounts(dead, deps) : undefined;
}

/**
 * After the operator removed these accounts (`profiles.ts`; never a router sync): clean the routing table of
 * them, leaving any the runtime's store still holds (a removal from another agent's own store). Never throws.
 */
export async function cleanRoutingAfterAccountsRemoved(
  removedProfileIds: readonly string[],
  deps: RemovedAccountsCleanupDeps & { profileIdsInStore?: () => ReadonlySet<string> } = PRODUCTION_DEPS,
): Promise<RemovedAccountsCleanup | undefined> {
  if (removedProfileIds.length === 0) {
    return undefined;
  }
  try {
    // With per-agent credential stores an account gone from one may live in another: nothing is known removed.
    if (!deps.profileIdsInStore && !isAuthSingleStoreEnabled()) {
      return undefined;
    }
    const held = deps.profileIdsInStore
      ? deps.profileIdsInStore()
      : new Set(Object.keys(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles ?? {}));
    const cleaned = await cleanRoutingOfRemovedAccounts(
      removedProfileIds.filter((id) => !held.has(id)),
      deps,
    );
    if (cleaned && routingCleanedListener) {
      try {
        await routingCleanedListener(cleaned);
      } catch (err) {
        log.warn(`evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-unannounced error=${formatErrorMessage(err)}`);
      }
    }
    return cleaned;
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-failed error=${formatErrorMessage(err)}`);
    return undefined;
  }
}

/** Told of each cleanup after a removal, so the operator hears which rules changed (the gateway's bell notice). */
export type RoutingCleanedListener = (cleaned: RemovedAccountsCleanup) => void | Promise<void>;

let routingCleanedListener: RoutingCleanedListener | undefined;

/** Set (or, with none, clear) who is told of each cleanup after a removal. The gateway sets it at boot. */
export function setRoutingCleanedListener(listener?: RoutingCleanedListener): void {
  routingCleanedListener = listener;
}
