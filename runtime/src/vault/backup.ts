import { createSqliteSnapshot } from "../player-one-db/sqlite-snapshot.js";

/**
 * Produce and validate a consistent SQLite snapshot while the runtime remains online.
 *
 * The copy and its integrity check run off the event loop in the shared
 * snapshot worker (`player-one-db/sqlite-snapshot.ts`), which the backup workbench's
 * `instance` packer uses for every other database.
 */
export async function createVaultDatabaseSnapshot(sourcePath: string, destinationPath: string): Promise<number> {
  const { pages } = await createSqliteSnapshot(sourcePath, destinationPath, {
    rate: 128,
    integrityErrorMessage: "Vault backup snapshot failed SQLite integrity validation",
  });
  return pages;
}
