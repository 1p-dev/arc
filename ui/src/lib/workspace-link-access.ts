import { useEffect, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";

/**
 * Viewer-side reachability check for `workspace://` links on cards (A-1127-20).
 *
 * A card's workspace link opens only when the person looking can reach that
 * workspace through their own existing connection (`workspace.get` returns a
 * row with that exact id). On read-only shares, or when `workspace.get` fails
 * or refuses, the link stays plain text with no route.
 *
 * Results are cached per gateway client instance so multiple cards pointing at
 * the same workspace share one lookup without leaking across tests or sessions.
 */

type CacheEntry = { at: number; ok: boolean };

const POSITIVE_TTL_MS = 30_000;
const NEGATIVE_TTL_MS = 5_000;

const cacheByGateway = new WeakMap<object, Map<string, CacheEntry>>();
const inflightByGateway = new WeakMap<object, Map<string, Promise<boolean>>>();

function gatewayCache(gateway: object): Map<string, CacheEntry> {
  let map = cacheByGateway.get(gateway);
  if (!map) {
    map = new Map();
    cacheByGateway.set(gateway, map);
  }
  return map;
}

function gatewayInflight(gateway: object): Map<string, Promise<boolean>> {
  let map = inflightByGateway.get(gateway);
  if (!map) {
    map = new Map();
    inflightByGateway.set(gateway, map);
  }
  return map;
}

/** Clear cached results for a gateway (tests only). */
export function clearWorkspaceAccessCache(gateway?: object | null): void {
  if (!gateway) return;
  cacheByGateway.delete(gateway);
  inflightByGateway.delete(gateway);
}

/**
 * Checks whether the current viewer's gateway can open `workspaceId` via
 * `workspace.get`. Fails closed on missing gateway, error, or mismatched id.
 */
export async function checkWorkspaceAccessible(
  gateway: Pick<GatewayClient, "request"> | null | undefined,
  workspaceId: string,
): Promise<boolean> {
  const id = workspaceId.trim();
  if (!id || !gateway || typeof gateway.request !== "function") return false;
  const cache = gatewayCache(gateway);
  const now = Date.now();
  const cached = cache.get(id);
  if (cached && now - cached.at < (cached.ok ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS)) {
    return cached.ok;
  }
  const inflight = gatewayInflight(gateway);
  const pending = inflight.get(id);
  if (pending) return pending;

  const request = Promise.resolve()
    .then(() => gateway.request("workspace.get", { id }))
    .then(
      (res) => {
        const ws = res?.ok ? (res.payload as { workspace?: unknown } | undefined)?.workspace : null;
        const ok = Boolean(ws && typeof ws === "object" && (ws as { id?: unknown }).id === id);
        cache.set(id, { at: Date.now(), ok });
        return ok;
      },
      () => {
        cache.set(id, { at: Date.now(), ok: false });
        return false;
      },
    )
    .finally(() => {
      inflight.delete(id);
    });
  inflight.set(id, request);
  return request;
}

/** Synchronously reads a fresh cached verdict when one is already known. */
function cachedAccessible(gateway: object | null | undefined, workspaceId: string | null): boolean | null {
  if (!gateway || !workspaceId) return false;
  const cached = cacheByGateway.get(gateway)?.get(workspaceId.trim());
  if (!cached) return null;
  const ttl = cached.ok ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
  return Date.now() - cached.at < ttl ? cached.ok : null;
}

/** True once `workspace.get` succeeds for the viewer on `workspaceId`; false while unknown, denied or disabled. */
export function useWorkspaceAccessible(workspaceId: string | null, disabled = false): boolean {
  const gateway = useGateway();
  const id = !disabled && workspaceId ? workspaceId.trim() : null;
  const [ok, setOk] = useState<boolean>(() => (id ? cachedAccessible(gateway, id) === true : false));

  useEffect(() => {
    if (!id || !gateway || typeof gateway.request !== "function") {
      setOk(false);
      return;
    }
    let alive = true;
    const probe = () => {
      void checkWorkspaceAccessible(gateway, id).then((allowed) => {
        if (alive) setOk(allowed);
      });
    };
    const known = cachedAccessible(gateway, id);
    if (known !== null) {
      setOk(known);
    } else {
      setOk(false);
      probe();
    }
    if (typeof gateway.onStatus !== "function") {
      return () => {
        alive = false;
      };
    }
    const unsub = gateway.onStatus((status) => {
      if (status === "connected") {
        // Re-check on connect if the earlier probe ran before the socket opened.
        const current = cachedAccessible(gateway, id);
        if (current !== true) {
          cacheByGateway.get(gateway)?.delete(id);
          probe();
        }
      }
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [gateway, id]);

  return ok;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

/**
 * Checks every unique workspace id in `workspaceIds` for the viewer and returns
 * the set of ids whose `workspace.get` succeeded. Disabled on read-only shares.
 */
export function useAccessibleWorkspaces(workspaceIds: readonly string[], disabled = false): ReadonlySet<string> {
  const gateway = useGateway();
  const key = disabled ? "" : [...new Set(workspaceIds.map((id) => id.trim()).filter(Boolean))].sort().join("\0");
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(() => {
    if (!key) return EMPTY_SET;
    const ids = key.split("\0");
    const initial = new Set<string>();
    for (const id of ids) {
      if (cachedAccessible(gateway, id) === true) initial.add(id);
    }
    return initial.size > 0 ? initial : EMPTY_SET;
  });

  useEffect(() => {
    if (!key || !gateway || typeof gateway.request !== "function") {
      setAllowed(EMPTY_SET);
      return;
    }
    const ids = key.split("\0");
    let alive = true;
    const probeAll = (clearFailed: boolean) => {
      if (clearFailed) {
        const cache = cacheByGateway.get(gateway);
        for (const id of ids) {
          if (cache?.get(id)?.ok !== true) cache?.delete(id);
        }
      }
      void Promise.all(ids.map(async (id) => [id, await checkWorkspaceAccessible(gateway, id)] as const)).then((results) => {
        if (!alive) return;
        const next = new Set<string>();
        for (const [id, ok] of results) {
          if (ok) next.add(id);
        }
        setAllowed(next.size > 0 ? next : EMPTY_SET);
      });
    };
    probeAll(false);
    if (typeof gateway.onStatus !== "function") {
      return () => {
        alive = false;
      };
    }
    const unsub = gateway.onStatus((status) => {
      if (status === "connected") probeAll(true);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [gateway, key]);

  return allowed;
}
