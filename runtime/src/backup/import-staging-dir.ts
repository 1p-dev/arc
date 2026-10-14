// Where an import's parts are staged, without loading the staging itself,
// whose zip reader the gateway's eager graph must not carry: the directory an
// import id names, and the folder a pull's partial parts are written to while
// they download (the move reads it synchronously, for the transfer component).

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { orchestrationDataDir as dataDir } from "../player-one-db/orchestration-store.js";

/** An import id: it names a staging directory, so it is never anything but letters and digits. */
export const IMPORT_ID_RE = /^[0-9a-z]{1,64}$/i;

/** An import's staging directory, without creating it. Throws for an id that is not an import id. */
export function importStagingPath(importId: string): string {
  if (!IMPORT_ID_RE.test(importId)) {
    throw new Error("invalid import id");
  }
  return join(dataDir(), "backups", "imports", importId);
}

/**
 * Where a pull writes a part while it downloads (the transfer component's
 * partial files): the import's own `.incoming/`, inside the backups tree that
 * agents cannot reach, and on the staging filesystem, so the finished part is
 * renamed into place. Created private while the import's staging exists; once
 * that is gone it is not recreated, and the path leads nowhere.
 */
export function pullPartialsDir(importId: string): string {
  const stagingDir = importStagingPath(importId);
  const dir = join(stagingDir, ".incoming");
  if (existsSync(stagingDir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}
