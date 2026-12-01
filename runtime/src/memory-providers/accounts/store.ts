/**
 * The `memory_accounts` table of 1p.db: every read and write of it. The schema
 * is `player-one-db/memory-accounts-schema.ts`; input is checked where it
 * comes in (`service.ts`), and a row is read back through `accountOf`, which
 * leaves out a row it cannot read rather than guessing at it.
 */

import { getPlayerOneDb, runPlayerOneDbWrite } from "../../player-one-db/database.js";
import type { VaultRef } from "../../vault/types.js";
import { isMemoryProviderId, type MemoryProviderId } from "../types.js";

/** Where an account's memories are used: on every search of the projects they
 *  are connected to, or only when a search or a save names them. */
export type MemoryAccountPlace = "automatic" | "when-picked";

export type StoredMemoryAccount = {
  id: string;
  /** Only an addable provider is written (`service.ts`); the views leave out any other. */
  provider: MemoryProviderId;
  name: string;
  url: string;
  controlUrl?: string;
  credentialRef?: VaultRef;
  place: MemoryAccountPlace;
  /** The last step of adding it was answered. */
  confirmed: boolean;
  createdAt: number;
  updatedAt: number;
};

type Row = {
  id: string;
  provider: string;
  name: string;
  url: string;
  control_url: string | null;
  credential_ref: string | null;
  place: string;
  confirmed_at: number | null;
  created_at: number;
  updated_at: number;
};

function credentialRefOf(raw: string | null): VaultRef | undefined | null {
  if (raw === null) {
    return undefined;
  }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value?.source === "vault" && value.provider === "player-one" && typeof value.id === "string" && value.id) {
      return { source: "vault", provider: "player-one", id: value.id };
    }
  } catch {
    // Read as damaged below.
  }
  return null;
}

/** A row as an account, or null when it cannot be read as one. */
function accountOf(row: Row): StoredMemoryAccount | null {
  if (!isMemoryProviderId(row.provider)) {
    return null;
  }
  const credentialRef = credentialRefOf(row.credential_ref);
  if (credentialRef === null) {
    return null;
  }
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    url: row.url,
    ...(row.control_url ? { controlUrl: row.control_url } : {}),
    ...(credentialRef ? { credentialRef } : {}),
    // An unknown place is the one that bills nothing by surprise.
    place: row.place === "automatic" ? "automatic" : "when-picked",
    confirmed: row.confirmed_at !== null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT = "SELECT * FROM memory_accounts";

export function listStoredMemoryAccounts(): StoredMemoryAccount[] {
  const rows = getPlayerOneDb().prepare(`${SELECT} ORDER BY created_at, id`).all() as Row[];
  return rows.flatMap((row) => accountOf(row) ?? []);
}

export function readStoredMemoryAccount(id: string): StoredMemoryAccount | null {
  const row = getPlayerOneDb().prepare(`${SELECT} WHERE id = ?`).get(id) as Row | undefined;
  return row ? accountOf(row) : null;
}

export function findStoredMemoryAccount(provider: MemoryProviderId, url: string): StoredMemoryAccount | null {
  const row = getPlayerOneDb().prepare(`${SELECT} WHERE provider = ? AND url = ?`).get(provider, url) as
    | Row
    | undefined;
  return row ? accountOf(row) : null;
}

/** Exported so plan tests check the exact statement executed at runtime. */
export const FIND_MEMORY_ACCOUNTS_BY_VAULT_ITEM_ID_SQL = `${SELECT}
 WHERE credential_ref IS NOT NULL
   AND json_valid(credential_ref)
   AND json_extract(credential_ref, '$.source') = 'vault'
   AND json_extract(credential_ref, '$.provider') = 'player-one'
   AND json_extract(credential_ref, '$.id') = ?
 ORDER BY created_at, id`;

/** Targeted indexed lookup of memory accounts whose `credential_ref` names `itemId`. */
export function findStoredMemoryAccountsByVaultItemId(itemId: string): StoredMemoryAccount[] {
  const rows = getPlayerOneDb().prepare(FIND_MEMORY_ACCOUNTS_BY_VAULT_ITEM_ID_SQL).all(itemId) as Row[];
  return rows.flatMap((row) => accountOf(row) ?? []);
}

export type MemoryAccountWrite = Omit<StoredMemoryAccount, "confirmed" | "createdAt" | "updatedAt"> & {
  confirmed: boolean;
};

/** Adds the account, or brings the one at the same address up to date: a
 *  new key replaces the old reference, and the place it was given stays. */
export function saveStoredMemoryAccount(account: MemoryAccountWrite, now = Date.now()): Promise<StoredMemoryAccount> {
  return runPlayerOneDbWrite(() => {
    const db = getPlayerOneDb();
    const existing = db.prepare(`${SELECT} WHERE provider = ? AND url = ?`).get(account.provider, account.url) as
      | Row
      | undefined;
    const credentialRef = account.credentialRef ? JSON.stringify(account.credentialRef) : null;
    if (existing) {
      db.prepare(
        "UPDATE memory_accounts SET name = ?, control_url = ?, credential_ref = ?, updated_at = ? WHERE id = ?",
      ).run(account.name, account.controlUrl ?? null, credentialRef, now, existing.id);
    } else {
      db.prepare(
        `INSERT INTO memory_accounts (id, provider, name, url, control_url, credential_ref, place, confirmed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        account.id,
        account.provider,
        account.name,
        account.url,
        account.controlUrl ?? null,
        credentialRef,
        account.place,
        account.confirmed ? now : null,
        now,
        now,
      );
    }
    const saved = accountOf(
      db.prepare(`${SELECT} WHERE provider = ? AND url = ?`).get(account.provider, account.url) as Row,
    );
    if (!saved) {
      throw new Error("memory_account_write_failed");
    }
    return saved;
  });
}

/** Sets the account's place; `confirm` also answers its last step. */
export function setStoredMemoryAccountPlace(
  id: string,
  place: MemoryAccountPlace,
  confirm: boolean,
  now = Date.now(),
): Promise<StoredMemoryAccount | null> {
  return runPlayerOneDbWrite(() => {
    const db = getPlayerOneDb();
    db.prepare(
      `UPDATE memory_accounts SET place = ?, updated_at = ?${confirm ? ", confirmed_at = COALESCE(confirmed_at, ?)" : ""} WHERE id = ?`,
    ).run(...(confirm ? [place, now, now, id] : [place, now, id]));
    const row = db.prepare(`${SELECT} WHERE id = ?`).get(id) as Row | undefined;
    return row ? accountOf(row) : null;
  });
}

export function deleteStoredMemoryAccount(id: string): Promise<boolean> {
  return runPlayerOneDbWrite(
    () => Number(getPlayerOneDb().prepare("DELETE FROM memory_accounts WHERE id = ?").run(id).changes ?? 0) > 0,
  );
}

/** Where each added account's memories are used, by account id: what search
 *  and the save route read. An account with no row is the instance's own, and
 *  automatic. */
export function memoryAccountPlaces(): ReadonlyMap<string, MemoryAccountPlace> {
  return new Map(listStoredMemoryAccounts().map((account) => [account.id, account.place]));
}
