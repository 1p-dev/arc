/**
 * Live telephone calls by chat, for the surfaces outside the thread.
 *
 * The thread's own components read the call index from TelephonyCallsContext.
 * The sidebar row, the chat header and the composer hint sit outside that
 * provider (the sidebar outside the chat altogether), so the provider also
 * publishes each session's index here and they subscribe by session key. Same
 * shape as VoiceSessionContext's store: a tiny external store, re-rendering a
 * consumer only when its own answer changes.
 *
 * The publisher is the loaded transcript of a chat this tab has open, so the
 * store is exact for open chats and silent for the rest; a runtime feed of
 * live calls on unopened chats would land through publishTelephonyCalls too
 * (cross-cutting alert, 2026-09-03).
 */
import { useSyncExternalStore } from "react";
import { EMPTY_TELEPHONY_CALL_INDEX, type TelephonyCallIndex, type TelephonyCallRecord } from "./telephony-calls";

type Listener = () => void;

const indexes = new Map<string, TelephonyCallIndex>();
const listeners = new Set<Listener>();
const EMPTY_KEYS: ReadonlySet<string> = new Set();
let liveKeys: ReadonlySet<string> = EMPTY_KEYS;

function normaliseKey(sessionKey: string | undefined): string {
  return (sessionKey ?? "").trim().toLowerCase();
}

function recomputeLiveKeys(): void {
  const next = new Set<string>();
  for (const [key, index] of indexes) {
    if (index.live) next.add(key);
  }
  liveKeys = next.size === 0 ? EMPTY_KEYS : next;
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** Record a chat's call index. An empty index forgets the chat. */
export function publishTelephonyCalls(sessionKey: string, index: TelephonyCallIndex): void {
  const key = normaliseKey(sessionKey);
  if (!key) return;
  const current = indexes.get(key);
  if (current === index) return;
  if (index.calls.size === 0) {
    if (current === undefined) return;
    indexes.delete(key);
  } else {
    indexes.set(key, index);
  }
  recomputeLiveKeys();
  notify();
}

export function clearTelephonyCalls(sessionKey: string): void {
  const key = normaliseKey(sessionKey);
  if (!key || !indexes.has(key)) return;
  indexes.delete(key);
  recomputeLiveKeys();
  notify();
}

export function subscribeTelephonyCalls(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTelephonyCallIndex(sessionKey: string | undefined): TelephonyCallIndex {
  return indexes.get(normaliseKey(sessionKey)) ?? EMPTY_TELEPHONY_CALL_INDEX;
}

/** Lower-cased session keys with a live telephone call, matching the sidebar's own key lookups. */
export function getLiveTelephoneCallKeys(): ReadonlySet<string> {
  return liveKeys;
}

export function useTelephonyCallIndex(sessionKey: string | undefined): TelephonyCallIndex {
  return useSyncExternalStore(subscribeTelephonyCalls, () => getTelephonyCallIndex(sessionKey));
}

export function useLiveTelephoneCall(sessionKey: string | undefined): TelephonyCallRecord | null {
  return useSyncExternalStore(subscribeTelephonyCalls, () => getTelephonyCallIndex(sessionKey).live);
}

export function useLiveTelephoneCallKeys(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeTelephonyCalls, getLiveTelephoneCallKeys);
}

/** Tests share the module; each one starts from an empty store. */
export function resetTelephonyCallStoreForTests(): void {
  indexes.clear();
  liveKeys = EMPTY_KEYS;
  notify();
}
