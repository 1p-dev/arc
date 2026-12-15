import { useContext, useEffect, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { readSnapshot, type Request } from "./org-snapshot";
import type { OrgSnapshot } from "./org-types";

/**
 * The pop-up's data: the last snapshot of a chat is kept per gateway, so the
 * pop-up opens from it with no spinner and refreshes behind it. While active it
 * follows `arc.changed`, read again at most once per window (a leading and a
 * trailing edge, as `useSessionTeam` does), so a burst of journal writes costs
 * two reads.
 */

export const ORG_REFRESH_WINDOW_MS = 1_500;

const caches = new WeakMap<GatewayClient, Map<string, OrgSnapshot>>();

export function cachedSnapshot(gw: GatewayClient, sessionKey: string): OrgSnapshot | null {
  return caches.get(gw)?.get(sessionKey) ?? null;
}

function remember(gw: GatewayClient, sessionKey: string, snapshot: OrgSnapshot): void {
  let map = caches.get(gw);
  if (!map) {
    map = new Map();
    caches.set(gw, map);
  }
  map.set(sessionKey, snapshot);
}

const requestOf = (gw: GatewayClient): Request => (method, params) => gw.request(method, params);

/** Read now and keep the result, for a hover that expects the pop-up to open. Never throws. */
export function prefetchOrgSnapshot(gw: GatewayClient, sessionKey: string): void {
  void readSnapshot(requestOf(gw), sessionKey, Date.now())
    .then((snapshot) => {
      if (snapshot) remember(gw, sessionKey, snapshot);
    })
    .catch(() => undefined);
}

/** Does this `arc.changed` payload touch the arc the snapshot shows? Unknown shapes count: a read is cheap. */
export function touchesSnapshot(payload: unknown, snapshot: OrgSnapshot | null): boolean {
  const change = payload as { what?: string; rootKey?: string; sessionKey?: string } | null;
  if (!snapshot || !change || typeof change !== "object") return true;
  if (change.what === "journal" && change.rootKey) return change.rootKey === snapshot.rootKey;
  if (change.sessionKey) {
    return snapshot.sessions.some((session) => session.key === change.sessionKey);
  }
  return true;
}

export type OrgSnapshotState = {
  snapshot: OrgSnapshot | null;
  /** True when the first read failed and nothing is cached. */
  failed: boolean;
  /** True when the most recent refresh failed (cached snapshot is preserved). */
  refreshFailed?: boolean;
  /** Re-attempt reading the snapshot from the gateway. */
  retry?: () => void;
};

export function useOrgSnapshot(sessionKey: string, active: boolean): OrgSnapshotState {
  const gw = useContext(GatewayContext);
  const [seeded, setSeeded] = useState(sessionKey);
  const [snapshot, setSnapshot] = useState<OrgSnapshot | null>(() => cachedSnapshot(gw, sessionKey));
  const [failed, setFailed] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  // The chat changed: its cached snapshot lands in this commit, not one effect later.
  if (seeded !== sessionKey) {
    setSeeded(sessionKey);
    setSnapshot(cachedSnapshot(gw, sessionKey));
    setFailed(false);
    setRefreshFailed(false);
  }
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useEffect(() => {
    if (!active || !sessionKey) return;
    let live = true;
    let lastRunAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = () => {
      lastRunAt = Date.now();
      readSnapshot(requestOf(gw), sessionKey, lastRunAt)
        .then((next) => {
          if (!live) return;
          if (next) {
            remember(gw, sessionKey, next);
            setSnapshot(next);
            setFailed(false);
            setRefreshFailed(false);
          } else {
            setRefreshFailed(true);
            if (!snapshotRef.current) setFailed(true);
          }
        })
        .catch(() => {
          if (!live) return;
          setRefreshFailed(true);
          if (!snapshotRef.current) setFailed(true);
        });
    };
    const schedule = () => {
      if (timer) return;
      const wait = Math.max(0, lastRunAt + ORG_REFRESH_WINDOW_MS - Date.now());
      timer = setTimeout(() => {
        timer = null;
        run();
      }, wait);
    };
    run();
    const off = gw.on("arc.changed", (payload) => {
      if (touchesSnapshot(payload, snapshotRef.current)) schedule();
    });
    const offStatus =
      typeof gw.onStatus === "function"
        ? gw.onStatus((nextStatus) => {
            if (nextStatus === "connected") schedule();
          })
        : () => {};
    return () => {
      live = false;
      off();
      offStatus();
      if (timer) clearTimeout(timer);
    };
  }, [gw, sessionKey, active, retryTick]);

  const retry = () => setRetryTick((n) => n + 1);

  return { snapshot, failed, refreshFailed, retry };
}
