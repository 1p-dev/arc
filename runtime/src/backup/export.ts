// Export orchestrator: walks the resolved selection, streams entities into
// multi-part zip archives, writes the master manifest as the final entry,
// registers parts with serve-file, and updates the export record.

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orchestrationDataDir as dataDir } from "../easy-db/orchestration-store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readProjectAvatarImage } from "../projects/avatars.js";
import { writeAudit } from "./audit.js";
import { resolveSelection } from "./deps.js";
import {
  BACKUP_SCHEMA_VERSION,
  type ExportFlags,
  type ExportScope,
  type ManifestEntity,
  type MasterManifestV6,
  type PartManifest,
  type Selection,
} from "./manifest.js";
import { EmptyEntityError, getPacker } from "./pack.js";
import { addExportPart, createExport, markExportFailed, markExportReady, type ExportRecord } from "./registry.js";
import {
  captureExportProjectGraph,
  filterGraphToExportedEntities,
  filterGraphToProjects,
  validateExportScope,
  validateSelectionAgainstProjectGraph,
} from "./scope.js";
import { sha256Buffer, ZipPartWriter } from "./zip-stream.js";

export interface StartExportOptions {
  selection: Selection;
  scope: ExportScope;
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

const log = createSubsystemLogger("backup");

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
    scope: options.scope,
    flags: options.flags,
  });
  writeAudit(options.actor, "export.start", exportId, {
    selection: options.selection,
    scope: options.scope,
    flags: options.flags,
  });

  void runExport(exportId, options, record).catch((err) => failExport(exportId, options, record, err));

  return exportId;
}

/**
 * The export's failure path. It runs detached from any request, so nothing may escape
 * it: a throw here (the store closed under the export, a caller's `onComplete` that
 * throws) would be an unhandled rejection in the gateway. Each step is attempted, and
 * what cannot be recorded is logged.
 */
function failExport(exportId: string, options: StartExportOptions, record: ExportRecord, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  log.warn(`export ${exportId} failed: ${msg}`);
  try {
    markExportFailed(exportId, msg);
    writeAudit(options.actor, "export.failed", exportId, { error: msg });
  } catch (recordErr) {
    log.warn(
      `export ${exportId}: could not record the failure: ${recordErr instanceof Error ? recordErr.message : String(recordErr)}`,
    );
  }
  try {
    options.onComplete?.({ ...record, status: "failed", error: msg });
  } catch (completeErr) {
    log.warn(
      `export ${exportId}: onComplete threw: ${completeErr instanceof Error ? completeErr.message : String(completeErr)}`,
    );
  }
}

async function runExport(exportId: string, options: StartExportOptions, record: ExportRecord): Promise<void> {
  const outDir = join(backupsDir(), exportId);
  mkdirSync(outDir, { recursive: true });

  validateExportScope(options.scope, options.selection);
  const projectGraph = captureExportProjectGraph(options.scope);
  const eligibleIds =
    options.scope.kind === "global" ? undefined : validateSelectionAgainstProjectGraph(options.selection, projectGraph);

  // Resolve the operator's requested entities before adding container-owned
  // defaults. In an all-Projects scope, every Project is eligible, but a narrow
  // selection must not pull every unrelated Project Workspace (and its files)
  // into the archive merely because defaults are mandatory for touched Projects.
  const projectIds = projectGraph.projects.map((project) => project.sourceId);
  const selected = await resolveSelection(options.selection, options.flags.includeDependencies, {
    eligibleIds,
    projectIds,
  });
  const touchedProjectGraph = filterGraphToExportedEntities(
    projectGraph,
    selected,
    options.scope.kind === "project" ? [options.scope.projectId] : [],
  );
  const selectedProjectIds = touchedProjectGraph.projects.map((project) => project.sourceId);
  const selectedProjectGraph = filterGraphToProjects(projectGraph, selectedProjectIds);
  const requiredDefaultWorkspaces = selectedProjectGraph.projects.flatMap((project) =>
    project.defaultWorkspaceSourceId
      ? [
          {
            type: "workspace" as const,
            id: project.defaultWorkspaceSourceId,
            reason: `Project default Workspace for ${project.sourceId}`,
          },
        ]
      : [],
  );
  const requiredDefaultWorkspaceKeys = new Set(
    requiredDefaultWorkspaces.map((workspace) => `${workspace.type}:${workspace.id}`),
  );
  const resolved = await resolveSelection(options.selection, options.flags.includeDependencies, {
    eligibleIds,
    projectIds: selectedProjectIds,
    requiredEntities: requiredDefaultWorkspaces,
  });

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
        includeAgentSkills: options.flags.includeAgentSkills ?? false,
        projectIds: selectedProjectIds,
      });
      entities.push({
        ...entity,
        logicalKey: entity.logicalKey ?? entity.id,
        addedBy: resolvedEntity.addedBy,
        ...(resolvedEntity.dependencyReason ? { dependencyReason: resolvedEntity.dependencyReason } : {}),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // An empty entity is skipped whatever the flags say. `skipOnError` is
      // about tolerating a packer that FAILED; nothing failed here, and an
      // export that aborts over an empty directory refuses to back up the
      // instance for a reason the operator cannot act on from the message.
      if (err instanceof EmptyEntityError) {
        skipped.push({ type: resolvedEntity.type, id: resolvedEntity.id, reason });
        continue;
      }
      if (
        options.flags.skipOnError &&
        !requiredDefaultWorkspaceKeys.has(`${resolvedEntity.type}:${resolvedEntity.id}`)
      ) {
        skipped.push({ type: resolvedEntity.type, id: resolvedEntity.id, reason });
        continue;
      }
      throw err;
    }
  }

  const exportedGraph = filterGraphToExportedEntities(selectedProjectGraph, entities, selectedProjectIds);
  const exportedProjects: MasterManifestV6["projects"] = [];
  for (const project of exportedGraph.projects) {
    if (project.avatar?.kind !== "image") {
      exportedProjects.push(project);
      continue;
    }
    const avatar = await readProjectAvatarImage(project.sourceId);
    if (!avatar) {
      exportedProjects.push({ ...project, avatar: { kind: "default" as const } });
      continue;
    }
    const path = `projects/${project.sourceId}/avatar.webp`;
    await writer.append(path, avatar);
    exportedProjects.push({
      ...project,
      avatarAsset: { path, sha256: sha256Buffer(avatar), bytes: avatar.length },
    });
  }

  // Write the master manifest as the final entry. Force-open the part it will
  // live in BEFORE snapshotting `partCount`, so the in-zip manifest is
  // self-consistent even when the last entity triggered a rollover (otherwise
  // the manifest lands in a part the count omits — an off-by-one). We do NOT
  // embed per-part checksums in `parts[]`: they are unknowable before finalize,
  // and the import path validates integrity from the physically-present parts
  // plus per-entity checksums instead. The corrected sidecar below carries real
  // checksums for any external tooling.
  await writer.ensureOpen();
  const partCount = writer.openPartNumber;
  const master: MasterManifestV6 = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportId,
    partNumber: 1,
    partCount,
    platformVersion: options.platformVersion,
    createdAt: new Date().toISOString(),
    createdBy: { user: options.actor },
    selection: options.selection,
    flags: options.flags,
    scope: options.scope,
    projects: exportedProjects,
    memberships: exportedGraph.memberships,
    globalLinks: exportedGraph.globalLinks,
    foldSourceConnections: exportedGraph.foldSourceConnections,
    entities,
    ...(skipped.length > 0 ? { skipped } : {}),
    parts: [],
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

  // Write an authoritative sidecar manifest next to the parts, carrying the
  // real per-part checksums (the in-zip copy leaves parts[] empty because the
  // checksums aren't known until the zips are finalized). External tooling can
  // prefer this file; the import path doesn't need it.
  const finalMaster: MasterManifestV6 = {
    ...master,
    partCount: writtenParts.length,
    parts: writtenParts.map((p) => ({
      partNumber: p.partNumber,
      filename: p.filename,
      sha256: p.sha256,
      bytes: p.bytes,
    })),
  };
  writeFileSync(join(outDir, `export-${exportId}.master-manifest.json`), JSON.stringify(finalMaster, null, 2), "utf-8");
  for (const p of writtenParts) {
    if (p.partNumber === 1) {
      continue;
    }
    const slim: PartManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportId,
      partNumber: p.partNumber,
      partCount: writtenParts.length,
      files: [],
    };
    writeFileSync(join(outDir, `${p.filename}.manifest.json`), JSON.stringify(slim, null, 2), "utf-8");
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
