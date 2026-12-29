import { useEffect, useState } from "react";
import type { GatewayClient } from "@/gateway/client";

/**
 * Per-gateway cache of `workspace.get` -> `workspace.localPath`, shared by the
 * Flows pages so each workspace id is looked up at most once per connection
 * (never re-fetched on `flow.run.updated` polls) and every page opening a flow
 * resolves the same workspace root.
 */

type RootGateway = Pick<GatewayClient, "request"> & { status?: string };
type CacheEntry = { localPath: string | undefined };

const cacheByGateway = new WeakMap<object, Map<string, CacheEntry>>();
const inflightByGateway = new WeakMap<object, Map<string, Promise<string | undefined>>>();

function gatewayCache(gateway: object): Map<string, CacheEntry> {
  let map = cacheByGateway.get(gateway);
  if (!map) {
    map = new Map();
    cacheByGateway.set(gateway, map);
  }
  return map;
}

function gatewayInflight(gateway: object): Map<string, Promise<string | undefined>> {
  let map = inflightByGateway.get(gateway);
  if (!map) {
    map = new Map();
    inflightByGateway.set(gateway, map);
  }
  return map;
}

/** Clear cached workspace roots for a gateway (tests only). */
export function clearWorkspaceRootCache(gateway?: object | null): void {
  if (!gateway) return;
  cacheByGateway.delete(gateway);
  inflightByGateway.delete(gateway);
}

/** Read a previously resolved workspace root synchronously, or null on a cache miss. */
export function readCachedWorkspaceRoot(
  gateway: object | null | undefined,
  workspaceId: string | undefined,
): CacheEntry | null {
  const id = workspaceId?.trim();
  if (!id || !gateway) return null;
  return cacheByGateway.get(gateway)?.get(id) ?? null;
}

/**
 * Resolve `workspace.localPath` via `workspace.get` once per `(gateway, workspaceId)`.
 * Deduplicates concurrent calls and caches only successful (`res.ok`) answers,
 * so a transient failure lets the current view carry on without a root while
 * the next opening asks again.
 */
export async function getWorkspaceRoot(
  gateway: RootGateway | null | undefined,
  workspaceId: string | undefined,
): Promise<string | undefined> {
  const id = workspaceId?.trim();
  if (!id || !gateway || typeof gateway.request !== "function") return undefined;

  const cache = gatewayCache(gateway);
  const existing = cache.get(id);
  if (existing) return existing.localPath;

  const inflight = gatewayInflight(gateway);
  const pending = inflight.get(id);
  if (pending) return pending;

  const request = Promise.resolve()
    .then(() => gateway.request("workspace.get", { id }))
    .then(
      (res) => {
        if (!res?.ok) return undefined;
        const raw = (res.payload as { workspace?: { localPath?: unknown } } | undefined)?.workspace?.localPath;
        const localPath = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
        cache.set(id, { localPath });
        return localPath;
      },
      () => undefined,
    )
    .finally(() => {
      inflight.delete(id);
    });

  inflight.set(id, request);
  return request;
}

/**
 * Subscribe to a workspace's cached `localPath` without blocking render of the
 * surrounding page. Returns `{ ready: false }` only while the one-time lookup
 * for the current `workspaceId` is still in flight; switches to another
 * `workspaceId` drop the previous workspace's root on the same render commit.
 */
export function useWorkspaceRoot(
  gateway: RootGateway | null | undefined,
  workspaceId: string | undefined,
): { ready: boolean; localPath: string | undefined } {
  const id = workspaceId?.trim() || "";
  const connected = Boolean(
    gateway
    && typeof gateway.request === "function"
    && (gateway.status === undefined || gateway.status === "connected"),
  );
  const cached = id && gateway ? readCachedWorkspaceRoot(gateway, id) : null;
  const [resolved, setResolved] = useState<{ id: string; localPath: string | undefined } | null>(null);

  useEffect(() => {
    if (!id || !gateway || !connected) return;
    if (readCachedWorkspaceRoot(gateway, id)) return;
    let alive = true;
    void getWorkspaceRoot(gateway, id).then((localPath) => {
      if (alive) setResolved({ id, localPath });
    });
    return () => {
      alive = false;
    };
  }, [gateway, id, connected]);

  if (!id) return { ready: false, localPath: undefined };
  if (cached) return { ready: true, localPath: cached.localPath };
  if (resolved && resolved.id === id) return { ready: true, localPath: resolved.localPath };
  if (!connected) return { ready: true, localPath: undefined };
  return { ready: false, localPath: undefined };
}
