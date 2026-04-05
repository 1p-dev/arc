// Export orchestrator: walks the resolved selection, streams entities into
// multi-part zip archives, writes the master manifest as the final entry,
// registers parts with serve-file, and updates the export record.

import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dataDir } from "../db.js";
import { writeAudit } from "./audit.js";
import { resolveSelection } from "./deps.js";
import {
  BACKUP_SCHEMA_VERSION,
  type ExportFlags,
  type ManifestEntity,
  type ManifestPart,
  type MasterManifest,
  type PartManifest,
  type Selection,
} from "./manifest.js";
import { getPacker } from "./pack.js";
import {
  addExportPart,
  createExport,
  markExportFailed,
  markExportReady,
  type ExportRecord,
} from "./registry.js";
import { ZipPartWriter } from "./zip-stream.js";

export interface StartExportOptions {
  selection: Selection;
  flags: ExportFlags;
  actor: string;
  /** Platform version string (e.g. git sha). Embedded in manifest. */
  platformVersion: string;
  /** TTL in milliseconds (default 24h). */
  ttlMs?: number;
  /**
   * Called for each finalized part; caller registers it with serve-file
   * and returns a download token.
   */
  onPartFinalized: (part: {
    partNumber: number;
    path: string;
    filename: string;
    bytes: number;
    sha256: string;
  }) => Promise<{ serveToken: string }>;
  /** Called when the export finishes (success or failure). */
  onComplete?: (record: ExportRecord) => void;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export function backupsDir(): string {
  const dir = join(dataDir(), "backups", "exports");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Kick off an export. Returns the exportId synchronously; the build runs
 * in the background and the caller is notified via onPartFinalized /
 * onComplete.
 */
export function startExport(options: StartExportOptions): string {
  const exportId = randomUUID().replace(/-/g, "").slice(0, 22);
  const record = createExport({
    id: exportId,
    createdBy: options.actor,
    selection: options.selection,
    flags: options.flags,
  });
  writeAudit(options.actor, "export.start", exportId, {
    selection: options.selection,
    flags: options.flags,
  });

  void runExport(exportId, options, record).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    markExportFailed(exportId, msg);
    writeAudit(options.actor, "export.failed", exportId, { error: msg });
    if (options.onComplete) {
      options.onComplete({ ...record, status: "failed", error: msg });
    }
  });

  return exportId;
}

async function runExport(
  exportId: string,
  options: StartExportOptions,
  record: ExportRecord,
): Promise<void> {
  const outDir = join(backupsDir(), exportId);
  mkdirSync(outDir, { recursive: true });

  const resolved = resolveSelection(
    options.selection,
    options.flags.includeDependencies,
  );

  const writer = new ZipPartWriter({ outDir, exportId });
  const entities: ManifestEntity[] = [];
  const skipped: Array<{ type: string; id: string; reason: string }> = [];

  for (const resolvedEntity of resolved) {
    const packer = getPacker(resolvedEntity.type);
    try {
      const entity = await packer.pack(resolvedEntity.id, {
        writer,
        includeWorkspaceFiles: options.flags.includeWorkspaceFiles,
        includeSecrets: options.flags.includeSecrets,
      });
      entities.push(entity);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (options.flags.skipOnError) {
        skipped.push({ type: resolvedEntity.type, id: resolvedEntity.id, reason });
        continue;
      }
      throw err;
    }
  }

  // Write the master manifest as the final entry of whichever part is
  // currently open. We fill in `parts` with placeholders now and write a
  // corrected sidecar manifest after close (see below).
  const partsSoFar = writer.openPartNumber;
  const placeholderParts: ManifestPart[] = [];
  for (let i = 1; i <= partsSoFar; i++) {
    placeholderParts.push({
      partNumber: i,
      filename: partFilenameFor(exportId, i),
      sha256: "",
      bytes: 0,
    });
  }
  const master: MasterManifest = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportId,
    partNumber: 1,
    partCount: partsSoFar,
    platformVersion: options.platformVersion,
    createdAt: new Date().toISOString(),
    createdBy: { user: options.actor },
    selection: options.selection,
    flags: options.flags,
    entities,
    parts: placeholderParts,
  };
  await writer.append("manifest.json", JSON.stringify(master, null, 2));

  const writtenParts = await writer.close();
  const totalBytes = writtenParts.reduce((n, p) => n + p.bytes, 0);
  const ttlExpiresAt = Date.now() + (options.ttlMs ?? DEFAULT_TTL_MS);

  for (const p of writtenParts) {
    const { serveToken } = await options.onPartFinalized({
      partNumber: p.partNumber,
      path: p.path,
      filename: p.filename,
      bytes: p.bytes,
      sha256: p.sha256,
    });
    addExportPart({
      exportId,
      partNumber: p.partNumber,
      filename: p.filename,
      sha256: p.sha256,
      bytes: p.bytes,
      serveToken,
    });
  }

  // Write an authoritative sidecar manifest next to the parts. Readers
  // that want the correct parts[] checksums should prefer this file over
  // the in-zip copy (which has placeholder checksums because it's written
  // before the zips are finalized).
  const finalMaster: MasterManifest = {
    ...master,
    partCount: writtenParts.length,
    parts: writtenParts.map((p) => ({
      partNumber: p.partNumber,
      filename: p.filename,
      sha256: p.sha256,
      bytes: p.bytes,
    })),
  };
  writeFileSync(
    join(outDir, `export-${exportId}.master-manifest.json`),
    JSON.stringify(finalMaster, null, 2),
    "utf-8",
  );
  for (const p of writtenParts) {
    if (p.partNumber === 1) continue;
    const slim: PartManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportId,
      partNumber: p.partNumber,
      partCount: writtenParts.length,
      files: [],
    };
    writeFileSync(
      join(outDir, `${p.filename}.manifest.json`),
      JSON.stringify(slim, null, 2),
      "utf-8",
    );
  }

  markExportReady(exportId, writtenParts.length, totalBytes, ttlExpiresAt);
  writeAudit(options.actor, "export.ready", exportId, {
    partCount: writtenParts.length,
    totalBytes,
    entityCount: entities.length,
    skippedCount: skipped.length,
    ...(skipped.length > 0 ? { skipped } : {}),
  });

  if (options.onComplete) {
    options.onComplete({
      ...record,
      status: "ready",
      partCount: writtenParts.length,
      totalBytes,
      ttlExpiresAt,
    });
  }
}

function partFilenameFor(exportId: string, partNumber: number): string {
  return `export-${exportId}-part-${String(partNumber).padStart(3, "0")}.zip`;
}
