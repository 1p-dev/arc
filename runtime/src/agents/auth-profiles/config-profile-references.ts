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
export function matchesConfirmedConfigEntries(
  liveEntries: readonly string[],
  confirmConfigEntries: unknown,
): boolean {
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

function buildProviderTargets(providerIds: readonly string[]): Set<string> {
  const targets = new Set<string>();
  for (const raw of providerIds) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    targets.add(trimmed.toLowerCase());
    targets.add(normalizeProviderId(trimmed));
    targets.add(normalizeProviderIdForAuth(trimmed));
  }
  return targets;
}

function matchesProviderTarget(candidate: string, targets: ReadonlySet<string>): boolean {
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

/**
 * True when an `auth.profiles` key belongs to one of `targets` as an owned or router-derived profile.
 * Virtual `:via:` profile ids (`<upstream>:via:<adapter>:<prefix>`) match ONLY their parent adapter
 * (never their upstream provider), so disconnecting direct `anthropic` never deletes `anthropic:via:cliproxy:a1`.
 */
function isProfileOwnedByProvider(profileId: string, entry: unknown, targets: ReadonlySet<string>): boolean {
  if (targets.size === 0) {
    return false;
  }
  const via = parseVirtualAccountProfileId(profileId);
  if (via) {
    return matchesProviderTarget(via.adapter, targets);
  }
  if (isPlainRecord(entry) && typeof entry.provider === "string" && entry.provider.trim()) {
    if (matchesProviderTarget(entry.provider, targets)) {
      return true;
    }
  }
  const colon = profileId.indexOf(":");
  if (colon > 0) {
    return matchesProviderTarget(profileId.slice(0, colon), targets);
  }
  return false;
}

/**
 * Inspect a RAW parsed `1p.json` (before `applyProvidersOverlay`) for every entry belonging to a
 * disconnecting provider or account: `models.providers.<id>`, `auth.profiles.<id>`, and `auth.order.<id>`.
 */
export function findProviderConfigEntries(
  config: PlayerOneConfig | Record<string, unknown> | null | undefined,
  params: {
    providerIds: readonly string[];
    profileIds?: readonly string[];
    includeProviderWide: boolean;
  },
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
  const targets = buildProviderTargets(params.providerIds);
  const explicitProfiles = new Set(
    (params.profileIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
  );

  const modelsProviderKeys: string[] = [];
  const models = isPlainRecord(config.models) ? config.models : undefined;
  const modelsProviders = isPlainRecord(models?.providers) ? models.providers : undefined;
  if (params.includeProviderWide && modelsProviders) {
    for (const key of Object.keys(modelsProviders)) {
      if (matchesProviderTarget(key, targets)) {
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
        (params.includeProviderWide && isProfileOwnedByProvider(key, entry, targets))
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
            (params.includeProviderWide && isProfileOwnedByProvider(id, undefined, targets))),
      );
      const emptyOwnedOrder =
        params.includeProviderWide && ids.length === 0 && matchesProviderTarget(orderKey, targets);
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
 * Returns the canonical dotted paths that were removed or edited (empty when nothing changed).
 */
export function removeProviderEntriesFromConfig(
  config: PlayerOneConfig,
  params: {
    providerIds: readonly string[];
    profileIds?: readonly string[];
    removeProviderWide: boolean;
  },
): string[] {
  const matched = findProviderConfigEntries(config, {
    providerIds: params.providerIds,
    profileIds: params.profileIds,
    includeProviderWide: params.removeProviderWide,
  });
  if (matched.entries.length === 0) {
    return [];
  }

  const targets = buildProviderTargets(params.providerIds);
  const removeProfileSet = new Set<string>([
    ...(params.profileIds ?? []).map((id) => id.trim()).filter(Boolean),
    ...matched.authProfileKeys,
  ]);
  const removedEntries: string[] = [];

  if (params.removeProviderWide && config.models?.providers && typeof config.models.providers === "object") {
    for (const key of matched.modelsProviderKeys) {
      if (key in config.models.providers) {
        delete config.models.providers[key];
        removedEntries.push(`models.providers.${key}`);
      }
    }
  }

  if (config.auth?.profiles && typeof config.auth.profiles === "object") {
    for (const key of matched.authProfileKeys) {
      if (key in config.auth.profiles) {
        delete config.auth.profiles[key];
        removedEntries.push(`auth.profiles.${key}`);
      }
    }
  }

  if (config.auth?.order && typeof config.auth.order === "object") {
    for (const orderKey of matched.authOrderKeys) {
      const ids = config.auth.order[orderKey];
      if (!Array.isArray(ids)) {
        continue;
      }
      const filtered = ids.filter(
        (id): id is string =>
          typeof id === "string" &&
          !removeProfileSet.has(id) &&
          !(params.removeProviderWide && isProfileOwnedByProvider(id, undefined, targets)),
      );
      if (filtered.length !== ids.length) {
        removedEntries.push(`auth.order.${orderKey}`);
        if (filtered.length > 0) {
          config.auth.order[orderKey] = filtered;
        } else {
          delete config.auth.order[orderKey];
        }
      } else if (params.removeProviderWide && ids.length === 0 && matchesProviderTarget(orderKey, targets)) {
        delete config.auth.order[orderKey];
        removedEntries.push(`auth.order.${orderKey}`);
      }
    }
    if (Object.keys(config.auth.order).length === 0) {
      delete config.auth.order;
    }
  }

  return normalizeConfigEntryPaths(removedEntries);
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
