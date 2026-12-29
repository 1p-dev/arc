const PROVIDER_ALERT_MUTES_STORAGE_KEY = "player-one.header.provider-alert-mutes.v1";
export const PROVIDER_ALERT_MUTE_FOREVER = "forever";

export type ProviderAlertMutes = Record<string, string>;
export type ProviderAlertStates = Record<string, string | null>;
export type ProviderAlertMuteMode = "none" | "state" | "forever";

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadProviderAlertMutes(): ProviderAlertMutes {
  const storage = browserStorage();
  if (!storage) return {};

  try {
    const parsed: unknown = JSON.parse(storage.getItem(PROVIDER_ALERT_MUTES_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const mutes: ProviderAlertMutes = {};
    for (const [providerKey, stateKey] of Object.entries(parsed)) {
      if (typeof stateKey === "string" && stateKey.length > 0) mutes[providerKey] = stateKey;
    }
    return mutes;
  } catch {
    return {};
  }
}

export function saveProviderAlertMutes(mutes: ProviderAlertMutes): void {
  const storage = browserStorage();
  if (!storage) return;

  try {
    if (Object.keys(mutes).length === 0) {
      storage.removeItem(PROVIDER_ALERT_MUTES_STORAGE_KEY);
    } else {
      storage.setItem(PROVIDER_ALERT_MUTES_STORAGE_KEY, JSON.stringify(mutes));
    }
  } catch {
    // Muting remains available for this render even when browser storage is blocked.
  }
}

/**
 * Re-keys saved mutes stored under an older key (such as a raw provider id
 * before that provider gained a display name on a family-keyed tile) to the
 * tile's current key. Keeps any mute already stored under the current key.
 */
export function migrateProviderAlertMuteKeys(
  mutes: ProviderAlertMutes,
  aliases: Readonly<Record<string, string>>,
): ProviderAlertMutes {
  let next = mutes;

  for (const [legacyKey, currentKey] of Object.entries(aliases)) {
    if (!legacyKey || !currentKey || legacyKey === currentKey) continue;
    if (!Object.prototype.hasOwnProperty.call(next, legacyKey)) continue;

    if (next === mutes) next = { ...mutes };
    if (!Object.prototype.hasOwnProperty.call(next, currentKey)) {
      next[currentKey] = next[legacyKey];
    }
    delete next[legacyKey];
  }

  return next;
}

/**
 * State-scoped mutes survive only whilst the provider has the acknowledged
 * state. Permanent mutes pass through unchanged. Missing providers are left
 * alone during loading so an initial empty render cannot erase saved mutes.
 */
export function reconcileProviderAlertMutes(
  mutes: ProviderAlertMutes,
  states: ProviderAlertStates,
  removeMissing = false,
): ProviderAlertMutes {
  let next = mutes;

  for (const [providerKey, mutedState] of Object.entries(mutes)) {
    if (mutedState === PROVIDER_ALERT_MUTE_FOREVER) continue;
    const statePresent = Object.prototype.hasOwnProperty.call(states, providerKey);
    if (!statePresent && !removeMissing) continue;
    if (statePresent && states[providerKey] === mutedState) continue;

    if (next === mutes) next = { ...mutes };
    delete next[providerKey];
  }

  return next;
}

export function getProviderAlertMuteMode(
  mutes: ProviderAlertMutes,
  providerKey: string,
  stateKey: string | null,
): ProviderAlertMuteMode {
  const mutedState = mutes[providerKey];
  if (mutedState === PROVIDER_ALERT_MUTE_FOREVER) return "forever";
  if (stateKey !== null && mutedState === stateKey) return "state";
  return "none";
}

export function isProviderAlertMuted(
  mutes: ProviderAlertMutes,
  providerKey: string,
  stateKey: string | null,
): boolean {
  return getProviderAlertMuteMode(mutes, providerKey, stateKey) !== "none";
}

export function withProviderAlertMute(
  mutes: ProviderAlertMutes,
  providerKey: string,
  stateKey: string,
): ProviderAlertMutes {
  if (mutes[providerKey] === stateKey) return mutes;
  return { ...mutes, [providerKey]: stateKey };
}

/** Marks every current provider alert as seen without replacing permanent mutes. */
export function withProviderAlertsSeen(
  mutes: ProviderAlertMutes,
  states: ProviderAlertStates,
): ProviderAlertMutes {
  let next = mutes;

  for (const [providerKey, stateKey] of Object.entries(states)) {
    if (
      stateKey === null ||
      mutes[providerKey] === PROVIDER_ALERT_MUTE_FOREVER ||
      next[providerKey] === stateKey
    ) {
      continue;
    }

    if (next === mutes) next = { ...mutes };
    next[providerKey] = stateKey;
  }

  return next;
}

export function withProviderAlertMuteForever(
  mutes: ProviderAlertMutes,
  providerKey: string,
): ProviderAlertMutes {
  if (mutes[providerKey] === PROVIDER_ALERT_MUTE_FOREVER) return mutes;
  return { ...mutes, [providerKey]: PROVIDER_ALERT_MUTE_FOREVER };
}

export function withoutProviderAlertMute(
  mutes: ProviderAlertMutes,
  providerKey: string,
): ProviderAlertMutes {
  if (!(providerKey in mutes)) return mutes;
  const next = { ...mutes };
  delete next[providerKey];
  return next;
}
