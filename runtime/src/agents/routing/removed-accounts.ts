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

import { openRoutingStoreHandle } from "./store.js";

/** Why the account went. */
export type RemovedAccountCause = "operator" | "provider-disconnect" | "reconnect-retired" | "router-dropped";

export const REMOVED_ACCOUNT_CAUSES: readonly RemovedAccountCause[] = [
  "operator",
  "provider-disconnect",
  "reconnect-retired",
  "router-dropped",
];

export type RemovedAccount = { profileId: string; removedAt: number; cause: RemovedAccountCause };

type RemovedCache = { generation: number; revision: number; rows: ReadonlyMap<string, RemovedAccount> };

let cache: RemovedCache | null = null;

const EMPTY: ReadonlyMap<string, RemovedAccount> = new Map();

function isCause(value: unknown): value is RemovedAccountCause {
  return typeof value === "string" && (REMOVED_ACCOUNT_CAUSES as readonly string[]).includes(value);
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
    const stored = handle.stmt(`SELECT profile_id, removed_at, cause FROM removed_accounts`).all() as Array<{
      profile_id: string;
      removed_at: number;
      cause: string;
    }>;
    for (const row of stored) {
      const profileId = row.profile_id.trim();
      if (profileId && isCause(row.cause) && Number.isFinite(row.removed_at)) {
        rows.set(profileId, { profileId, removedAt: Number(row.removed_at), cause: row.cause });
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

/** True when `profileId` was really removed and is still missing (see {@link removedAccountOf}). */
export function isRemovedAccount(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): boolean {
  return removedAccountOf(profileId, stored) !== undefined;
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
      const upsert = handle.db.prepare(
        `INSERT INTO removed_accounts (profile_id, removed_at, cause) VALUES (?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET removed_at = excluded.removed_at, cause = excluded.cause`,
      );
      for (const id of ids) {
        upsert.run(id, now, cause);
      }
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
  try {
    const del = handle.db.prepare(`DELETE FROM removed_accounts WHERE profile_id = ?`);
    for (const id of ids) {
      changed += Number(del.run(id).changes ?? 0);
    }
  } catch {
    return 0;
  }
  if (changed > 0) {
    handle.bump();
  }
  return changed;
}
