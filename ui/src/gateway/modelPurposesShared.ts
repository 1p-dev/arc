/**
 * The tab's one copy of `models.purposes`, shared by every `useModelPurposes`.
 *
 * Thirteen surfaces read it (the picker, the Auto switch, the admin model
 * pages, the voice settings), and each kept its own copy, asked on mount and
 * again on every `config.changed`, whatever the change. With several mounted
 * together a config write cost each tab several identical reads, each loading
 * the accounts store per purpose and provider on the runtime (whole-scan audit
 * row 14, 1 Dec 2026). Now:
 *
 * - one request in flight per gateway; a reader that mounts while it runs waits
 *   for the same answer;
 * - a reader mounting while no other is mounted asks again (painting the kept
 *   answer meanwhile), as each did before, so a page opened later never shows
 *   an answer older than its own mount;
 * - a burst of `config.changed` becomes one read at its end, and none while no
 *   reader is mounted (the next mount asks);
 * - `refresh()` after a write always asks anew.
 */

import { createThrottledTask, type ThrottledTask } from "@/lib/throttledTask";

export type PurposesResponse<T> = { ok: boolean; payload?: T; error?: { message?: string } };

export interface PurposesGateway {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, handler: (payload: unknown) => void): () => void;
}

export interface PurposesSnapshot<T> {
  purposes: T | null;
  /** Nothing answered yet, and the first read has not failed. */
  loading: boolean;
  error: string | null;
}

/** How long a burst of config writes is gathered before the one read. */
export const PURPOSES_CONFIG_COALESCE_MS = 400;

interface Store<T> {
  snapshot: PurposesSnapshot<T>;
  listeners: Set<() => void>;
  generation: number;
  inflight: Promise<void> | null;
  readers: number;
  stale: boolean;
  configRead: ThrottledTask | null;
  offConfig: (() => void) | null;
}

const stores = new WeakMap<object, Store<unknown>>();

function storeFor<T>(gw: PurposesGateway): Store<T> {
  let store = stores.get(gw) as Store<T> | undefined;
  if (!store) {
    store = {
      snapshot: { purposes: null, loading: true, error: null },
      listeners: new Set(),
      generation: 0,
      inflight: null,
      readers: 0,
      stale: true,
      configRead: null,
      offConfig: null,
    };
    stores.set(gw, store as Store<unknown>);
  }
  return store;
}

function publish<T>(store: Store<T>, next: PurposesSnapshot<T>): void {
  store.snapshot = next;
  for (const listener of [...store.listeners]) listener();
}

/** Ask the runtime. With `force`, a read already in flight is superseded. */
export function fetchPurposes<T>(gw: PurposesGateway, force = false): Promise<void> {
  const store = storeFor<T>(gw);
  if (store.inflight && !force) return store.inflight;
  const id = ++store.generation;
  store.stale = false;
  const run = (async () => {
    try {
      const response = (await gw.request("models.purposes", {})) as PurposesResponse<T>;
      if (id !== store.generation) return;
      if (response.ok && response.payload) {
        publish(store, { purposes: response.payload, loading: false, error: null });
      } else {
        publish(store, {
          ...store.snapshot,
          loading: false,
          error: response.error?.message ?? "Couldn't load the model lists",
        });
      }
    } catch (err) {
      if (id !== store.generation) return;
      publish(store, { ...store.snapshot, loading: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (store.inflight === run) store.inflight = null;
    }
  })();
  store.inflight = run;
  return run;
}

function onConfigChanged<T>(gw: PurposesGateway, store: Store<T>): void {
  store.stale = true;
  store.configRead ??= createThrottledTask(
    () => {
      if (store.readers > 0) void fetchPurposes<T>(gw, true);
    },
    { windowMs: PURPOSES_CONFIG_COALESCE_MS, leading: false },
  );
  store.configRead.request();
}

/**
 * Count a mounted reader for as long as it stays mounted. The first one wires
 * the gateway's `config.changed` and asks for a fresh answer; the last one to
 * leave unwires it. Returns the release.
 */
export function retainPurposesReader<T>(gw: PurposesGateway, connected: boolean): () => void {
  const store = storeFor<T>(gw);
  store.readers += 1;
  if (!store.offConfig) store.offConfig = gw.on("config.changed", () => onConfigChanged(gw, store));
  if (connected && (store.readers === 1 || store.stale)) void fetchPurposes<T>(gw, store.readers === 1);
  return () => {
    store.readers -= 1;
    if (store.readers > 0) return;
    store.offConfig?.();
    store.offConfig = null;
    store.configRead?.cancel();
  };
}

export function subscribePurposes<T>(gw: PurposesGateway, listener: () => void): () => void {
  const store = storeFor<T>(gw);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getPurposesSnapshot<T>(gw: PurposesGateway): PurposesSnapshot<T> {
  return storeFor<T>(gw).snapshot;
}
