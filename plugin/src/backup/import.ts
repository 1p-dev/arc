// Import orchestrator: parses the master manifest from staged zip parts,
// extracts entries into a staging directory, computes a diff against live
// state, and applies the import per the user's resolution.

import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import yauzl from "yauzl";
import { dataDir, getDb } from "../db.js";
import { mutateConfigFile } from "../config-write.js";
import type { CollisionResolution } from "./apply.js";
import { getApplier, hasApplier, snapshotOpenClawConfigUndo } from "./apply.js";
import { writeAudit } from "./audit.js";
import { sha256Buffer } from "./zip-stream.js";
import {
  BACKUP_SCHEMA_VERSION,
  isMasterManifest,
  parseDepId,
  type EntityType,
  type ManifestEntity,
  type MasterManifest,
} from "./manifest.js";
import {
  createImport,
  getImport,
  updateImportStatus,
  type ImportRecord,
} from "./registry.js";

export interface EntityDiff {
  type: EntityType;
  id: string;
  name: string;
  action: "new" | "collision" | "missing_dep";
  missing?: string[]; // for missing_dep
}

export interface ImportDiff {
  platformVersionOk: boolean;
  schemaVersionOk: boolean;
  exportId: string;
  partCount: number;
  entities: EntityDiff[];
}

export interface ImportResolution {
  /** Per-entity resolution keyed by `<type>:<id>`. */
  perEntity: Record<string, CollisionResolution>;
  /** What to do about missing deps: abort | skip | stub. */
  missingDeps: "abort" | "skip" | "stub";
}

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
function countStagedParts(stagingDir: string): number {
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

/** Compute the diff for a staged import. */
export async function previewImport(importId: string): Promise<ImportDiff> {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);

  const stagingDir = importStagingDir(importId);

  // Self-heal: if every part is physically present but the status never flipped
  // to "staged" (e.g. parts arrived out of order), promote in place rather than
  // refusing the preview.
  let status = rec.status;
  if (status === "uploading" && rec.partCount != null) {
    const present = countStagedParts(stagingDir);
    if (present >= rec.partCount) {
      updateImportStatus(importId, "staged", { partsReceived: present });
      status = "staged";
    }
  }
  if (status !== "staged" && status !== "previewed") {
    throw new Error(`import not staged: ${status}`);
  }

  // 1. Extract all zip parts into the staging dir.
  const partFiles = readdirSync(stagingDir)
    .filter((f) => f.startsWith("export-") && f.endsWith(".zip"))
    .sort();
  for (const f of partFiles) {
    await extractAllToDir(join(stagingDir, f), stagingDir);
  }

  // 2. Read the master manifest. Prefer the sidecar file if present
  //    (carries correct part checksums); otherwise read the in-zip copy.
  const master = readMasterManifest(stagingDir);
  if (!master) throw new Error("master manifest not found in staged parts");

  // 2b. Completeness + integrity: every declared part present, every entity's
  //     primary file present and matching its recorded checksum. Fail closed.
  validateStagedExport(master, stagingDir, partFiles.length);

  // 3. Validate schema / platform.
  const schemaVersionOk = master.schemaVersion === BACKUP_SCHEMA_VERSION;
  const platformVersionOk = true; // permissive for v1

  // 4. Build diff.
  const presentIds = new Set(
    master.entities.map((e) => `${e.type}:${e.id}`),
  );
  const diff: EntityDiff[] = [];
  for (const entity of master.entities) {
    if (!hasApplier(entity.type)) {
      diff.push({
        type: entity.type,
        id: entity.id,
        name: entity.name,
        action: "new",
      });
      continue;
    }
    const applier = getApplier(entity.type);
    const action = applier.exists(entity.id) ? "collision" : "new";
    // Missing deps: any dep not present in the export itself that also
    // does not exist live.
    const missing: string[] = [];
    for (const dep of entity.deps) {
      if (presentIds.has(dep)) continue;
      // Use parseDepId (splits on the FIRST colon) so flow deps
      // `flow:<workspaceId>::<flowName>` resolve to the full id, not a truncated
      // one — a manual dep.split(":") would corrupt the id.
      const parsed = parseDepId(dep);
      if (!parsed || !hasApplier(parsed.type)) continue;
      if (!getApplier(parsed.type).exists(parsed.id)) missing.push(dep);
    }
    diff.push({
      type: entity.type,
      id: entity.id,
      name: entity.name,
      action: missing.length > 0 ? "missing_dep" : action,
      ...(missing.length > 0 ? { missing } : {}),
    });
  }

  updateImportStatus(importId, "previewed", {
    diffJson: JSON.stringify(diff),
  });
  writeAudit(rec.createdBy, "import.preview", importId, {
    entities: diff.length,
  });

  return {
    platformVersionOk,
    schemaVersionOk,
    exportId: master.exportId,
    partCount: master.partCount,
    entities: diff,
  };
}

/** Apply the import using the supplied per-entity resolution. */
export async function applyImport(
  importId: string,
  resolution: ImportResolution,
): Promise<{ applied: number; skipped: number }> {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);
  if (rec.status !== "previewed") {
    throw new Error(`import not previewed: ${rec.status}`);
  }

  // Reject unsupported resolutions BEFORE mutating anything — `clone` is not
  // implemented and would otherwise throw mid-apply, after partial writes.
  if (Object.values(resolution.perEntity).includes("clone")) {
    throw new Error("clone resolution is not yet supported");
  }

  const stagingDir = importStagingDir(importId);
  const master = readMasterManifest(stagingDir);
  if (!master) throw new Error("master manifest missing");

  // Re-validate integrity right before mutating (preview may have been a while
  // ago, and apply is the destructive step).
  validateStagedExport(master, stagingDir, countStagedParts(stagingDir));

  // Honour the missing-dependency policy using the diff computed at preview.
  const diff: EntityDiff[] = rec.diffJson
    ? (JSON.parse(rec.diffJson) as EntityDiff[])
    : [];
  const missingDepKeys = new Set(
    diff.filter((d) => d.action === "missing_dep").map((d) => `${d.type}:${d.id}`),
  );
  if (missingDepKeys.size > 0) {
    if (resolution.missingDeps === "abort") {
      throw new Error(
        `missing dependencies: ${[...missingDepKeys].join(", ")}`,
      );
    }
    if (resolution.missingDeps === "stub") {
      throw new Error("stub resolution for missing dependencies is not yet supported");
    }
    // "skip": entities whose deps are missing are excluded from the loop below.
  }

  updateImportStatus(importId, "applying", {
    resolutionJson: JSON.stringify(resolution),
  });

  const db = getDb();
  // Filesystem writes are not covered by the SQLite transaction, so collect
  // undo closures (run in reverse on rollback) and cleanup closures (run after
  // a successful commit, e.g. to drop snapshot backups).
  const fsUndo: Array<() => void> = [];
  const fsCleanup: Array<() => void> = [];
  // openclaw.json + the per-agent mirror files are written outside the DB;
  // snapshot them so an agent apply can be rolled back atomically — only needed
  // when the import actually includes an agent.
  if (master.entities.some((e) => e.type === "agent")) {
    fsUndo.push(snapshotOpenClawConfigUndo());
  }

  let applied = 0;
  let skipped = 0;

  try {
    // Inside the try so a BEGIN failure (e.g. a stray open transaction) lands in
    // the catch and the import goes to "failed" rather than being stranded at
    // "applying".
    db.exec("BEGIN");
    for (const entity of master.entities) {
      const key = `${entity.type}:${entity.id}`;
      if (!hasApplier(entity.type)) {
        skipped++;
        continue;
      }
      if (resolution.missingDeps === "skip" && missingDepKeys.has(key)) {
        skipped++;
        continue;
      }
      const chosen = resolution.perEntity[key] ?? "overwrite";
      const applier = getApplier(entity.type);
      const wrote = await applier.apply(entity, {
        stagingDir,
        resolution: chosen,
        includeSecrets: master.flags.includeSecrets,
        fsUndo,
        fsCleanup,
      });
      if (wrote) applied++;
      else skipped++;
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // already rolled back / no active txn
    }
    for (const undo of fsUndo.reverse()) {
      try {
        undo();
      } catch {
        // best-effort filesystem rollback
      }
    }
    // Re-sync the gateway's runtime snapshot with the rolled-back disk state
    // (#139): the forward agent apply persisted via the snapshot-refreshing
    // path, but the undo above restores the file raw -- without this, the
    // stale snapshot still holds the rolled-back agent and the gateway's next
    // own write would re-persist it (the #137 clobber mechanism on the
    // rollback path). A no-op mutation rewrites the restored state through
    // the standard path, refreshing the snapshot. Best-effort: if the
    // restored config cannot be re-persisted, the stale-snapshot window
    // remains until the next successful config write, same as before.
    if (fsUndo.length > 0) {
      try {
        await mutateConfigFile(() => true);
      } catch {
        // best-effort snapshot resync
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    updateImportStatus(importId, "failed", { error: msg });
    writeAudit(rec.createdBy, "import.failed", importId, { error: msg });
    throw err;
  }

  // Committed — drop filesystem snapshot backups.
  for (const done of fsCleanup) {
    try {
      done();
    } catch {
      // best-effort cleanup
    }
  }
  updateImportStatus(importId, "applied", { appliedAt: Date.now() });
  writeAudit(rec.createdBy, "import.apply", importId, { applied, skipped });
  return { applied, skipped };
}

/**
 * Completeness + integrity gate. Throws if a declared part is missing or any
 * entity's primary file is absent or its checksum doesn't match. Entity paths
 * come from a (possibly hostile) manifest, so they are containment-checked
 * against the staging dir before being read.
 */
function validateStagedExport(
  master: MasterManifest,
  stagingDir: string,
  partsPresent: number,
): void {
  if (typeof master.partCount === "number" && partsPresent < master.partCount) {
    throw new Error(
      `incomplete import: ${partsPresent} of ${master.partCount} parts present`,
    );
  }
  for (const entity of master.entities) {
    if (!hasApplier(entity.type)) continue;
    const abs = safeStagingPath(stagingDir, entity.path);
    if (!existsSync(abs)) {
      throw new Error(
        `missing entity file in archive: ${entity.type}:${entity.id} (${entity.path})`,
      );
    }
    if (entity.sha256) {
      const actual = sha256Buffer(readFileSync(abs));
      if (actual !== entity.sha256) {
        throw new Error(
          `checksum mismatch for ${entity.type}:${entity.id} (${entity.path})`,
        );
      }
    }
  }
}

/** Resolve a manifest-supplied relative path and confirm it stays in `root`.
 *  Exported for tests (the zip-slip / path-containment guard). */
export function safeStagingPath(root: string, relPath: string): string {
  const resolvedRoot = resolve(root);
  const abs = resolve(resolvedRoot, relPath);
  if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + sep)) {
    throw new Error(`archive entry escapes staging dir: ${relPath}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Zip extraction helpers (yauzl-based)
// ---------------------------------------------------------------------------

function readMasterManifest(stagingDir: string): MasterManifest | null {
  // Prefer sidecar file.
  const sidecars = readdirSync(stagingDir).filter((f) =>
    f.endsWith(".master-manifest.json"),
  );
  if (sidecars.length > 0) {
    const raw = readFileSync(join(stagingDir, sidecars[0]), "utf-8");
    return JSON.parse(raw) as MasterManifest;
  }
  // Fall back to extracted manifest.json in the staging root (extracted
  // from part 1).
  const candidate = join(stagingDir, "manifest.json");
  if (existsSync(candidate)) {
    const raw = readFileSync(candidate, "utf-8");
    const parsed = JSON.parse(raw) as MasterManifest;
    if (isMasterManifest(parsed)) return parsed;
  }
  return null;
}

async function extractAllToDir(zipPath: string, destDir: string): Promise<void> {
  await new Promise<void>((resolveP, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err);
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        // Zip-slip guard: reject any entry that would resolve outside destDir
        // (../ traversal, absolute paths, drive letters). Fail the whole import.
        let outPath: string;
        try {
          outPath = safeStagingPath(destDir, entry.fileName);
        } catch (guardErr) {
          zipfile.close();
          reject(guardErr);
          return;
        }
        if (/\/$/.test(entry.fileName)) {
          mkdirSync(outPath, { recursive: true });
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) return reject(openErr);
          mkdirSync(join(outPath, ".."), { recursive: true });
          const ws = createWriteStream(outPath);
          stream.pipe(ws);
          ws.on("close", () => zipfile.readEntry());
          ws.on("error", reject);
        });
      });
      zipfile.on("end", () => resolveP());
      zipfile.on("error", reject);
    });
  });
}

async function extractEntryToBuffer(
  zipPath: string,
  entryName: string,
): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err);
      let found: Buffer | null = null;
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (entry.fileName !== entryName) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) return reject(openErr);
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("end", () => {
            found = Buffer.concat(chunks);
            zipfile.close();
          });
          stream.on("error", reject);
        });
      });
      zipfile.on("close", () => resolve(found));
      zipfile.on("error", reject);
    });
  });
}

