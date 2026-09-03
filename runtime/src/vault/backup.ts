import * as fs from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";

/** Produce and validate a consistent SQLite snapshot while the runtime remains online. */
export async function createVaultDatabaseSnapshot(sourcePath: string, destinationPath: string): Promise<number> {
  const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5_000 });
  try {
    const pages = await backup(source, destinationPath, { rate: 128 });
    const snapshot = new DatabaseSync(destinationPath, { readOnly: true, timeout: 5_000 });
    try {
      const result = snapshot.prepare("PRAGMA quick_check").get() as
        | {
            quick_check?: unknown;
          }
        | undefined;
      if (result?.quick_check !== "ok") {
        throw new Error("Vault backup snapshot failed SQLite integrity validation");
      }
    } finally {
      snapshot.close();
    }
    if (process.platform !== "win32") {
      fs.chmodSync(destinationPath, 0o600);
    }
    return pages;
  } finally {
    source.close();
  }
}
