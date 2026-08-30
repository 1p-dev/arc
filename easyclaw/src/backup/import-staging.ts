// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// Where an upload lands and how a part is counted in. `onPartUploaded` is
// idempotent per filename and promotes the import to `staged` once every
// part the master manifest names has arrived.

import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { orchestrationDataDir as dataDir } from "../easy-db/orchestration-store.js";
import { writeAudit } from "./audit.js";
import { isMasterManifest, type MasterManifest } from "./manifest.js";
import {
  createImport,
  getImport,
  incrementImportPartsReceived,
  updateImportStatus,
  type ImportRecord,
} from "./registry.js";
import { extractEntryToBuffer, readMasterManifest } from "./import-archive.js";

export function importStagingDir(importId: string): string {
  const dir = join(dataDir(), "backups", "imports", importId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Create a new import record; caller uploads parts via HTTP after this. */
export function createImportRecord(actor: string): ImportRecord {
  const id = randomUUID().replace(/-/g, "").slice(0, 22);
  importStagingDir(id); // ensure dir exists
  const rec = createImport(id, actor);
  writeAudit(actor, "import.upload", id, {});
  return rec;
}

/** Count the distinct zip parts physically present in a staging dir. */
export function countStagedParts(stagingDir: string): number {
  try {
    return readdirSync(stagingDir).filter(
      (f) => f.startsWith("export-") && f.endsWith(".zip"),
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Called after a part upload completes (the HTTP handler has already moved the
 * file into the staging dir). Recomputes the part count from what is physically
 * present (idempotent — a re-dropped part can't inflate it), learns
 * exportId/partCount the first time any manifest-bearing part is seen, and
 * promotes the import to "staged" as soon as every part has arrived.
 *
 * The master manifest lands in the LAST part, so we must NOT gate promotion on
 * a particular upload carrying it; the recompute-every-time approach makes the
 * transition independent of part arrival order.
 */
export async function onPartUploaded(
  importId: string,
  _partPath: string,
  partFilename: string,
): Promise<void> {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);

  const stagingDir = importStagingDir(importId);
  const partsReceived = countStagedParts(stagingDir);

  let partCount = rec.partCount;
  let exportId = rec.exportId;
  if (partCount == null) {
    const buf = await extractEntryToBuffer(
      join(stagingDir, partFilename),
      "manifest.json",
    );
    if (buf) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(buf.toString("utf-8"));
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === "object" && isMasterManifest(parsed as MasterManifest)) {
        const master = parsed as MasterManifest;
        partCount = master.partCount;
        exportId = master.exportId;
      }
    }
  }

  const complete =
    rec.status === "uploading" && partCount != null && partsReceived >= partCount;
  updateImportStatus(importId, complete ? "staged" : rec.status, {
    partsReceived,
    partCount: partCount ?? undefined,
    exportId: exportId ?? undefined,
  });
  if (complete) {
    writeAudit(rec.createdBy, "import.staged", importId, { exportId, partCount });
  }
}

