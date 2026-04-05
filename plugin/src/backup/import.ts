// Import orchestrator: parses the master manifest from staged zip parts,
// extracts entries into a staging directory, computes a diff against live
// state, and applies the import per the user's resolution.

import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import yauzl from "yauzl";
import { dataDir } from "../db.js";
import type { CollisionResolution } from "./apply.js";
import { getApplier, hasApplier } from "./apply.js";
import { incrementImportPartsReceived } from "./registry.js";
import { writeAudit } from "./audit.js";
import {
  BACKUP_SCHEMA_VERSION,
  isMasterManifest,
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

/**
 * Called after a part upload completes. Moves the part into the import's
 * staging dir and, if part 1 is present, parses the master manifest to
 * discover partCount.
 */
export function onPartUploaded(
  importId: string,
  partPath: string,
  partFilename: string,
): void {
  // partPath has already been moved to the staging dir by the HTTP
  // handler; here we just inspect the contents to learn partCount.
  void partPath;
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);

  // Try to extract manifest.json from this part — if it contains a master
  // manifest, record partCount and mark as staged when all parts have
  // arrived.
  const partFullPath = join(importStagingDir(importId), partFilename);
  extractEntryToBuffer(partFullPath, "manifest.json")
    .then((buf) => {
      if (!buf) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(buf.toString("utf-8"));
      } catch {
        return;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        isMasterManifest(parsed as MasterManifest)
      ) {
        const master = parsed as MasterManifest;
        updateImportStatus(importId, "uploading", {
          exportId: master.exportId,
          partCount: master.partCount,
        });
        const current = getImport(importId)!;
        if (
          current.partsReceived >= (master.partCount ?? Number.MAX_SAFE_INTEGER)
        ) {
          updateImportStatus(importId, "staged");
          writeAudit(current.createdBy, "import.staged", importId, {
            exportId: master.exportId,
            partCount: master.partCount,
          });
        }
      }
    })
    .catch(() => {
      // ignore — part may not contain manifest.json
    });
}

/** Compute the diff for a staged import. */
export async function previewImport(importId: string): Promise<ImportDiff> {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);
  if (rec.status !== "staged" && rec.status !== "previewed") {
    throw new Error(`import not staged: ${rec.status}`);
  }

  const stagingDir = importStagingDir(importId);

  // 1. Extract all zip parts into the staging dir.
  const partFiles = readdirSync(stagingDir)
    .filter((f) => f.startsWith("export-") && f.endsWith(".zip"))
    .sort();
  for (const f of partFiles) {
    await extractAllToDir(join(stagingDir, f), stagingDir);
  }

  // 2. Read the master manifest. Prefer the sidecar file if present
  //    (contains correct part checksums); otherwise read the in-zip copy.
  const master = readMasterManifest(stagingDir);
  if (!master) throw new Error("master manifest not found in staged parts");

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
      const [depType, depId] = dep.split(":") as [EntityType, string];
      if (!hasApplier(depType)) continue;
      if (!getApplier(depType).exists(depId)) missing.push(dep);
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
  updateImportStatus(importId, "applying", {
    resolutionJson: JSON.stringify(resolution),
  });

  const stagingDir = importStagingDir(importId);
  const master = readMasterManifest(stagingDir);
  if (!master) throw new Error("master manifest missing");

  let applied = 0;
  let skipped = 0;

  try {
    for (const entity of master.entities) {
      if (!hasApplier(entity.type)) {
        skipped++;
        continue;
      }
      const key = `${entity.type}:${entity.id}`;
      const chosen = resolution.perEntity[key] ?? "overwrite";
      const applier = getApplier(entity.type);
      const wrote = await applier.apply(entity, {
        stagingDir,
        resolution: chosen,
        includeSecrets: master.flags.includeSecrets,
      });
      if (wrote) applied++;
      else skipped++;
    }
    updateImportStatus(importId, "applied", { appliedAt: Date.now() });
    writeAudit(rec.createdBy, "import.apply", importId, { applied, skipped });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    updateImportStatus(importId, "failed", { error: msg });
    writeAudit(rec.createdBy, "import.failed", importId, { error: msg });
    throw err;
  }

  return { applied, skipped };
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
  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err);
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (/\/$/.test(entry.fileName)) {
          mkdirSync(join(destDir, entry.fileName), { recursive: true });
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) return reject(openErr);
          const outPath = join(destDir, entry.fileName);
          mkdirSync(join(outPath, ".."), { recursive: true });
          const ws = createWriteStream(outPath);
          stream.pipe(ws);
          ws.on("close", () => zipfile.readEntry());
          ws.on("error", reject);
        });
      });
      zipfile.on("end", () => resolve());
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

// Used by the HTTP handler after each part is uploaded.
export function bumpPartsReceived(importId: string): number {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);
  return incrementImportPartsReceived(importId);
}
