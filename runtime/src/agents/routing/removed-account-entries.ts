/**
 * Routing entries that name a removed account by `@profile` (Use in Arc, T-1206, plan section 05, "A rule row whose
 * named account is removed"). When the operator removes an account, every routing rule, named list and the default
 * chain loses its `@profile` entries for that account, right after the credential store's own write and outside its
 * lock. The boot pass cleans entries whose account was removed in Arc and is still gone. An account its router stops
 * listing edits nothing, then or at start. The model flags those entries alone caused ("not in the catalogue") are
 * cleared too.
 *
 * Only a removed account is cleaned. An entry naming an account switched off in Arc stays as written, and compile skips
 * it (`chain-accounts.ts`), so turning the account back on restores the rule exactly. A chain left with no entries is
 * kept empty: it reads "Select a model" as today, never a silent substitute.
 *
 * Never throws: a failure here leaves dead entries, which compile already drops with the true reason.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { isVirtualAccountProfileId } from "../../canon/machine-sign-in.js";
import { isPlayerOneTrialProvider } from "../../canon/player-one-plans.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import type { ModelRoutingConfig, RoutingListRef } from "../../config/types.model-routing.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { ensureAuthProfileStore, getAuthStoreLoadError, loadAuthProfileStore } from "../auth-profiles/store.js";
import { modelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderId } from "../provider-id.js";
import { parseVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";
import { pruneMigrationRedirects, type PruneMigrationRedirectsResult } from "./migration-redirects.js";
import { isRemovedAccount } from "./removed-accounts.js";
import {
  clearCatalogueMissFlags,
  deleteProviderModelRows,
  readRoutingTable,
  rewriteStoredModelChains,
} from "./store.js";

const log = createSubsystemLogger("model-router");

/** The event logged once per cleanup that changed something. */
export const REMOVED_ACCOUNT_ENTRIES_EVENT = "routing-removed-account-entries";
/** The event logged once per provider-level routing cleanup after an operator removal. */
export const REMOVED_PROVIDER_ENTRIES_EVENT = "routing-removed-provider-entries";

/** The account a chain entry names by `@profile`, if any. */
export function chainEntryProfile(entry: string): string | undefined {
  const { ref } = splitTrailingThinkingLevel(entry);
  return splitTrailingAuthProfile(ref).profile?.trim() || undefined;
}

/** The normalized provider id of a `provider/model` chain entry, or undefined when it names none. */
export function chainEntryProvider(entry: string): string | undefined {
  const { ref } = splitTrailingThinkingLevel(entry);
  const model = splitTrailingAuthProfile(ref).model;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    return undefined;
  }
  return normalizeProviderId(model.slice(0, slash));
}

/**
 * Unique normalized upstream provider ids of any virtual (`<upstream>:via:<adapter>:<prefix>`) profiles
 * in `profileIds`. Direct and router-connection profile ids are ignored.
 */
export function upstreamProvidersOfVirtualProfiles(profileIds: readonly string[]): string[] {
  const providers = new Set<string>();
  for (const profileId of profileIds) {
    const parsed = parseVirtualAccountProfileId(profileId);
    if (!parsed) {
      continue;
    }
    const normalized = normalizeProviderId(parsed.provider);
    if (normalized) {
      providers.add(normalized);
    }
  }
  return [...providers];
}

/** The `provider/model` key of a chain entry, as the unavailable flags hold it, or undefined when it names none. */
export function chainEntryModelKey(entry: string): string | undefined {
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

/**
 * The chain without fallback (non-first) entries naming any of `removed`, or undefined when none does.
 * The primary entry at index 0 is kept so compile always sees a removed primary and fails closed.
 */
export function withoutFallbackEntriesNaming(
  models: readonly string[],
  removed: ReadonlySet<string>,
): string[] | undefined {
  const kept = models.filter((entry, index) => {
    if (index === 0) {
      return true;
    }
    const profile = typeof entry === "string" ? chainEntryProfile(entry) : undefined;
    return profile === undefined || !removed.has(profile);
  });
  return kept.length === models.length ? undefined : kept;
}

/** Whether a chain's first entry stays in it although its provider was removed. */
type KeepsFirstEntry = (entry: string) => boolean;

/** Whether the entry at `index` of a chain goes with one of `removedProviders`. */
function goesWithProvider(
  entry: string,
  index: number,
  removedProviders: ReadonlySet<string>,
  keepsFirst: KeepsFirstEntry,
): boolean {
  const provider = typeof entry === "string" ? chainEntryProvider(entry) : undefined;
  return provider !== undefined && removedProviders.has(provider) && !(index === 0 && keepsFirst(entry));
}

/** The chain without entries belonging to any provider in `removedProviders`, or undefined when none goes. */
export function withoutEntriesForProviders(
  models: readonly string[],
  removedProviders: ReadonlySet<string>,
  keepsFirst: KeepsFirstEntry = () => false,
): string[] | undefined {
  const kept = models.filter((entry, index) => !goesWithProvider(entry, index, removedProviders, keepsFirst));
  return kept.length === models.length ? undefined : kept;
}

/**
 * The rule for a chain's first entry when its provider is removed: one naming an account with a removal record that is
 * still missing stays, so compile sees the removed account and the chain refuses instead of going on with its next
 * entry (`chain-accounts.ts` reads the same facts). A router's account is left out: the move to a router's own accounts
 * writes such entries by itself, so the entry does not say that anyone chose it.
 */
function removedFirstEntryRule(): KeepsFirstEntry {
  if (!isAuthSingleStoreEnabled()) {
    return () => false;
  }
  let stored: ReadonlySet<string>;
  try {
    stored = new Set(Object.keys(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles ?? {}));
  } catch {
    stored = new Set();
  }
  return (entry) => {
    const profile = chainEntryProfile(entry);
    return profile !== undefined && !isVirtualAccountProfileId(profile) && isRemovedAccount(profile, stored);
  };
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
  options?: { keepPrimary?: boolean },
): Promise<RemovedAccountsCleanup | undefined> {
  const removed = new Set([...removedProfileIds].map((id) => id.trim()).filter(Boolean));
  if (removed.size === 0) {
    return undefined;
  }
  const keepPrimary = options?.keepPrimary === true;
  const stripEntries = (models: readonly string[]) =>
    keepPrimary ? withoutFallbackEntriesNaming(models, removed) : withoutEntriesNaming(models, removed);
  try {
    const before = deps.readTable();
    const accountsSet = new Set<string>();
    const deadModels = new Set<string>();
    for (const models of chainsOf(before)) {
      for (const [index, entry] of models.entries()) {
        if (keepPrimary && index === 0) {
          continue;
        }
        const profile = typeof entry === "string" ? chainEntryProfile(entry) : undefined;
        if (profile && removed.has(profile)) {
          accountsSet.add(profile);
          const key = chainEntryModelKey(entry);
          if (key) {
            deadModels.add(key);
          }
        }
      }
    }
    const accounts = [...accountsSet];
    if (accounts.length === 0) {
      return undefined;
    }
    const names = (models: readonly string[]) =>
      models.some((entry, index) => {
        if (keepPrimary && index === 0) {
          return false;
        }
        const profile = typeof entry === "string" ? chainEntryProfile(entry) : undefined;
        return profile !== undefined && removed.has(profile);
      });
    const naming = {
      rules: (before.rules ?? []).filter((rule) => names(modelsOf(rule.use, before.lists))).map((rule) => rule.id),
      defaultChain: names(modelsOf(before.default, before.lists)),
    };
    const chains = await deps.rewriteChains(stripEntries);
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
 * The boot pass: cleans non-primary (fallback) routing entries naming accounts that have a `removed_accounts` record
 * and are still missing from the credential store (single-store mode only). Primary entries are kept intact so
 * compile still sees them and fails closed; missing accounts without a removal record (such as a router account a
 * sync dropped for a moment) are never stripped.
 */
export async function cleanRoutingOfAccountsNotInStore(
  profileIdsInStore: ReadonlySet<string>,
  deps: RemovedAccountsCleanupDeps = PRODUCTION_DEPS,
): Promise<RemovedAccountsCleanup | undefined> {
  if (profileIdsInStore.size === 0 || !isAuthSingleStoreEnabled()) {
    return undefined;
  }
  let named: Set<string>;
  try {
    named = accountsNamedInRouting(deps.readTable());
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-failed error=${formatErrorMessage(err)}`);
    return undefined;
  }
  const dead = [...named].filter((id) => !profileIdsInStore.has(id) && isRemovedAccount(id, profileIdsInStore));
  return dead.length > 0 ? cleanRoutingOfRemovedAccounts(dead, deps, { keepPrimary: true }) : undefined;
}

/**
 * After an account removal (`profiles.ts`): prunes migration redirects for accounts no longer in the store,
 * leaving routing rules, lists, and the default chain intact so compile sees dead entries and fails closed on
 * dead primaries. Never throws.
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
    const actuallyRemoved = removedProfileIds.filter((id) => !held.has(id));
    if (actuallyRemoved.length === 0) {
      return undefined;
    }
    // Disconnect-time only (never boot): drop migration redirects targeting or scoped to removed accounts.
    try {
      const pruned = pruneMigrationRedirects({
        profileIds: actuallyRemoved,
        liveProfileIds: held,
      });
      if (pruned.profilesDeleted > 0 || pruned.modelRefsDeleted > 0) {
        log.info(
          `evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-redirects accounts=${actuallyRemoved.length} profilesDeleted=${pruned.profilesDeleted} modelRefsDeleted=${pruned.modelRefsDeleted}`,
        );
      }
    } catch (err) {
      log.warn(`evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-redirects-failed error=${formatErrorMessage(err)}`);
    }
    return undefined;
  } catch (err) {
    log.warn(`evt=${REMOVED_ACCOUNT_ENTRIES_EVENT}-failed error=${formatErrorMessage(err)}`);
    return undefined;
  }
}

/** Told of each cleanup after a removal, so the operator hears which rules changed (the gateway's bell notice). */
export type RoutingCleanedListener = (cleaned: RemovedAccountsCleanup) => void | Promise<void>;

/** Set (or, with none, clear) who is told of each cleanup after a removal. No-op since removal no longer strips rules. */
export function setRoutingCleanedListener(_listener?: RoutingCleanedListener): void {}

export type RemovedProviderCleanup = {
  /** Normalized provider ids whose rows were cleaned. */
  providers: string[];
  /** Rules that named models of those providers. */
  rules: string[];
  /** Whether the default chain named models of those providers. */
  defaultChain: boolean;
  /** Chains rewritten (lists, rules, default). */
  chains: number;
  /** "Not in the catalogue" flags cleared for removed models. */
  flagsCleared: string[];
  /** Per-model switch rows deleted from `routing_model_switches`. */
  switchesDeleted: number;
  /** Per-kind order rows deleted from `routing_kind_order`. */
  kindOrderDeleted: number;
};

export type RemovedProviderCleanupDeps = RemovedAccountsCleanupDeps & {
  deleteModelRows: typeof deleteProviderModelRows;
};

const PROVIDER_PRODUCTION_DEPS: RemovedProviderCleanupDeps = {
  ...PRODUCTION_DEPS,
  deleteModelRows: deleteProviderModelRows,
};

/** The rules, and whether the default chain, that lose an entry with these providers. */
function routingNamingProviders(
  table: ModelRoutingConfig,
  providerIds: ReadonlySet<string>,
  keepsFirst: KeepsFirstEntry,
): { rules: string[]; defaultChain: boolean } {
  if (providerIds.size === 0) {
    return { rules: [], defaultChain: false };
  }
  const names = (models: readonly string[]) =>
    models.some((entry, index) => goesWithProvider(entry, index, providerIds, keepsFirst));
  return {
    rules: (table.rules ?? []).filter((rule) => names(modelsOf(rule.use, table.lists))).map((rule) => rule.id),
    defaultChain: names(modelsOf(table.default, table.lists)),
  };
}

/**
 * Remove every routing-table entry (`default`, `rules`, `lists`) belonging to a removed provider, clear its
 * "not in the catalogue" flags, and (unless `preserveModelSwitches` is set) delete its `routing_model_switches` and
 * `routing_kind_order` rows (T-1207-provider-delete-leaves-model-rows, T-1209). A chain's first entry that names a
 * removed account stays, and counts as unchanged ({@link removedFirstEntryRule}).
 *
 * Triggered ONLY by an operator-initiated removal of a provider or its last account (`providers.delete`, last-account
 * `onboard.auth.remove`, or `removePlanAccounts` after Allow). Never called by router sync, cooldowns, or boot.
 * Never throws.
 */
export async function cleanRoutingOfRemovedProvider(
  removedProviderIds: Iterable<string>,
  options?: {
    preserveModelSwitches?: boolean;
    deps?: RemovedProviderCleanupDeps;
  },
): Promise<RemovedProviderCleanup | undefined> {
  const deps = options?.deps ?? PROVIDER_PRODUCTION_DEPS;
  const removed = new Set(
    [...removedProviderIds]
      .map((id) => id.trim())
      .filter(Boolean)
      .map((id) => normalizeProviderId(id)),
  );
  if (removed.size === 0) {
    return undefined;
  }
  try {
    const before = deps.readTable();
    const keepsFirst = removedFirstEntryRule();
    const naming = routingNamingProviders(before, removed, keepsFirst);
    const deadModels = new Set<string>();
    for (const models of chainsOf(before)) {
      for (const [index, entry] of models.entries()) {
        const key = goesWithProvider(entry, index, removed, keepsFirst) ? chainEntryModelKey(entry) : undefined;
        if (key) {
          deadModels.add(key);
        }
      }
    }
    const chains =
      deadModels.size > 0
        ? await deps.rewriteChains((models) => withoutEntriesForProviders(models, removed, keepsFirst))
        : 0;
    const stillNamed = new Set<string>();
    if (deadModels.size > 0) {
      for (const models of chainsOf(deps.readTable())) {
        for (const entry of models) {
          const key = typeof entry === "string" ? chainEntryModelKey(entry) : undefined;
          if (key) {
            stillNamed.add(key);
          }
        }
      }
    }
    const flagsCleared =
      deadModels.size > 0 ? deps.clearFlags([...deadModels].filter((key) => !stillNamed.has(key))) : [];
    // Preserve trial switches whenever the trial provider is removed (whether automatically on
    // own-AI Allow or by hand via providers.delete / onboard.auth.remove) so "Use this plan"
    // restores them (two-player-one-extensions/04-hosted-router.md). Player One Provider's own
    // switches follow the ordinary provider rule.
    const preserveModelSwitchesFor = new Set<string>();
    for (const provider of removed) {
      if (options?.preserveModelSwitches || isPlayerOneTrialProvider(provider)) {
        preserveModelSwitchesFor.add(provider);
      }
    }
    const { switchesDeleted, kindOrderDeleted } = await deps.deleteModelRows(
      removed,
      preserveModelSwitchesFor.size > 0 ? { preserveModelSwitchesFor } : undefined,
    );
    if (chains === 0 && flagsCleared.length === 0 && switchesDeleted === 0 && kindOrderDeleted === 0) {
      return undefined;
    }
    log.info(
      `evt=${REMOVED_PROVIDER_ENTRIES_EVENT} providers=${[...removed].join(",")} rules=${naming.rules.length} default=${naming.defaultChain} chains=${chains} flagsCleared=${flagsCleared.length} switchesDeleted=${switchesDeleted} kindOrderDeleted=${kindOrderDeleted}`,
    );
    return {
      providers: [...removed],
      rules: naming.rules,
      defaultChain: naming.defaultChain,
      chains,
      flagsCleared,
      switchesDeleted,
      kindOrderDeleted,
    };
  } catch (err) {
    log.warn(`evt=${REMOVED_PROVIDER_ENTRIES_EVENT}-failed error=${formatErrorMessage(err)}`);
    return undefined;
  }
}

async function readConfiguredModelsProviders(): Promise<ReadonlySet<string>> {
  try {
    // Read raw `1p.json` without `applyProvidersOverlay`, so preserved `providers.db` marker rows
    // (such as `player-one-provider`'s `meta.planCheck`) are never mistaken for `1p.json` entries.
    const snapshot = await readConfigFileSnapshot();
    const providers = snapshot.config?.models?.providers;
    if (!providers || typeof providers !== "object") {
      return new Set();
    }
    return new Set(
      Object.keys(providers)
        .map((key) => normalizeProviderId(key))
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

/**
 * Operator-removal guard around {@link cleanRoutingOfRemovedProvider}: fails closed if the auth store cannot be read,
 * still holds any profile for a candidate provider id, or a `1p.json` `models.providers` entry still keeps the
 * provider keyless-routable. (Env keys are never used to route traffic per `model-auth-env.ts`.)
 */
export async function cleanRoutingAfterProviderRemoved(
  removedProviderIds: readonly string[],
  options?: {
    preserveModelSwitches?: boolean;
    /** Caller already removed the last account across all agent dirs (e.g. `onboard.auth.remove` / `providers.delete`). */
    verifiedEmpty?: boolean;
    /** Profile ids explicitly removed by this operator disconnect (pruned from migration redirects alongside `gone`). */
    removedProfileIds?: readonly string[];
    hasRemainingProfiles?: (normalizedProviderId: string) => boolean;
    hasConfigProvider?: (normalizedProviderId: string) => boolean;
    deps?: RemovedProviderCleanupDeps;
  },
): Promise<RemovedProviderCleanup | undefined> {
  const candidates = [
    ...new Set(
      removedProviderIds
        .map((id) => id.trim())
        .filter(Boolean)
        .map((id) => normalizeProviderId(id)),
    ),
  ];
  if (candidates.length === 0) {
    return undefined;
  }
  try {
    let gone: string[];
    let liveProfileIds: ReadonlySet<string> | undefined;
    let liveProvidersFromStore: ReadonlySet<string> | undefined;
    if (options?.hasRemainingProfiles) {
      gone = candidates.filter((provider) => !options.hasRemainingProfiles!(provider));
    } else {
      if (!options?.verifiedEmpty && !isAuthSingleStoreEnabled()) {
        return undefined;
      }
      if (getAuthStoreLoadError()) {
        return undefined;
      }
      const authStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
      if (getAuthStoreLoadError()) {
        return undefined;
      }
      const profiles = authStore.profiles ?? {};
      liveProfileIds = new Set(Object.keys(profiles));
      const liveProviders = new Set(
        Object.values(profiles)
          .map((cred) => (typeof cred?.provider === "string" ? normalizeProviderId(cred.provider) : ""))
          .filter(Boolean),
      );
      liveProvidersFromStore = liveProviders;
      gone = candidates.filter((provider) => !liveProviders.has(provider));
    }
    if (options?.hasConfigProvider) {
      gone = gone.filter((provider) => !options.hasConfigProvider!(provider));
    } else if (gone.length > 0) {
      const configuredProviders = await readConfiguredModelsProviders();
      gone = gone.filter((provider) => !configuredProviders.has(provider));
    }
    if (gone.length === 0) {
      return undefined;
    }
    const cleaned = await cleanRoutingOfRemovedProvider(gone, {
      preserveModelSwitches: options?.preserveModelSwitches,
      deps: options?.deps,
    });
    // Disconnect-time only (never boot): prune stale `migrated_profiles` and `migrated_model_refs`
    // for verified-empty removed providers (covers v1 bare-target `cliproxy/model -> upstream/model`
    // rows and leftover refs whose target profile was already gone before this disconnect).
    let redirectsPruned: PruneMigrationRedirectsResult = { profilesDeleted: 0, modelRefsDeleted: 0 };
    try {
      const removedProfiles = options?.removedProfileIds?.filter((id) => !liveProfileIds?.has(id));
      const hasLiveProvider =
        options?.hasRemainingProfiles ??
        (liveProvidersFromStore ? (provider: string) => liveProvidersFromStore.has(provider) : undefined);
      redirectsPruned = pruneMigrationRedirects({
        providerIds: gone,
        ...(removedProfiles?.length ? { profileIds: removedProfiles } : {}),
        ...(liveProfileIds !== undefined ? { liveProfileIds } : {}),
        ...(hasLiveProvider ? { hasLiveProvider } : {}),
      });
      if (redirectsPruned.profilesDeleted > 0 || redirectsPruned.modelRefsDeleted > 0) {
        log.info(
          `evt=${REMOVED_PROVIDER_ENTRIES_EVENT}-redirects providers=${gone.join(",")} profilesDeleted=${redirectsPruned.profilesDeleted} modelRefsDeleted=${redirectsPruned.modelRefsDeleted}`,
        );
      }
    } catch (err) {
      log.warn(`evt=${REMOVED_PROVIDER_ENTRIES_EVENT}-redirects-failed error=${formatErrorMessage(err)}`);
    }
    if (!cleaned && redirectsPruned.profilesDeleted === 0 && redirectsPruned.modelRefsDeleted === 0) {
      return undefined;
    }
    return (
      cleaned ?? {
        providers: gone,
        rules: [],
        defaultChain: false,
        chains: 0,
        flagsCleared: [],
        switchesDeleted: 0,
        kindOrderDeleted: 0,
      }
    );
  } catch (err) {
    log.warn(`evt=${REMOVED_PROVIDER_ENTRIES_EVENT}-failed error=${formatErrorMessage(err)}`);
    return undefined;
  }
}
