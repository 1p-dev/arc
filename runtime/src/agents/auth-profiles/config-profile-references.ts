import type { PlayerOneConfig } from "../../config/types.player-one.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
import { parseVirtualAccountProfileId } from "../providers/virtual-account-adapter.js";

/** Error code when a disconnect removes `1p.json` entries without matching `confirmConfigEntries` (T-1209). */
export const CONFIG_ENTRIES_REMOVE_CONFIRM_CODE = "config_entries_remove_confirm";

export type ProviderConfigEntriesMatch = {
  /** Exact dotted paths in `1p.json` that will be removed or edited (canonical order). */
  entries: string[];
  /** Matching keys under `models.providers`. */
  modelsProviderKeys: string[];
  /** Matching keys under `auth.profiles`. */
  authProfileKeys: string[];
  /** Matching keys under `auth.order`. */
  authOrderKeys: string[];
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function configEntrySortRank(entry: string): number {
  if (entry.startsWith("models.providers.")) {
    return 0;
  }
  if (entry.startsWith("auth.profiles.")) {
    return 1;
  }
  if (entry.startsWith("auth.order.")) {
    return 2;
  }
  return 3;
}

export function compareConfigEntryPath(a: string, b: string): number {
  const rankDiff = configEntrySortRank(a) - configEntrySortRank(b);
  return rankDiff !== 0 ? rankDiff : a.localeCompare(b);
}

export function normalizeConfigEntryPaths(entries: unknown): string[] {
  if (!Array.isArray(entries)) {
    return [];
  }
  const unique = new Set<string>();
  for (const item of entries) {
    if (typeof item === "string" && item.trim()) {
      unique.add(item.trim());
    }
  }
  return [...unique].toSorted(compareConfigEntryPath);
}

/**
 * True when `confirmConfigEntries` names the exact set of live `1p.json` entries in `liveEntries`
 * (order-insensitive). Missing, extra, stale, or malformed entries fail closed.
 */
export function matchesConfirmedConfigEntries(liveEntries: readonly string[], confirmConfigEntries: unknown): boolean {
  const live = normalizeConfigEntryPaths(liveEntries);
  if (live.length === 0) {
    return true;
  }
  if (!Array.isArray(confirmConfigEntries)) {
    return false;
  }
  const confirmed = new Set<string>();
  for (const item of confirmConfigEntries) {
    if (typeof item !== "string" || !item.trim()) {
      return false;
    }
    confirmed.add(item.trim());
  }
  if (confirmed.size !== live.length) {
    return false;
  }
  return live.every((entry) => confirmed.has(entry));
}

export function configEntriesRemoveConfirmMessage(provider: string, entries: readonly string[]): string {
  const list = entries.join(", ");
  return `Disconnecting ${provider} also removes these 1p.json entries: ${list}. Confirm to remove them.`;
}

export function configEntriesRemoveConfirmError(
  provider: string,
  entries: readonly string[],
  extra?: Record<string, unknown>,
): {
  code: typeof CONFIG_ENTRIES_REMOVE_CONFIRM_CODE;
  message: string;
  details: { provider: string; configEntries: string[] } & Record<string, unknown>;
} {
  const configEntries = normalizeConfigEntryPaths(entries);
  return {
    code: CONFIG_ENTRIES_REMOVE_CONFIRM_CODE,
    message: configEntriesRemoveConfirmMessage(provider, configEntries),
    details: {
      ...extra,
      provider,
      configEntries,
    },
  };
}

export type StoredProfileOwnershipView = {
  provider?: unknown;
  via?: {
    adapter?: unknown;
    connectionProfileId?: unknown;
  };
};

export type ProviderConfigEntriesOptions = {
  providerIds: readonly string[];
  profileIds?: readonly string[];
  includeProviderWide: boolean;
  /**
   * Current `auth-profiles.json` profiles map when available. A live `:via:` profile present in
   * `storedProfiles` is matched strictly by its parent `via.connectionProfileId` (never by shared
   * adapter id across multiple router connections sharing one adapter, T-1209 review S1).
   */
  storedProfiles?: Readonly<Record<string, StoredProfileOwnershipView | undefined>>;
  /**
   * Virtual-account adapter ids still owned by OTHER connected `providers.db` rows or remaining
   * live virtual accounts (lowercased). A `1p.json`-only `:via:` entry absent from `storedProfiles`
   * falls back to matching `via.adapter` ONLY when that adapter is not in `activeAdapterIds`.
   */
  activeAdapterIds?: ReadonlySet<string>;
};

export type RemoveProviderConfigEntriesResult = {
  removedEntries: string[];
  skippedEntries: string[];
};

function buildProviderTargets(providerIds: readonly string[]): Set<string> {
  const targets = new Set<string>();
  for (const raw of providerIds) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    targets.add(trimmed.toLowerCase());
    targets.add(normalizeProviderId(trimmed));
  }
  return targets;
}

function buildAuthProviderTargets(providerIds: readonly string[]): Set<string> {
  const targets = buildProviderTargets(providerIds);
  for (const raw of providerIds) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    targets.add(normalizeProviderIdForAuth(trimmed));
  }
  return targets;
}

/** Exact / `normalizeProviderId` match only (never collapses `volcengine-plan` into `volcengine`). */
function matchesProviderTarget(candidate: string, targets: ReadonlySet<string>): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) {
    return false;
  }
  return targets.has(trimmed.toLowerCase()) || targets.has(normalizeProviderId(trimmed));
}

/** Auth-profile match (allows coding-plan auth aliases such as `volcengine-plan` <-> `volcengine`). */
function matchesAuthProviderTarget(candidate: string, targets: ReadonlySet<string>): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) {
    return false;
  }
  return (
    targets.has(trimmed.toLowerCase()) ||
    targets.has(normalizeProviderId(trimmed)) ||
    targets.has(normalizeProviderIdForAuth(trimmed))
  );
}

type ProfileOwnershipContext = {
  providerTargets: ReadonlySet<string>;
  authTargets: ReadonlySet<string>;
  explicitProfiles: ReadonlySet<string>;
  storedProfiles?: Readonly<Record<string, StoredProfileOwnershipView | undefined>>;
  activeAdapterIds?: ReadonlySet<string>;
};

/**
 * True when an `auth.profiles` key belongs to the disconnecting provider as an owned or router-derived profile.
 * - Virtual `:via:` profile ids (`<upstream>:via:<adapter>:<prefix>`) NEVER match their upstream provider
 *   (disconnecting direct `anthropic` never touches `anthropic:via:cliproxy:a1`).
 * - When the `:via:` profile exists in `storedProfiles`, it matches ONLY when its `via.connectionProfileId`
 *   belongs to `explicitProfiles` (multiple router connections can share one adapter, T-1209 review S1).
 * - Only for a `1p.json`-only `:via:` entry absent from `storedProfiles` do we fall back to matching
 *   `via.adapter` against `providerTargets`, and ONLY when no remaining `providers.db` row or live virtual
 *   account uses that adapter (`activeAdapterIds`).
 */
function isProfileOwnedByProvider(profileId: string, entry: unknown, ctx: ProfileOwnershipContext): boolean {
  if (ctx.providerTargets.size === 0 && ctx.authTargets.size === 0) {
    return false;
  }
  const via = parseVirtualAccountProfileId(profileId);
  if (via) {
    if (ctx.storedProfiles && Object.hasOwn(ctx.storedProfiles, profileId)) {
      const stored = ctx.storedProfiles[profileId];
      const parentConn =
        stored?.via && typeof stored.via.connectionProfileId === "string" ? stored.via.connectionProfileId.trim() : "";
      return parentConn.length > 0 && ctx.explicitProfiles.has(parentConn);
    }
    const adapterLower = via.adapter.trim().toLowerCase();
    if (ctx.activeAdapterIds?.has(adapterLower)) {
      return false;
    }
    return matchesProviderTarget(via.adapter, ctx.providerTargets);
  }
  if (isPlainRecord(entry) && typeof entry.provider === "string" && entry.provider.trim()) {
    if (matchesAuthProviderTarget(entry.provider, ctx.authTargets)) {
      return true;
    }
  }
  const colon = profileId.indexOf(":");
  if (colon > 0) {
    return matchesAuthProviderTarget(profileId.slice(0, colon), ctx.authTargets);
  }
  return false;
}

/**
 * Inspect a RAW parsed `1p.json` (before `applyProvidersOverlay`) for every entry belonging to a
 * disconnecting provider or account: `models.providers.<id>`, `auth.profiles.<id>`, and `auth.order.<id>`.
 */
export function findProviderConfigEntries(
  config: PlayerOneConfig | Record<string, unknown> | null | undefined,
  params: ProviderConfigEntriesOptions,
): ProviderConfigEntriesMatch {
  const empty: ProviderConfigEntriesMatch = {
    entries: [],
    modelsProviderKeys: [],
    authProfileKeys: [],
    authOrderKeys: [],
  };
  if (!isPlainRecord(config)) {
    return empty;
  }
  const providerTargets = buildProviderTargets(params.providerIds);
  const authTargets = buildAuthProviderTargets(params.providerIds);
  const explicitProfiles = new Set((params.profileIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0));
  const ownershipCtx: ProfileOwnershipContext = {
    providerTargets,
    authTargets,
    explicitProfiles,
    storedProfiles: params.storedProfiles,
    activeAdapterIds: params.activeAdapterIds,
  };

  const modelsProviderKeys: string[] = [];
  const models = isPlainRecord(config.models) ? config.models : undefined;
  const modelsProviders = isPlainRecord(models?.providers) ? models.providers : undefined;
  if (params.includeProviderWide && modelsProviders) {
    for (const key of Object.keys(modelsProviders)) {
      if (matchesProviderTarget(key, providerTargets)) {
        modelsProviderKeys.push(key);
      }
    }
  }

  const auth = isPlainRecord(config.auth) ? config.auth : undefined;
  const authProfiles = isPlainRecord(auth?.profiles) ? auth.profiles : undefined;
  const authProfileKeys: string[] = [];
  const matchedProfileIds = new Set<string>(explicitProfiles);
  if (authProfiles) {
    for (const [key, entry] of Object.entries(authProfiles)) {
      if (
        explicitProfiles.has(key) ||
        (params.includeProviderWide && isProfileOwnedByProvider(key, entry, ownershipCtx))
      ) {
        authProfileKeys.push(key);
        matchedProfileIds.add(key);
      }
    }
  }

  const authOrder = isPlainRecord(auth?.order) ? auth.order : undefined;
  const authOrderKeys: string[] = [];
  if (authOrder) {
    for (const [orderKey, ids] of Object.entries(authOrder)) {
      if (!Array.isArray(ids)) {
        continue;
      }
      const touchesProfile = ids.some(
        (id) =>
          typeof id === "string" &&
          (matchedProfileIds.has(id) ||
            (params.includeProviderWide && isProfileOwnedByProvider(id, undefined, ownershipCtx))),
      );
      const emptyOwnedOrder =
        params.includeProviderWide && ids.length === 0 && matchesAuthProviderTarget(orderKey, authTargets);
      if (touchesProfile || emptyOwnedOrder) {
        authOrderKeys.push(orderKey);
      }
    }
  }

  modelsProviderKeys.sort((a, b) => a.localeCompare(b));
  authProfileKeys.sort((a, b) => a.localeCompare(b));
  authOrderKeys.sort((a, b) => a.localeCompare(b));

  const entries = normalizeConfigEntryPaths([
    ...modelsProviderKeys.map((key) => `models.providers.${key}`),
    ...authProfileKeys.map((key) => `auth.profiles.${key}`),
    ...authOrderKeys.map((key) => `auth.order.${key}`),
  ]);

  return { entries, modelsProviderKeys, authProfileKeys, authOrderKeys };
}

/**
 * Remove the provider/account entries matched by `findProviderConfigEntries` from a config object in place.
 * When `allowedEntries` is supplied, only entries in that confirmed set are removed or edited; any newly
 * matched entries outside `allowedEntries` are left untouched and returned in `skippedEntries`.
 */
export function removeProviderEntriesFromConfig(
  config: PlayerOneConfig,
  params: {
    providerIds: readonly string[];
    profileIds?: readonly string[];
    removeProviderWide: boolean;
    storedProfiles?: Readonly<Record<string, StoredProfileOwnershipView | undefined>>;
    activeAdapterIds?: ReadonlySet<string>;
    allowedEntries?: readonly string[];
  },
): RemoveProviderConfigEntriesResult {
  const matched = findProviderConfigEntries(config, {
    providerIds: params.providerIds,
    profileIds: params.profileIds,
    includeProviderWide: params.removeProviderWide,
    storedProfiles: params.storedProfiles,
    activeAdapterIds: params.activeAdapterIds,
  });
  if (matched.entries.length === 0) {
    return { removedEntries: [], skippedEntries: [] };
  }

  const providerTargets = buildProviderTargets(params.providerIds);
  const authTargets = buildAuthProviderTargets(params.providerIds);
  const explicitProfiles = new Set((params.profileIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0));
  const ownershipCtx: ProfileOwnershipContext = {
    providerTargets,
    authTargets,
    explicitProfiles,
    storedProfiles: params.storedProfiles,
    activeAdapterIds: params.activeAdapterIds,
  };
  const allowedSet =
    params.allowedEntries !== undefined ? new Set(normalizeConfigEntryPaths(params.allowedEntries)) : undefined;
  const isAllowed = (entryPath: string): boolean => allowedSet === undefined || allowedSet.has(entryPath);

  const removedEntries: string[] = [];
  const skippedEntries: string[] = [];

  if (params.removeProviderWide && config.models?.providers && typeof config.models.providers === "object") {
    for (const key of matched.modelsProviderKeys) {
      const entryPath = `models.providers.${key}`;
      if (!isAllowed(entryPath)) {
        skippedEntries.push(entryPath);
        continue;
      }
      if (key in config.models.providers) {
        delete config.models.providers[key];
        removedEntries.push(entryPath);
      }
    }
  }

  const skippedAuthProfileKeys = new Set<string>();
  const allowedAuthProfileKeys = new Set<string>();
  if (config.auth?.profiles && typeof config.auth.profiles === "object") {
    for (const key of matched.authProfileKeys) {
      const entryPath = `auth.profiles.${key}`;
      if (!isAllowed(entryPath)) {
        skippedEntries.push(entryPath);
        skippedAuthProfileKeys.add(key);
        continue;
      }
      if (key in config.auth.profiles) {
        delete config.auth.profiles[key];
        removedEntries.push(entryPath);
        allowedAuthProfileKeys.add(key);
      }
    }
  }

  const removeProfileSet = new Set<string>([
    ...[...explicitProfiles].filter((id) => !skippedAuthProfileKeys.has(id)),
    ...allowedAuthProfileKeys,
  ]);

  if (config.auth?.order && typeof config.auth.order === "object") {
    for (const orderKey of matched.authOrderKeys) {
      const entryPath = `auth.order.${orderKey}`;
      if (!isAllowed(entryPath)) {
        skippedEntries.push(entryPath);
        continue;
      }
      const ids = config.auth.order[orderKey];
      if (!Array.isArray(ids)) {
        continue;
      }
      const filtered = ids.filter((id): id is string => {
        if (typeof id !== "string") {
          return true;
        }
        if (skippedAuthProfileKeys.has(id)) {
          return true;
        }
        if (removeProfileSet.has(id)) {
          return false;
        }
        if (params.removeProviderWide && isProfileOwnedByProvider(id, undefined, ownershipCtx)) {
          return false;
        }
        return true;
      });
      if (filtered.length !== ids.length) {
        removedEntries.push(entryPath);
        if (filtered.length > 0) {
          config.auth.order[orderKey] = filtered;
        } else {
          delete config.auth.order[orderKey];
        }
      } else if (params.removeProviderWide && ids.length === 0 && matchesAuthProviderTarget(orderKey, authTargets)) {
        delete config.auth.order[orderKey];
        removedEntries.push(entryPath);
      }
    }
    if (Object.keys(config.auth.order).length === 0) {
      delete config.auth.order;
    }
  }

  return {
    removedEntries: normalizeConfigEntryPaths(removedEntries),
    skippedEntries: normalizeConfigEntryPaths(skippedEntries),
  };
}

/**
 * Remove one profile's registration (`auth.profiles.<id>`) and every mention of
 * it in `auth.order` from a config object, in place. An emptied provider list is
 * deleted rather than left as `[]` (to a reader treating the list as exhaustive,
 * `[]` says no account is acceptable), and so is an emptied `auth.order`.
 * Shared by `onboard.auth.remove` and the router leftovers heal.
 */
export function removeProfileReferencesFromConfig(config: PlayerOneConfig, profileId: string): boolean {
  let changed = false;

  if (config.auth?.profiles?.[profileId]) {
    delete config.auth.profiles[profileId];
    changed = true;
  }

  if (config.auth?.order && typeof config.auth.order === "object") {
    for (const [provider, ids] of Object.entries(config.auth.order)) {
      if (!Array.isArray(ids)) {
        continue;
      }
      const filtered = ids.filter((id): id is string => id !== profileId);
      if (filtered.length === ids.length) {
        continue;
      }
      changed = true;
      if (filtered.length > 0) {
        config.auth.order[provider] = filtered;
      } else {
        delete config.auth.order[provider];
      }
    }
    if (Object.keys(config.auth.order).length === 0) {
      delete config.auth.order;
    }
  }

  return changed;
}
