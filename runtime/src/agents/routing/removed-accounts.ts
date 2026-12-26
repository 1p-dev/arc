/**
 * The record of accounts that were really removed (`removed_accounts` in `routing.db`).
 *
 * A row is written in the same step that deletes an account's credential: the operator removing it, a provider
 * disconnect taking all of its accounts, or a reconnect retiring the old id. The cause `router-dropped` stands for an
 * account its router no longer lists. A row is
 * the only signal the run-time reads as "this account was removed". A credential that is merely missing from the store
 * (an older CLI rewrote the store, a per-agent store, an unseeded test store), a failed call or an account that is
 * cooling or at its limit is never read as removed: without a row, everything behaves as it did before this record.
 *
 * A row only counts while the account is still missing: {@link isRemovedAccount} takes the live profile ids, so an
 * account stored again under the same id reads as present whatever the record says, and a later removal of it
 * overwrites the row with the new time and cause.
 *
 * Reads go through a revision-keyed in-memory cache, so a hot-path check costs no SQLite statement. Leaf module:
 * imports only the routing store, so routing, sessions and auth-profile code may import it without cycles.
 */

import { createHash } from "node:crypto";
import { openRoutingStoreHandle } from "./store.js";

/** `routing_settings` key storing optional hashed router-account identities (`profileId -> sha256Hex`). */
export const REMOVED_ACCOUNT_IDENTITIES_KEY = "removedAccountIdentities";

/** `routing_settings` key storing router accounts missed on one sync while awaiting 10-minute confirmation. */
export const PENDING_ROUTER_DROPPED_KEY = "pendingRouterDroppedAccounts";

/** Minimum elapsed time between two successful router syncs missing an account before recording `router-dropped`. */
export const ROUTER_DROP_CONFIRM_MS = 10 * 60_000;

export type PendingRouterDrop = {
  profileId: string;
  connectionProfileId: string;
  /** When the first list without the account was read. */
  firstMissedAt: number;
  identityHash: string;
  /** The router lists the account again, though Arc can't use it: the ten minutes start over once a list leaves it out. */
  listedAgain?: true;
};

/** `routing_settings` key storing the highest `a<n>` account number ever issued per adapter (`adapterId -> n`). */
export const ADAPTER_ACCOUNT_HIGH_WATER_KEY = "adapterAccountHighWater";

const HIGH_WATER_VIA_RE = /^[^:]+:via:([^:]+):a([1-9]\d*)$/iu;

/**
 * Deterministic SHA-256 identity hash for a router virtual account (`routerRoot + "\0" + via.ref`).
 * Stores no raw URL, filename, or email. Returns undefined when either input is missing.
 */
export function routerAccountIdentityHash(
  routerRoot: string | undefined,
  viaRef: string | undefined,
): string | undefined {
  const root = routerRoot?.trim().replace(/\/+$/u, "").toLowerCase();
  const ref = viaRef?.trim();
  if (!root || !ref) {
    return undefined;
  }
  return createHash("sha256").update(`${root}\0${ref}`).digest("hex");
}

/** Why the account went. */
export type RemovedAccountCause = "operator" | "provider-disconnect" | "reconnect-retired" | "router-dropped";

export const REMOVED_ACCOUNT_CAUSES: readonly RemovedAccountCause[] = [
  "operator",
  "provider-disconnect",
  "reconnect-retired",
  "router-dropped",
];

export type RemovedAccount = {
  profileId: string;
  removedAt: number;
  cause: RemovedAccountCause;
  identityHash?: string;
};

type RemovedCache = { generation: number; revision: number; rows: ReadonlyMap<string, RemovedAccount> };

let cache: RemovedCache | null = null;
let pendingCache: { generation: number; revision: number; rows: ReadonlyMap<string, PendingRouterDrop> } | null = null;

const EMPTY: ReadonlyMap<string, RemovedAccount> = new Map();
const EMPTY_PENDING: ReadonlyMap<string, PendingRouterDrop> = new Map();

function isCause(value: unknown): value is RemovedAccountCause {
  return typeof value === "string" && (REMOVED_ACCOUNT_CAUSES as readonly string[]).includes(value);
}

function parseIdentityMap(raw: string | undefined): Record<string, string> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const id = key.trim();
      const hash = typeof value === "string" ? value.trim() : "";
      if (id && hash) {
        out[id] = hash;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readStoredIdentityMap(handle: NonNullable<ReturnType<typeof openRoutingStoreHandle>>): Record<string, string> {
  try {
    const row = handle
      .stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(REMOVED_ACCOUNT_IDENTITIES_KEY) as { value_json?: string } | undefined;
    return parseIdentityMap(row?.value_json);
  } catch {
    return {};
  }
}

function writeStoredIdentityMap(
  handle: NonNullable<ReturnType<typeof openRoutingStoreHandle>>,
  map: Record<string, string>,
): void {
  if (Object.keys(map).length === 0) {
    handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(REMOVED_ACCOUNT_IDENTITIES_KEY);
    return;
  }
  handle.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(REMOVED_ACCOUNT_IDENTITIES_KEY, JSON.stringify(map));
}

function parseHighWaterMap(raw: string | undefined): Record<string, number> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const adapter = key.trim().toLowerCase();
      if (adapter && typeof value === "number" && Number.isInteger(value) && value > 0) {
        out[adapter] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readStoredHighWaterMap(
  handle: NonNullable<ReturnType<typeof openRoutingStoreHandle>>,
): Record<string, number> {
  try {
    const row = handle
      .stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(ADAPTER_ACCOUNT_HIGH_WATER_KEY) as { value_json?: string } | undefined;
    return parseHighWaterMap(row?.value_json);
  } catch {
    return {};
  }
}

function writeStoredHighWaterMap(
  handle: NonNullable<ReturnType<typeof openRoutingStoreHandle>>,
  map: Record<string, number>,
): void {
  handle.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(ADAPTER_ACCOUNT_HIGH_WATER_KEY, JSON.stringify(map));
}

/** Highest `a<n>` account number recorded for `adapterId`, or 0 when none is stored or the store is unavailable. */
export function readAdapterAccountHighWater(adapterId: string): number {
  const normalized = adapterId.trim().toLowerCase();
  if (!normalized) {
    return 0;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  return readStoredHighWaterMap(handle)[normalized] ?? 0;
}

/** Advance the persisted highest `a<n>` account number for `adapterId`. No-op unless `maxNumber` is strictly higher. */
export function recordAdapterAccountHighWater(adapterId: string, maxNumber: number): void {
  const normalized = adapterId.trim().toLowerCase();
  const next = Math.floor(maxNumber);
  if (!normalized || !Number.isFinite(next) || next <= 0) {
    return;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return;
  }
  try {
    const current = readStoredHighWaterMap(handle);
    if ((current[normalized] ?? 0) >= next) {
      return;
    }
    handle.db.exec("BEGIN IMMEDIATE");
    let wrote = false;
    try {
      const latest = readStoredHighWaterMap(handle);
      if ((latest[normalized] ?? 0) < next) {
        latest[normalized] = next;
        writeStoredHighWaterMap(handle, latest);
        wrote = true;
      }
      handle.db.exec("COMMIT");
    } catch (err) {
      handle.db.exec("ROLLBACK");
      throw err;
    }
    if (wrote) {
      handle.bump();
    }
  } catch {
    // Best-effort high-water mark; never throws.
  }
}

/** Every removal row, by profile id. Empty when the routing store cannot be opened. */
export function readRemovedAccounts(): ReadonlyMap<string, RemovedAccount> {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return EMPTY;
  }
  const revision = handle.revision();
  if (cache && cache.generation === handle.generation && cache.revision === revision) {
    return cache.rows;
  }
  const rows = new Map<string, RemovedAccount>();
  try {
    const identities = readStoredIdentityMap(handle);
    const stored = handle.stmt(`SELECT profile_id, removed_at, cause FROM removed_accounts`).all() as Array<{
      profile_id: string;
      removed_at: number;
      cause: string;
    }>;
    for (const row of stored) {
      const profileId = row.profile_id.trim();
      if (profileId && isCause(row.cause) && Number.isFinite(row.removed_at)) {
        const identityHash = identities[profileId];
        rows.set(profileId, {
          profileId,
          removedAt: Number(row.removed_at),
          cause: row.cause,
          ...(identityHash ? { identityHash } : {}),
        });
      }
    }
  } catch {
    return EMPTY;
  }
  cache = { generation: handle.generation, revision, rows };
  return rows;
}

/**
 * The removal of `profileId`, when it was really removed and is still missing: `stored` is the set (or a lookup) of
 * profile ids the credential store holds now. Undefined for an account that is stored, or that is missing with no
 * removal recorded.
 */
export function removedAccountOf(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): RemovedAccount | undefined {
  const id = profileId.trim();
  if (!id) {
    return undefined;
  }
  const isStored = typeof stored === "function" ? stored(id) : stored.has(id);
  if (isStored) {
    return undefined;
  }
  return readRemovedAccounts().get(id);
}

/**
 * Whether a removal was made in Arc, where a confirm named what depends on the account. One its router deleted stops the
 * chats set to it and nothing else: rules, pools, the default and agents' lists go on with their next entry.
 */
export function wasRemovedInArc(record: RemovedAccount | undefined): record is RemovedAccount {
  return record !== undefined && record.cause !== "router-dropped";
}

/** True when `profileId` was removed in Arc and is still missing (see {@link wasRemovedInArc}). */
export function isRemovedAccount(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): boolean {
  return wasRemovedInArc(removedAccountOf(profileId, stored));
}

/**
 * Record that these accounts were removed, in one transaction. Never throws: a store that cannot be written leaves
 * the accounts unrecorded, which the run-time reads as "not known to be removed" (today's behaviour), and logs nothing
 * here because the caller's clean-up already logs the removal.
 */
export function recordRemovedAccounts(
  profileIds: readonly string[],
  cause: RemovedAccountCause,
  now: number = Date.now(),
  identities?: Readonly<Record<string, string>>,
): number {
  const ids = [...new Set(profileIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0 || !isCause(cause)) {
    return 0;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  try {
    handle.db.exec("BEGIN IMMEDIATE");
    try {
      writeRemovedAccounts(handle, ids, cause, now, identities);
      handle.db.exec("COMMIT");
    } catch (err) {
      handle.db.exec("ROLLBACK");
      throw err;
    }
  } catch {
    return 0;
  }
  handle.bump();
  return ids.length;
}

/** Writes the removals inside the caller's transaction. */
function writeRemovedAccounts(
  handle: NonNullable<ReturnType<typeof openRoutingStoreHandle>>,
  ids: readonly string[],
  cause: RemovedAccountCause,
  now: number,
  identities?: Readonly<Record<string, string>>,
): void {
  const upsert = handle.db.prepare(
    `INSERT INTO removed_accounts (profile_id, removed_at, cause) VALUES (?, ?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET removed_at = excluded.removed_at, cause = excluded.cause`,
  );
  const identityMap = readStoredIdentityMap(handle);
  let identityChanged = false;
  const highWaterMap = readStoredHighWaterMap(handle);
  let highWaterChanged = false;
  for (const id of ids) {
    upsert.run(id, now, cause);
    const hash = identities?.[id]?.trim();
    if (hash) {
      if (identityMap[id] !== hash) {
        identityMap[id] = hash;
        identityChanged = true;
      }
    } else if (Object.hasOwn(identityMap, id)) {
      delete identityMap[id];
      identityChanged = true;
    }
    const match = HIGH_WATER_VIA_RE.exec(id);
    if (match?.[1] && match[2]) {
      const adapter = match[1].toLowerCase();
      const num = Number(match[2]);
      if (num > (highWaterMap[adapter] ?? 0)) {
        highWaterMap[adapter] = num;
        highWaterChanged = true;
      }
    }
  }
  if (identityChanged) {
    writeStoredIdentityMap(handle, identityMap);
  }
  if (highWaterChanged) {
    writeStoredHighWaterMap(handle, highWaterMap);
  }
}

function readStoredPendingMap(
  handle: NonNullable<ReturnType<typeof openRoutingStoreHandle>>,
): Record<string, PendingRouterDrop> {
  try {
    const row = handle.stmt(`SELECT value_json FROM routing_settings WHERE key = ?`).get(PENDING_ROUTER_DROPPED_KEY) as
      | { value_json?: string }
      | undefined;
    const parsed = row?.value_json ? (JSON.parse(row.value_json) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, PendingRouterDrop> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const rec = val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
      const profileId = key.trim();
      const connectionProfileId = typeof rec?.connectionProfileId === "string" ? rec.connectionProfileId.trim() : "";
      const firstMissedAt = typeof rec?.firstMissedAt === "number" ? rec.firstMissedAt : Number.NaN;
      const identityHash = typeof rec?.identityHash === "string" ? rec.identityHash.trim() : "";
      if (profileId && connectionProfileId && identityHash && Number.isFinite(firstMissedAt)) {
        out[profileId] = {
          profileId,
          connectionProfileId,
          firstMissedAt,
          identityHash,
          ...(rec?.listedAgain === true ? { listedAgain: true } : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStoredPendingMap(
  handle: NonNullable<ReturnType<typeof openRoutingStoreHandle>>,
  map: Record<string, PendingRouterDrop>,
): void {
  if (Object.keys(map).length === 0) {
    handle.db.prepare(`DELETE FROM routing_settings WHERE key = ?`).run(PENDING_ROUTER_DROPPED_KEY);
    return;
  }
  handle.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(PENDING_ROUTER_DROPPED_KEY, JSON.stringify(map));
}

/**
 * Changes the waiting accounts and records those `promote` names as deleted in their router, in one transaction: an
 * account whose removal can't be recorded goes on waiting, and a later list confirms it.
 */
function updatePendingAndPromote(
  mutate: (map: Record<string, PendingRouterDrop>) => { changed: boolean; promote: PendingRouterDrop[] },
  now: number,
): number {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  let promote: PendingRouterDrop[] = [];
  let changed = false;
  try {
    handle.db.exec("BEGIN IMMEDIATE");
    try {
      const map = readStoredPendingMap(handle);
      ({ changed, promote } = mutate(map));
      if (changed) {
        writeStoredPendingMap(handle, map);
      }
      if (promote.length > 0) {
        writeRemovedAccounts(
          handle,
          promote.map((entry) => entry.profileId),
          "router-dropped",
          now,
          Object.fromEntries(promote.map((entry) => [entry.profileId, entry.identityHash])),
        );
      }
      handle.db.exec("COMMIT");
    } catch (err) {
      handle.db.exec("ROLLBACK");
      throw err;
    }
  } catch {
    return 0;
  }
  if (changed) {
    handle.bump();
  }
  return promote.length;
}

/** Pending router-dropped accounts awaiting a second successful list >= 10 minutes later. */
export function readPendingRouterDrops(): ReadonlyMap<string, PendingRouterDrop> {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return EMPTY_PENDING;
  }
  const revision = handle.revision();
  if (pendingCache && pendingCache.generation === handle.generation && pendingCache.revision === revision) {
    return pendingCache.rows;
  }
  const rows = new Map(Object.entries(readStoredPendingMap(handle)));
  pendingCache = { generation: handle.generation, revision, rows };
  return rows;
}

/** True when `profileId` is missing from `stored` and awaiting 10-minute confirmation of a router drop. */
export function isPendingRouterDrop(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): boolean {
  const id = profileId.trim();
  return Boolean(
    id && readPendingRouterDrops().has(id) && !(typeof stored === "function" ? stored(id) : stored.has(id)),
  );
}

/**
 * Reconcile pending router drops after one successful live `listAccounts` sync. Without `listedIdentities` the list
 * can't tell which accounts are gone (it was cut short, or its adapter didn't say): it marks and confirms nothing.
 */
export function reconcilePendingRouterDrops(params: {
  connectionProfileId: string;
  liveProfileIds: ReadonlySet<string>;
  /** Identity hash of every account the router listed, also of those Arc can't use. */
  listedIdentities?: ReadonlySet<string>;
  newlyMissing: ReadonlyArray<{ profileId: string; identityHash?: string }>;
  now?: number;
  confirmAfterMs?: number;
}): number {
  const connId = params.connectionProfileId.trim();
  if (!connId) {
    return 0;
  }
  const now = params.now ?? Date.now();
  const confirmAfterMs = params.confirmAfterMs ?? ROUTER_DROP_CONFIRM_MS;
  const listed = params.listedIdentities;
  return updatePendingAndPromote((map) => {
    let changed = false;
    const promote: PendingRouterDrop[] = [];
    for (const [id, entry] of Object.entries(map)) {
      if (params.liveProfileIds.has(id)) {
        delete map[id];
        changed = true;
        continue;
      }
      if (!listed || entry.connectionProfileId !== connId) {
        continue;
      }
      if (listed.has(entry.identityHash)) {
        if (!entry.listedAgain) {
          map[id] = { ...entry, listedAgain: true };
          changed = true;
        }
      } else if (entry.listedAgain) {
        const { listedAgain: _listedAgain, ...missing } = entry;
        map[id] = { ...missing, firstMissedAt: now };
        changed = true;
      } else if (now - entry.firstMissedAt >= confirmAfterMs) {
        promote.push(entry);
        delete map[id];
        changed = true;
      }
    }
    for (const item of listed ? params.newlyMissing : []) {
      const id = item.profileId.trim();
      const identityHash = item.identityHash?.trim();
      if (
        !id ||
        !identityHash ||
        listed?.has(identityHash) ||
        params.liveProfileIds.has(id) ||
        Object.hasOwn(map, id)
      ) {
        continue;
      }
      map[id] = { profileId: id, connectionProfileId: connId, firstMissedAt: now, identityHash };
      changed = true;
    }
    return { changed, promote };
  }, now);
}

/**
 * Settle the accounts still waiting on `connectionProfileId` once that connection is removed: no later list can confirm
 * them. They were gone from the router before the removal, so they count as deleted there, not as removed in Arc.
 */
export function promotePendingRouterDropsForConnection(connectionProfileId: string, now: number = Date.now()): number {
  const connId = connectionProfileId.trim();
  if (!connId) {
    return 0;
  }
  return updatePendingAndPromote((map) => {
    const promote: PendingRouterDrop[] = [];
    for (const [id, entry] of Object.entries(map)) {
      if (entry.connectionProfileId === connId) {
        promote.push(entry);
        delete map[id];
      }
    }
    return { changed: promote.length > 0, promote };
  }, now);
}

/** Forget removals (an account stored again, or a test). Never throws. */
export function forgetRemovedAccounts(profileIds: readonly string[]): number {
  const ids = [...new Set(profileIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) {
    return 0;
  }
  const handle = openRoutingStoreHandle();
  if (!handle) {
    return 0;
  }
  let changed = 0;
  let pendingChanged = false;
  try {
    handle.db.exec("BEGIN IMMEDIATE");
    try {
      const del = handle.db.prepare(`DELETE FROM removed_accounts WHERE profile_id = ?`);
      const identityMap = readStoredIdentityMap(handle);
      let identityChanged = false;
      const pendingMap = readStoredPendingMap(handle);
      for (const id of ids) {
        changed += Number(del.run(id).changes ?? 0);
        if (Object.hasOwn(identityMap, id)) {
          delete identityMap[id];
          identityChanged = true;
        }
        if (Object.hasOwn(pendingMap, id)) {
          delete pendingMap[id];
          pendingChanged = true;
        }
      }
      if (identityChanged) {
        writeStoredIdentityMap(handle, identityMap);
      }
      if (pendingChanged) {
        writeStoredPendingMap(handle, pendingMap);
      }
      handle.db.exec("COMMIT");
    } catch (err) {
      handle.db.exec("ROLLBACK");
      throw err;
    }
  } catch {
    return 0;
  }
  if (changed > 0 || pendingChanged) {
    handle.bump();
  }
  return changed;
}
