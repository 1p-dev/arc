/** Server-persisted starter chats state (`sidebar.starterChats` in `ui.prefs`), synced via `ui.prefs.updated`. */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGatewayStatus } from "@/gateway/hooks";
import { GatewayContext } from "@/gateway/store";
import { getCachedUiPrefs, invalidateUiPrefsCache, loadUiPrefs, patchCachedUiPrefs, uiPrefsLoaded } from "@/gateway/uiPrefsCache";
import {
  DISABLED_STARTER_CHATS_PREF, STARTER_CHATS_PREFS_KEY, coerceStarterChatsPref, isStarterChatId,
  mergeStarterChatsPref, remainingStarterChats, starterPrefAddsTo,
  type StarterChatId, type StarterChatItem, type StarterChatsPref,
} from "./starter-chats";

const STARTER_CHATS_SOURCE_ID = (() => {
  try { return crypto.randomUUID(); } catch { return `ui-starter-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`; }
})();

export const STARTER_CHAT_LAUNCH_TTL_MS = 10_000;

const localListeners = new WeakMap<GatewayClient, Set<(pref: StarterChatsPref) => void>>();
const pendingLaunches = new WeakMap<GatewayClient, Map<StarterChatId, { seq: number; timer: ReturnType<typeof setTimeout> }>>();
const pendingListeners = new WeakMap<GatewayClient, Set<(pending: ReadonlySet<StarterChatId>) => void>>();
const EMPTY_PENDING: ReadonlySet<StarterChatId> = new Set();
let nextLaunchSeq = 1;

function subscribeMap<T>(store: WeakMap<GatewayClient, Set<T>>, gateway: GatewayClient, listener: T): () => void {
  let set = store.get(gateway);
  if (!set) { set = new Set(); store.set(gateway, set); }
  set.add(listener);
  return () => { set?.delete(listener); };
}

function pendingSetOf(gateway: GatewayClient): ReadonlySet<StarterChatId> {
  const map = pendingLaunches.get(gateway);
  return map && map.size > 0 ? new Set(map.keys()) : EMPTY_PENDING;
}

function notifyPending(gateway: GatewayClient): void {
  const next = pendingSetOf(gateway);
  for (const listener of pendingListeners.get(gateway) ?? []) listener(next);
}

/** Lock one starter line until accepted, refused, or the safety TTL elapses; returns null if already pending. */
export function beginStarterChatLaunch(gateway: GatewayClient, id: StarterChatId): number | null {
  let map = pendingLaunches.get(gateway);
  if (!map) { map = new Map(); pendingLaunches.set(gateway, map); }
  if (map.has(id)) return null;
  const seq = nextLaunchSeq++;
  const timer = setTimeout(() => endStarterChatLaunch(gateway, id, seq), STARTER_CHAT_LAUNCH_TTL_MS);
  map.set(id, { seq, timer });
  notifyPending(gateway);
  return seq;
}

/** Release one starter line's launch lock once accepted, refused, or expired. */
export function endStarterChatLaunch(gateway: GatewayClient, id: string, seq?: number): void {
  if (!isStarterChatId(id)) return;
  const map = pendingLaunches.get(gateway);
  if (!map) return;
  const entry = map.get(id);
  if (!entry || (seq !== undefined && entry.seq !== seq)) return;
  clearTimeout(entry.timer);
  map.delete(id);
  notifyPending(gateway);
}

/** Clear all in-flight starter launch locks for a gateway (test cleanup). */
export function clearStarterChatLaunches(gateway: GatewayClient): void {
  const map = pendingLaunches.get(gateway);
  if (!map) return;
  for (const entry of map.values()) clearTimeout(entry.timer);
  pendingLaunches.delete(gateway);
  notifyPending(gateway);
}

export function usePendingStarterChats(): ReadonlySet<StarterChatId> {
  const gateway = useContext(GatewayContext);
  const [pending, setPending] = useState<ReadonlySet<StarterChatId>>(() => pendingSetOf(gateway));
  useEffect(() => {
    setPending(pendingSetOf(gateway));
    return subscribeMap(pendingListeners, gateway, setPending);
  }, [gateway]);
  return pending;
}

function readCachedStarterPref(gateway: GatewayClient): StarterChatsPref {
  return coerceStarterChatsPref(getCachedUiPrefs(gateway)[STARTER_CHATS_PREFS_KEY]);
}

function persistStarterChatsPref(gateway: GatewayClient, next: StarterChatsPref): void {
  patchCachedUiPrefs(gateway, { [STARTER_CHATS_PREFS_KEY]: next });
  for (const listener of localListeners.get(gateway) ?? []) listener(next);
  try {
    void gateway.request("ui.prefs.set", { prefs: { [STARTER_CHATS_PREFS_KEY]: next }, sourceId: STARTER_CHATS_SOURCE_ID }).catch(() => {});
  } catch { /* offline: local cache keeps state until the next load */ }
}

/** Mark one starter line used once its real chat send has been accepted. */
export function markStarterChatUsed(gateway: GatewayClient, id: string): void {
  if (!isStarterChatId(id)) return;
  endStarterChatLaunch(gateway, id);
  const current = readCachedStarterPref(gateway);
  if (!current.enabled || current.used.includes(id)) return;
  persistStarterChatsPref(gateway, { v: 1, enabled: true, used: [...current.used, id], dismissed: current.dismissed });
}

/** Hide all starter lines across every browser and device. */
export function dismissStarterChats(gateway: GatewayClient): void {
  const current = readCachedStarterPref(gateway);
  if (!current.enabled || current.dismissed) return;
  persistStarterChatsPref(gateway, { v: 1, enabled: true, used: current.used, dismissed: true });
}

export interface StarterChatsModel {
  ready: boolean;
  items: readonly StarterChatItem[];
  markUsed: (id: StarterChatId) => void;
  dismiss: () => void;
}

export function useStarterChats(enabled = true): StarterChatsModel {
  const gateway = useContext(GatewayContext);
  const { status } = useGatewayStatus();
  const [ready, setReady] = useState(() => enabled && uiPrefsLoaded(gateway));
  const [pref, setPref] = useState<StarterChatsPref>(() =>
    enabled && uiPrefsLoaded(gateway) ? readCachedStarterPref(gateway) : DISABLED_STARTER_CHATS_PREF,
  );
  const generationRef = useRef(0);
  const prefRef = useRef(pref);
  prefRef.current = pref;
  const previousStatusRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    return subscribeMap(localListeners, gateway, (next) => {
      generationRef.current += 1;
      setReady(true);
      setPref(next);
    });
  }, [enabled, gateway]);

  useEffect(() => {
    if (!enabled || typeof gateway.on !== "function") return;
    return gateway.on("ui.prefs.updated", (raw: unknown) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const event = raw as { prefs?: unknown; sourceId?: unknown };
      const prefs = event.prefs;
      if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return;
      patchCachedUiPrefs(gateway, prefs as Record<string, unknown>);
      if (event.sourceId === STARTER_CHATS_SOURCE_ID || !(STARTER_CHATS_PREFS_KEY in prefs)) return;
      const remote = (prefs as Record<string, unknown>)[STARTER_CHATS_PREFS_KEY];
      const incoming = remote === null || remote === undefined ? DISABLED_STARTER_CHATS_PREF : coerceStarterChatsPref(remote);
      const merged = mergeStarterChatsPref(prefRef.current, incoming);
      generationRef.current += 1;
      setReady(true);
      setPref(merged);
      if (merged.enabled) patchCachedUiPrefs(gateway, { [STARTER_CHATS_PREFS_KEY]: merged });
      if (merged.enabled && incoming.enabled && starterPrefAddsTo(merged, incoming)) persistStarterChatsPref(gateway, merged);
    });
  }, [enabled, gateway]);

  useEffect(() => {
    if (!enabled) return;
    const previous = previousStatusRef.current;
    previousStatusRef.current = status;
    if (status !== "connected") return;
    const firstLoad = previous === null;
    const reconnected = previous !== null && previous !== "connected";
    if (reconnected) invalidateUiPrefsCache(gateway);
    const generation = generationRef.current;
    let cancelled = false;
    loadUiPrefs(gateway, { force: firstLoad || reconnected })
      .then((prefs) => {
        if (cancelled) return;
        setReady(true);
        if (generationRef.current !== generation) return;
        const remote = prefs[STARTER_CHATS_PREFS_KEY];
        setPref(remote === undefined || remote === null ? DISABLED_STARTER_CHATS_PREF : coerceStarterChatsPref(remote));
      })
      .catch(() => { if (!cancelled) setReady(true); });
    return () => { cancelled = true; };
  }, [enabled, gateway, status]);

  const markUsed = useCallback((id: StarterChatId) => markStarterChatUsed(gateway, id), [gateway]);
  const dismiss = useCallback(() => dismissStarterChats(gateway), [gateway]);
  const items = useMemo(() => (enabled && ready ? remainingStarterChats(pref) : []), [enabled, pref, ready]);
  return { ready: enabled && ready, items, markUsed, dismiss };
}
