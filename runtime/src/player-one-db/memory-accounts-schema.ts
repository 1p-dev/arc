import type { DatabaseSync } from "node:sqlite";

/**
 * Memory accounts in 1p.db (private-repo/1p/plans/memory-space-providers/
 * sections/03-accounts-billing-and-access.md). Called once from
 * `migratePlayerOneDb`, the one migration owner, after `ensureSeatKeysSchema`.
 * A table and its two indexes (`idx_memory_accounts_address` and
 * `idx_memory_accounts_vault_item`), so a fresh database and a migrated one take
 * the same path and no existing row is touched.
 * `memory-providers/accounts/store.ts` is the only module that reads or writes
 * it.
 *
 * A row is one memory account the operator added: a tenant's own Fold
 * Community server, or Fold. The instance's own accounts (its chat index and
 * the bundled Fold Community) have no row: they are listed without being
 * added. `provider` is a memory provider's id, `url` its address (Fold's query
 * part), `control_url` Fold's control part where it has one, and
 * `credential_ref` the vault item holding the key or token as a native vault
 * reference (JSON), never the secret.
 *
 * `place` is the account's place for Memory: `automatic` (its memories are
 * searched in every search of the projects they are connected to, and offered
 * for saves) or `when-picked` (only when a search or a save names them).
 * `confirmed_at` is set by the last step of adding it; until then a use that
 * can bill stays `when-picked` and the account's row offers the step again.
 * Neither is a CHECK on its values, so a later image can add one without a
 * table rebuild; the store reads an unknown place as `when-picked`.
 */
export function ensureMemoryAccountsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_accounts (
      id              TEXT PRIMARY KEY CHECK (length(id) > 0),
      provider        TEXT NOT NULL CHECK (length(provider) > 0),
      name            TEXT NOT NULL CHECK (length(name) > 0),
      url             TEXT NOT NULL CHECK (length(url) > 0),
      control_url     TEXT,
      credential_ref  TEXT,
      place           TEXT NOT NULL,
      confirmed_at    INTEGER,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    )
  `);
  // One account for each address of a provider: adding the same server again reaches the account it already has.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_accounts_address ON memory_accounts(provider, url)");
  // Targeted lookup for vault deletion checks: finds accounts referencing a vault item without scanning every row.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_memory_accounts_vault_item
       ON memory_accounts(json_extract(credential_ref, '$.id'))
       WHERE credential_ref IS NOT NULL
         AND json_valid(credential_ref)
         AND json_extract(credential_ref, '$.source') = 'vault'
         AND json_extract(credential_ref, '$.provider') = 'player-one'
         AND json_extract(credential_ref, '$.id') IS NOT NULL`,
  );
}
