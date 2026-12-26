import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { createVaultApi } from "@/gateway/vaultApi";
import type { WaitingRow } from "@/lib/inbox/inbox-model";
import { vaultRequestIdOf, type VaultEntryState, type VaultRequestKind, type VaultRequestRef } from "./inbox-items";

/** Largest 32-bit signed setTimeout delay so far-future expiries never wrap to 0 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** Waits before a failed read is tried again. Few, since each read is written to the Vault's audit log. */
const VAULT_READ_RETRY_MS: readonly number[] = [5_000, 30_000, 120_000];

export type VaultStatusEntry =
  | { status: "pending"; expiresAt: number | null }
  | { status: "expired" }
  | { status: "settled" };

/** Stable cache key combining request kind (`access` | `capability`) and id. */
export function vaultStatusKey(ref: VaultRequestRef): string {
  return `${ref.kind}:${ref.id}`;
}

/** Live state of a Vault request at `now` from its cached Vault record; undefined fails open to Needs you. */
export function vaultEntryStateAt(record: VaultStatusEntry | undefined, now: number): VaultEntryState | undefined {
  if (!record) return undefined;
  if (record.status === "expired") return "expired";
  if (record.status === "settled") return "settled";
  if (record.expiresAt !== null && record.expiresAt <= now) return "expired";
  return "pending";
}

/** Nearest future expiry among currently listed pending Vault requests, or null if none. */
export function nearestVaultExpiry(
  keys: readonly string[],
  records: ReadonlyMap<string, VaultStatusEntry>,
  now: number,
): number | null {
  let nearest: number | null = null;
  for (const key of keys) {
    const entry = records.get(key);
    if (!entry || entry.status !== "pending" || entry.expiresAt === null) continue;
    if (entry.expiresAt <= now) continue;
    if (nearest === null || entry.expiresAt < nearest) nearest = entry.expiresAt;
  }
  return nearest;
}

type VaultRequestLike = {
  id: string;
  status: string;
  expiresAt?: number;
};

/** Map a Vault `accessRequests` or `capabilityRequests` response into cached statuses keyed by `${kind}:${id}`. */
export function mapVaultRequests(
  kind: VaultRequestKind,
  requestedIds: readonly string[],
  requests: readonly VaultRequestLike[],
  now: number,
): Map<string, VaultStatusEntry> {
  const byId = new Map(requests.map((r) => [r.id, r]));
  const out = new Map<string, VaultStatusEntry>();
  for (const id of requestedIds) {
    const key = vaultStatusKey({ kind, id });
    const match = byId.get(id);
    if (!match) {
      out.set(key, { status: "settled" });
    } else if (match.status === "pending") {
      const expiresAt = typeof match.expiresAt === "number" && Number.isFinite(match.expiresAt) ? match.expiresAt : null;
      if (expiresAt !== null && expiresAt <= now) out.set(key, { status: "expired" });
      else out.set(key, { status: "pending", expiresAt });
    } else if (match.status === "expired") {
      out.set(key, { status: "expired" });
    } else {
      out.set(key, { status: "settled" });
    }
  }
  return out;
}

/** Runs `again` after each failed read in turn, up to the waits above; a read that works starts the count afresh. */
function useReadRetry(): { failed: (again: () => void) => void; worked: () => void } {
  const failures = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const failed = useCallback((again: () => void) => {
    const wait = VAULT_READ_RETRY_MS[failures.current];
    if (wait === undefined) return;
    failures.current += 1;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(again, wait);
  }, []);
  const worked = useCallback(() => {
    failures.current = 0;
    window.clearTimeout(timer.current);
  }, []);
  return useMemo(() => ({ failed, worked }), [failed, worked]);
}

/**
 * Checks Vault request status and expiry for access and capability entries in the Inbox waiting list.
 *
 * Each Vault read writes an entry to the Vault's audit log, so this hook:
 * - never calls the Vault when no pending Vault request of that kind is listed;
 * - reads only the kind(s) listed (`accessRequests` for items, `capabilityRequests` for capabilities), once per new id;
 * - fails open (returns `undefined` -> stays under Needs you) if the Vault cannot be read, and tries a failed read
 *   again a few times (`VAULT_READ_RETRY_MS`);
 * - arms one timer on the nearest future `expiresAt` so an expiring request of either kind leaves Needs you without reload.
 */
export function useInboxVaultStatus(
  waitingRows: readonly WaitingRow[],
  gateway: GatewayClient,
): (ref: VaultRequestRef) => VaultEntryState | undefined {
  const { accessIds, capabilityIds, allKeys } = useMemo(() => {
    const access: string[] = [];
    const capability: string[] = [];
    const keys: string[] = [];
    for (const row of waitingRows) {
      const status = row.raw && typeof row.raw.status === "string" ? row.raw.status : "pending";
      if (status !== "pending" || row.forOthers) continue;
      const ref = vaultRequestIdOf(row.raw);
      if (!ref) continue;
      const key = vaultStatusKey(ref);
      if (keys.includes(key)) continue;
      keys.push(key);
      if (ref.kind === "access") access.push(ref.id);
      else capability.push(ref.id);
    }
    return { accessIds: access, capabilityIds: capability, allKeys: keys };
  }, [waitingRows]);

  const [records, setRecords] = useState<ReadonlyMap<string, VaultStatusEntry>>(() => new Map());
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [accessPass, setAccessPass] = useState(0);
  const [capPass, setCapPass] = useState(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const accessIdsRef = useRef<readonly string[]>(accessIds);
  accessIdsRef.current = accessIds;
  const checkedAccessRef = useRef<Set<string>>(new Set());
  const inFlightAccessRef = useRef(false);
  const accessRetry = useReadRetry();

  useEffect(() => {
    if (accessIds.length === 0 || inFlightAccessRef.current) return;
    const unseen = accessIds.filter((id) => !checkedAccessRef.current.has(id));
    if (unseen.length === 0) return;

    inFlightAccessRef.current = true;
    const snapshotIds = [...accessIds];
    for (const id of snapshotIds) checkedAccessRef.current.add(id);

    void createVaultApi(gateway)
      .accessRequests(undefined, { allProjects: true })
      .then((requests) => {
        if (!mountedRef.current) return;
        accessRetry.worked();
        const at = Date.now();
        const mapped = mapVaultRequests("access", snapshotIds, requests, at);
        setRecords((current) => {
          const next = new Map(current);
          for (const [key, entry] of mapped) next.set(key, entry);
          return next;
        });
        setClockNow(at);
      })
      .catch(() => {
        // Vault unreadable: keep these ids out of `records` so they fail open under Needs you.
        if (!mountedRef.current) return;
        accessRetry.failed(() => {
          for (const id of snapshotIds) checkedAccessRef.current.delete(id);
          setAccessPass((n) => n + 1);
        });
      })
      .finally(() => {
        inFlightAccessRef.current = false;
        if (!mountedRef.current) return;
        if (accessIdsRef.current.some((id) => !checkedAccessRef.current.has(id))) {
          setAccessPass((n) => n + 1);
        }
      });
  }, [accessPass, accessIds, accessRetry, gateway]);

  const capabilityIdsRef = useRef<readonly string[]>(capabilityIds);
  capabilityIdsRef.current = capabilityIds;
  const checkedCapRef = useRef<Set<string>>(new Set());
  const inFlightCapRef = useRef(false);
  const capRetry = useReadRetry();

  useEffect(() => {
    if (capabilityIds.length === 0 || inFlightCapRef.current) return;
    const unseen = capabilityIds.filter((id) => !checkedCapRef.current.has(id));
    if (unseen.length === 0) return;

    inFlightCapRef.current = true;
    const snapshotIds = [...capabilityIds];
    for (const id of snapshotIds) checkedCapRef.current.add(id);

    void createVaultApi(gateway)
      .capabilityRequests(undefined)
      .then((res) => {
        if (!mountedRef.current) return;
        capRetry.worked();
        const at = Date.now();
        const mapped = mapVaultRequests("capability", snapshotIds, res.requests ?? [], at);
        setRecords((current) => {
          const next = new Map(current);
          for (const [key, entry] of mapped) next.set(key, entry);
          return next;
        });
        setClockNow(at);
      })
      .catch(() => {
        // Vault unreadable: keep these ids out of `records` so they fail open under Needs you.
        if (!mountedRef.current) return;
        capRetry.failed(() => {
          for (const id of snapshotIds) checkedCapRef.current.delete(id);
          setCapPass((n) => n + 1);
        });
      })
      .finally(() => {
        inFlightCapRef.current = false;
        if (!mountedRef.current) return;
        if (capabilityIdsRef.current.some((id) => !checkedCapRef.current.has(id))) {
          setCapPass((n) => n + 1);
        }
      });
  }, [capPass, capabilityIds, capRetry, gateway]);

  const nextExpiry = useMemo(() => nearestVaultExpiry(allKeys, records, clockNow), [allKeys, clockNow, records]);
  useEffect(() => {
    if (nextExpiry === null) return;
    const wait = Math.min(Math.max(0, nextExpiry - Date.now()), MAX_TIMER_MS);
    const timer = window.setTimeout(() => setClockNow(Date.now()), wait);
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);

  return useMemo(
    () => (ref: VaultRequestRef) => vaultEntryStateAt(records.get(vaultStatusKey(ref)), clockNow),
    [clockNow, records],
  );
}
