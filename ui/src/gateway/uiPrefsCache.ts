import type { GatewayClient } from "./client";

export type UiPrefs = Record<string, unknown>;

type UiPrefsCache = {
  data: UiPrefs;
  complete: boolean;
  fetchedAt: number;
  inflight: Promise<UiPrefs> | null;
  pendingPatches: UiPrefs;
};

const UI_PREFS_TTL_MS = 30_000;
const caches = new WeakMap<GatewayClient, UiPrefsCache>();

function cacheFor(gateway: GatewayClient): UiPrefsCache {
  let cache = caches.get(gateway);
  if (!cache) {
    cache = {
      data: {},
      complete: false,
      fetchedAt: 0,
      inflight: null,
      pendingPatches: {},
    };
    caches.set(gateway, cache);
  }
  return cache;
}

function mergePatch(target: UiPrefs, patch: UiPrefs): UiPrefs {
  const next = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return next;
}

export function getCachedUiPrefs(gateway: GatewayClient): UiPrefs {
  return cacheFor(gateway).data;
}

export async function loadUiPrefs(
  gateway: GatewayClient,
  options: { force?: boolean } = {},
): Promise<UiPrefs> {
  const cache = cacheFor(gateway);
  if (gateway.status !== "connected") return cache.data;
  if (cache.inflight) return cache.inflight;
  if (
    !options.force
    && cache.complete
    && Date.now() - cache.fetchedAt < UI_PREFS_TTL_MS
  ) {
    return cache.data;
  }

  const pending = gateway.request("ui.prefs.get", {}).then(
    (response) => {
      cache.inflight = null;
      if (!response.ok) return cache.data;
      const remote = (
        response.payload as { prefs?: unknown } | undefined
      )?.prefs;
      const prefs = remote && typeof remote === "object" && !Array.isArray(remote)
        ? remote as UiPrefs
        : {};
      cache.data = mergePatch(prefs, cache.pendingPatches);
      cache.pendingPatches = {};
      cache.complete = true;
      cache.fetchedAt = Date.now();
      return cache.data;
    },
    (error) => {
      cache.inflight = null;
      cache.pendingPatches = {};
      throw error;
    },
  );
  cache.inflight = pending;
  return pending;
}

/** Whether the instance's prefs have been read in full: a failed read leaves the cache empty and not complete. */
export function uiPrefsLoaded(gateway: GatewayClient): boolean {
  return cacheFor(gateway).complete;
}

export function patchCachedUiPrefs(
  gateway: GatewayClient,
  patch: UiPrefs,
): void {
  const cache = cacheFor(gateway);
  cache.data = mergePatch(cache.data, patch);
  if (cache.inflight) {
    cache.pendingPatches = mergePatch(cache.pendingPatches, patch);
  }
  cache.fetchedAt = Date.now();
}

export function invalidateUiPrefsCache(gateway: GatewayClient): void {
  const cache = cacheFor(gateway);
  cache.complete = false;
  cache.fetchedAt = 0;
}

export function clearUiPrefsCache(gateway: GatewayClient): void {
  caches.delete(gateway);
}
