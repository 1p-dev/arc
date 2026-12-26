// Export orchestrator: walks the resolved selection, streams entities into
// multi-part zip archives, writes the master manifest as the final entry, and
// hands every part to the prepared set (`prepared-set.ts`), which offers it for
// download or a move: all at the end in a whole set, each as it is finalised in
// a rolling window.

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { StorageReservation } from "../infra/storage-admission.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readProjectAvatarImage } from "../projects/avatars.js";
import { writeAudit } from "./audit.js";
import { resolveSelection, type ResolvedEntity } from "./deps.js";
import { exportProjectGraphFor } from "./export-project-graph.js";
import {
  EXPORT_SKIPPED_LISTED,
  INSTANCE_ENTITY_TYPE,
  type ExportAddition,
  type ExportFailureCode,
  type ManifestSummaryV7,
  type MasterManifestV7,
  type PreparedSetMode,
} from "./full-contracts.js";
import { notifyBackupJobEnded } from "./job-notice.js";
import { buildManifestSummary } from "./manifest-summary.js";
import {
  BACKUP_SCHEMA_VERSION,
  homeWorkspaceReason,
  type ExportFlags,
  type ExportScope,
  type ManifestEntity,
  type MasterManifestV6,
  type Selection,
} from "./manifest.js";
import { withFlowListing } from "./pack-flows.js";
import type { PackContext } from "./pack-types.js";
import { EmptyEntityError, getPacker } from "./pack.js";
import {
  PREPARED_SET_TTL_MS,
  PartsNotTakenError,
  announcePreparedSetComplete,
  beginPreparedSet,
  discardPreparedSet,
  hasLivePreparedSetRun,
  settlePreparedSetPlan,
  exportsRootDir,
  failPreparedSet,
  finishPreparedSet,
  notePackProgress,
  preparedSetDir,
  registerFinalizedPart,
  waitForWindowSlot,
} from "./prepared-set.js";
import {
  createExport,
  deleteExport,
  getExport,
  markExportFailed,
  markExportReady,
  setExportAdditions,
  setExportNotes,
  type ExportNoteRecord,
  type ExportRecord,
} from "./registry.js";
import {
  type ExportProjectGraph,
  filterGraphToExportedEntities,
  filterGraphToProjects,
  scopeEligibleIds,
  scopeRequiredProjectIds,
  validateExportScope,
  validateSelectionExclusions,
  type SelectionExclusions,
} from "./scope.js";
import { ObservedZipPartWriter, TokenShapeError, warningGroupOf } from "./token-scan.js";
import { sha256Buffer, type PartStreamEncryption, type ZipPartWriter } from "./zip-stream.js";

/** Why a whole store is not in a backup without secrets (`ZipPartWriter.noteOmittedStore`). */
export const SECRET_STORE_LEFT_OUT = "Left out: it holds credentials, so it travels only in a backup with secrets.";

export interface StartExportOptions {
  selection: Selection;
  /** Ids left out of a selection key that stays `"all"`; the stored selection and the manifest keep `"all"`. */
  exclude?: SelectionExclusions;
  scope: ExportScope;
  flags: ExportFlags;
  actor: string;
  /** Platform version string (e.g. git sha). Embedded in manifest. */
  platformVersion: string;
  /** TTL in milliseconds (default 24h). */
  ttlMs?: number;
  /** Whole set (the default) or rolling window, from `planPreparedSet`. */
  preparedSetMode?: PreparedSetMode;
  /** Space `planPreparedSet` held for this export; released when it ends. */
  storageReservation?: StorageReservation;
  /** Encrypts every part and the prepared-set manifest (lane 4's `PartEncryption`). */
  encryption?: PartStreamEncryption;
  /** The estimate's summary, readable through `preparedSetSummary` until the manifest exists. */
  summary?: ManifestSummaryV7;
  /** Bytes per part; tests use a small value. */
  partBytesThreshold?: number;
  /** Called when the export finishes (success or failure). */
  onComplete?: (record: ExportRecord) => void;
  /** Chat session that started an agent-driven export; omitted for page/CLI starts. */
  startedBySessionKey?: string;
}

const log = createSubsystemLogger("backup");

export function backupsDir(): string {
  return exportsRootDir();
}

/** What a claim needs: who asked, for what, and how its prepared set is kept. */
export type ExportClaimOptions = Pick<
  StartExportOptions,
  | "selection"
  | "exclude"
  | "scope"
  | "flags"
  | "actor"
  | "ttlMs"
  | "encryption"
  | "preparedSetMode"
  | "summary"
  | "startedBySessionKey"
>;

/**
 * Registers an export before it runs: its row, building, and its prepared set
 * (phase `packing`, no parts yet), so `backup.export.status` answers for it
 * and a second full backup sees it. A backup still being sized is claimed with
 * a provisional mode that `launchExport` settles. Synchronous: nothing else
 * runs between a check for a building export and this.
 */
export function claimExport(options: ExportClaimOptions): ExportRecord {
  const exportId = randomUUID().replace(/-/g, "").slice(0, 22);
  const record = createExport({
    id: exportId,
    createdBy: options.actor,
    selection: options.selection,
    ...(options.exclude ? { exclude: options.exclude } : {}),
    scope: options.scope,
    flags: options.flags,
    ...(options.startedBySessionKey ? { startedBySessionKey: options.startedBySessionKey } : {}),
  });
  beginPreparedSet({
    exportId,
    mode: options.preparedSetMode ?? "wholeSet",
    encrypted: options.encryption !== undefined,
    ttlMs: options.ttlMs ?? PREPARED_SET_TTL_MS,
    summary: options.summary ?? null,
  });
  return record;
}

/** Withdraws a claim that never ran, leaving nothing behind: no row, no prepared set, no files. */
export function abandonClaim(exportId: string): void {
  discardPreparedSet(exportId);
  deleteExport(exportId);
}

/** Fails a claim that never ran, keeping its row with the reason, for an operator who was already told it started. */
export function failClaim(
  exportId: string,
  options: Pick<StartExportOptions, "actor" | "onComplete">,
  error: string,
): void {
  const record = getExport(exportId);
  if (record) {
    failExport(exportId, options, record, new Error(error));
  }
}

/**
 * Runs a claimed export: its plan settled, the start audited, the build in the
 * background. Refuses a claim that is gone or no longer waiting (deleted while
 * it was sized), so nothing runs for an export nobody can see.
 */
export function launchExport(record: ExportRecord, options: StartExportOptions): void {
  const exportId = record.id;
  if (getExport(exportId)?.status !== "building" || !hasLivePreparedSetRun(exportId)) {
    throw new Error("backup: this backup was deleted before it started");
  }
  settlePreparedSetPlan(exportId, {
    mode: options.preparedSetMode ?? "wholeSet",
    summary: options.summary ?? null,
  });
  writeAudit(options.actor, "export.start", exportId, {
    selection: options.selection,
    ...(options.exclude ? { exclude: options.exclude } : {}),
    scope: options.scope,
    flags: options.flags,
  });
  // One listing of the flows serves the whole run (`withFlowListing`).
  void withFlowListing(async () => await runExport(exportId, options, record))
    .catch((err) => failExport(exportId, options, record, err))
    .finally(() => options.storageReservation?.release());
}

/**
 * Kick off an export. Returns the exportId synchronously; the build runs
 * in the background and the caller is notified via onPartFinalized /
 * onComplete.
 */
export function startExport(options: StartExportOptions): string {
  const record = claimExport(options);
  launchExport(record, options);
  return record.id;
}

/** The kind of failure, for the row's short reason; the message stays whole in `error`. */
function failureCodeOf(err: unknown): ExportFailureCode {
  if (err instanceof TokenShapeError) {
    return "credentialShaped";
  }
  if (err instanceof PartsNotTakenError) {
    return "notDownloadedInTime";
  }
  return "failed";
}

/**
 * The export's failure path. It runs detached from any request, so nothing may escape
 * it: a throw here (the store closed under the export, a caller's `onComplete` that
 * throws) would be an unhandled rejection in the gateway. Each step is attempted, and
 * what cannot be recorded is logged.
 */
function failExport(
  exportId: string,
  options: Pick<StartExportOptions, "actor" | "onComplete">,
  record: ExportRecord,
  err: unknown,
): void {
  const msg = err instanceof Error ? err.message : String(err);
  log.warn(`export ${exportId} failed: ${msg}`);
  try {
    markExportFailed(exportId, msg, failureCodeOf(err));
    writeAudit(options.actor, "export.failed", exportId, { error: msg });
  } catch (recordErr) {
    log.warn(
      `export ${exportId}: could not record the failure: ${recordErr instanceof Error ? recordErr.message : String(recordErr)}`,
    );
  }
  try {
    failPreparedSet(exportId, msg);
  } catch (discardErr) {
    log.warn(
      `export ${exportId}: could not discard its parts: ${discardErr instanceof Error ? discardErr.message : String(discardErr)}`,
    );
  }
  void notifyBackupJobEnded({ kind: "export", id: exportId, outcome: "failed", error: msg });
  try {
    options.onComplete?.({ ...record, status: "failed", error: msg });
  } catch (completeErr) {
    log.warn(
      `export ${exportId}: onComplete threw: ${completeErr instanceof Error ? completeErr.message : String(completeErr)}`,
    );
  }
}

/** What an export packs, in order, and the Projects it touches: shared by the export and its estimate. */
export interface ExportEntityPlan {
  /** Every entity to pack, dependencies and the touched Projects' default Workspaces included. */
  resolved: ResolvedEntity[];
  /** The touched Projects' ids, the context every packer gets. */
  selectedProjectIds: string[];
  /** The project graph narrowed to the touched Projects. */
  selectedProjectGraph: ExportProjectGraph;
  /** `type:id` of the default Workspaces the touched Projects require, never skipped. */
  requiredDefaultWorkspaceKeys: Set<string>;
  /**
   * Of those, the ones nothing chosen reached: a home Workspace that travels
   * only because a restored project needs its home. It is packed as the
   * workspace record alone, never its files (operator ruling, 2026-10-02).
   */
  homeOnlyWorkspaceKeys: Set<string>;
}

/**
 * Resolves what an export packs. The estimate (`estimate.ts`) packs the same
 * list into a writer that only counts, so the two cannot disagree on what a
 * backup holds.
 */
export async function resolveExportEntities(options: {
  selection: Selection;
  exclude?: SelectionExclusions;
  scope: ExportScope;
  flags: ExportFlags;
  /** Stops resolving between two items (an estimate nobody waits for any more). */
  signal?: AbortSignal;
}): Promise<ExportEntityPlan> {
  validateExportScope(options.scope, options.selection);
  validateSelectionExclusions(options.selection, options.exclude);
  const projectGraph = await exportProjectGraphFor(options.scope, options.selection);
  const eligibleIds = scopeEligibleIds(options.scope, options.selection, projectGraph);

  // Resolve the operator's requested entities before adding container-owned
  // defaults. In an all-Projects scope, every Project is eligible, but a narrow
  // selection must not pull every unrelated Project Workspace (and its files)
  // into the archive merely because defaults are mandatory for touched Projects.
  const projectIds = projectGraph.projects.map((project) => project.sourceId);
  const selected = await resolveSelection(options.selection, options.flags.includeDependencies, {
    eligibleIds,
    projectIds,
    ...(options.exclude ? { exclude: options.exclude } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const touchedProjectGraph = filterGraphToExportedEntities(
    projectGraph,
    selected,
    scopeRequiredProjectIds(options.scope, projectGraph),
  );
  const selectedProjectIds = touchedProjectGraph.projects.map((project) => project.sourceId);
  const selectedProjectGraph = filterGraphToProjects(projectGraph, selectedProjectIds);
  const requiredDefaultWorkspaces = selectedProjectGraph.projects.flatMap((project) =>
    project.defaultWorkspaceSourceId
      ? [
          {
            type: "workspace" as const,
            id: project.defaultWorkspaceSourceId,
            reason: homeWorkspaceReason(project),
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
    ...(options.exclude ? { exclude: options.exclude } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  // A home the selection or its dependencies reached travels as they do; one
  // only the project's need for a home brought in is its record alone.
  const reached = new Set(selected.map((entity) => `${entity.type}:${entity.id}`));
  const homeOnlyWorkspaceKeys = new Set([...requiredDefaultWorkspaceKeys].filter((key) => !reached.has(key)));
  return { resolved, selectedProjectIds, selectedProjectGraph, requiredDefaultWorkspaceKeys, homeOnlyWorkspaceKeys };
}

/**
 * The context one entity is packed with: the export's own, except that a home
 * Workspace nothing chosen reached is packed without its files, and an agent
 * nobody ticked that a chosen item needs (a chat, a job, a scheduled task, a
 * flow) carries its own skills whatever the flags say: the operator was never
 * offered the choice for it, and the item needs a working agent.
 */
export function entityPackContext(
  ctx: PackContext,
  plan: Pick<ExportEntityPlan, "homeOnlyWorkspaceKeys">,
  entity: { type: string; id: string; addedBy?: ResolvedEntity["addedBy"] },
): PackContext {
  let out = ctx;
  if (out.includeWorkspaceFiles && plan.homeOnlyWorkspaceKeys.has(`${entity.type}:${entity.id}`)) {
    out = { ...out, includeWorkspaceFiles: false };
  }
  if (entity.type === "agent" && entity.addedBy === "dependency" && !out.includeAgentSkills) {
    out = { ...out, includeAgentSkills: true };
  }
  return out;
}

/**
 * What a packed export carries that was not chosen, and why: a touched
 * project's home Workspace nothing chosen reached (`homeOnlyWorkspaceKeys`,
 * its record only), or something a chosen item uses. Names only; the row shows
 * them, the note beside the set counts them.
 */
export function exportAdditions(
  entities: readonly ManifestEntity[],
  graph: ExportProjectGraph,
  homeOnlyWorkspaceKeys: ReadonlySet<string>,
): ExportAddition[] {
  return entities
    .filter((entity) => entity.addedBy === "dependency")
    .map((entity): ExportAddition => {
      if (!homeOnlyWorkspaceKeys.has(`${entity.type}:${entity.id}`)) {
        return { type: entity.type, name: entity.name, why: "dependency" };
      }
      const project = graph.projects.find((candidate) => candidate.defaultWorkspaceSourceId === entity.id);
      return {
        type: entity.type,
        name: entity.name,
        why: "projectHome",
        ...(project ? { projectName: project.name } : {}),
      };
    });
}

/** The flags every packer of one export reads, with the writer it appends to. */
export function packContextFor(writer: ZipPartWriter, flags: ExportFlags, projectIds: readonly string[]): PackContext {
  return {
    writer,
    includeWorkspaceFiles: flags.includeWorkspaceFiles,
    includeSecrets: flags.includeSecrets, // secret-scan-ok: a flag name, not a credential
    includeAgentSkills: flags.includeAgentSkills ?? false,
    projectIds,
  };
}

/** Appends each exported Project's avatar image and answers the manifest's projects, avatars pointing into the archive. */
export async function appendProjectAvatars(
  writer: ZipPartWriter,
  graph: ExportProjectGraph,
): Promise<MasterManifestV6["projects"]> {
  const exportedProjects: MasterManifestV6["projects"] = [];
  for (const project of graph.projects) {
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
  return exportedProjects;
}

/** The master manifest, the archive's last entry. `parts` stays empty: per-part checksums are unknowable before the parts are finalised. */
export async function buildMasterManifest(params: {
  exportId: string;
  partCount: number;
  platformVersion: string;
  actor: string;
  options: Pick<StartExportOptions, "selection" | "exclude" | "flags" | "scope">;
  projects: MasterManifestV6["projects"];
  graph: ExportProjectGraph;
  entities: ManifestEntity[];
  skipped: Array<{ type: string; id: string; reason: string }>;
  restoredBytes: number;
  encrypted: boolean;
}): Promise<MasterManifestV7> {
  const { options } = params;
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportId: params.exportId,
    partNumber: 1,
    partCount: params.partCount,
    platformVersion: params.platformVersion,
    createdAt: new Date().toISOString(),
    createdBy: { user: params.actor },
    selection: options.selection,
    ...(options.exclude && Object.keys(options.exclude).length > 0 ? { exclude: options.exclude } : {}),
    flags: options.flags,
    scope: options.scope,
    projects: params.projects,
    memberships: params.graph.memberships,
    globalLinks: params.graph.globalLinks,
    foldSourceConnections: params.graph.foldSourceConnections,
    ...(params.graph.knowledgeSettings?.length ? { knowledgeSettings: params.graph.knowledgeSettings } : {}),
    ...(params.graph.connectedMemories?.length ? { connectedMemories: params.graph.connectedMemories } : {}),
    entities: params.entities,
    ...(params.skipped.length > 0 ? { skipped: params.skipped } : {}),
    parts: [],
    summary: await buildManifestSummary({
      entities: params.entities,
      restoredBytes: params.restoredBytes,
      includesSecrets: options.flags.includeSecrets, // secret-scan-ok: a flag or field name, not a credential
      encrypted: params.encrypted,
    }),
  };
}

async function runExport(exportId: string, options: StartExportOptions, record: ExportRecord): Promise<void> {
  backupsDir();
  const outDir = preparedSetDir(exportId);
  mkdirSync(outDir, { recursive: true });

  const plan = await resolveExportEntities(options);
  const { resolved, selectedProjectIds, selectedProjectGraph, requiredDefaultWorkspaceKeys } = plan;

  // Without secrets, every text entry is scanned for a credential's shape and
  // the first one found fails the export, naming it (`token-scan.ts`).
  const writer = new ObservedZipPartWriter({
    outDir,
    exportId,
    createdAt: new Date(record.createdAt).toISOString(),
    ...(options.partBytesThreshold ? { partBytesThreshold: options.partBytesThreshold } : {}),
    ...(options.encryption ? { encryption: options.encryption } : {}),
    beforeOpenPart: () => waitForWindowSlot(exportId),
    onPartFinalized: (part) => registerFinalizedPart(exportId, part),
    scanForTokenShapes: !options.flags.includeSecrets,
  });
  const entities: ManifestEntity[] = [];
  const skipped: Array<{ type: string; id: string; reason: string }> = [];

  let packed = 0;
  notePackProgress(exportId, 0, resolved.length);
  for (const resolvedEntity of resolved) {
    notePackProgress(exportId, packed++, resolved.length);
    const packer = getPacker(resolvedEntity.type);
    try {
      const entity = await packer.pack(
        resolvedEntity.id,
        entityPackContext(packContextFor(writer, options.flags, selectedProjectIds), plan, resolvedEntity),
      );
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
      // The `instance` entity is never skipped: a full backup without it is not
      // a full backup, and its token scan must fail the export, not vanish.
      if (
        options.flags.skipOnError &&
        resolvedEntity.type !== INSTANCE_ENTITY_TYPE &&
        !requiredDefaultWorkspaceKeys.has(`${resolvedEntity.type}:${resolvedEntity.id}`)
      ) {
        skipped.push({ type: resolvedEntity.type, id: resolvedEntity.id, reason });
        continue;
      }
      throw err;
    }
  }

  notePackProgress(exportId, resolved.length, resolved.length);
  // What it carries beyond the selection, for its row; the note beside the set
  // counts the same from the manifest (`preparedSetInfo`).
  const additions = exportAdditions(entities, selectedProjectGraph, plan.homeOnlyWorkspaceKeys);
  setExportAdditions(exportId, additions);

  const exportedGraph = filterGraphToExportedEntities(selectedProjectGraph, entities, selectedProjectIds);
  const exportedProjects = await appendProjectAvatars(writer, exportedGraph);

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
  const master = await buildMasterManifest({
    exportId,
    partCount,
    platformVersion: options.platformVersion,
    actor: options.actor,
    options,
    projects: exportedProjects,
    graph: exportedGraph,
    entities,
    skipped,
    restoredBytes: writer.appendedBytes,
    encrypted: writer.encrypted,
  });
  await writer.append("manifest.json", JSON.stringify(master, null, 2));

  const writtenParts = await writer.close();
  const totalBytes = writtenParts.reduce((n, p) => n + p.bytes, 0);
  const ttlExpiresAt = Date.now() + (options.ttlMs ?? PREPARED_SET_TTL_MS);

  // The prepared-set manifest: the master manifest with the real per-part
  // checksums (the in-zip copy leaves parts[] empty because they are not known
  // until the zips are finalised), offered as the set's last download. The
  // import checks each part against it when it is dropped too.
  const finalMaster: MasterManifestV7 = {
    ...master,
    partCount: writtenParts.length,
    parts: writtenParts.map((p) => ({
      partNumber: p.partNumber,
      filename: p.filename,
      sha256: p.sha256,
      bytes: p.bytes,
    })),
  };
  const finished = await finishPreparedSet({
    exportId,
    added: additions,
    manifest: finalMaster as unknown as Record<string, unknown> & { parts: unknown[] },
    ...(options.encryption ? { encryption: options.encryption } : {}),
    expiresAt: ttlExpiresAt,
    notifyComplete: false,
  });

  // Everything it recorded, a row each, with the export (`backup_export_notes`):
  // the items it left out, the files it left out for a credential store's
  // name (paths an administrator alone reads) and the tables it could not
  // clean, then every warning, grouped by store. `backup.export.notes` pages it.
  // Whole stores left out for holding credentials come first: the operator
  // reads which stores this backup does not hold before anything else.
  const leftOut = [
    ...writer.omittedStores.map((key) => ({ type: "secretStore", id: key, reason: SECRET_STORE_LEFT_OUT })),
    ...skipped,
  ];
  setExportNotes(exportId, [
    ...leftOut.map((item): ExportNoteRecord => ({ kind: "skipped", ...item, group: item.type, secretName: false })),
    ...writer.leftOut.map(
      (file): ExportNoteRecord => ({
        kind: "skipped",
        type: "file",
        id: file.archivePath,
        reason: file.reason,
        group: warningGroupOf(file.archivePath),
        secretName: file.forName,
      }),
    ),
    ...writer.allWarnings,
  ]);
  markExportReady(exportId, writtenParts.length, totalBytes, ttlExpiresAt);
  // The audit entry is small whatever the export held: the first hundred
  // items left out and the first hundred warnings, with the counts; no path of
  // a file left out for its name. The audit log is itself backed up.
  writeAudit(options.actor, "export.ready", exportId, {
    partCount: writtenParts.length,
    totalBytes,
    entityCount: entities.length,
    skippedCount: leftOut.length + writer.leftOutCount,
    ...(leftOut.length > 0 ? { skipped: leftOut.slice(0, EXPORT_SKIPPED_LISTED) } : {}),
    ...(writer.leftOutForNameCount > 0 ? { leftOutForNameCount: writer.leftOutForNameCount } : {}),
    // Credential-shaped strings in the customer's own content, carried anyway,
    // and masked instance databases (token-scan.ts): the first hundred, which
    // `backup.export.status` reads back from here.
    ...(writer.warningCount > 0 ? { warnings: writer.warnings, warningCount: writer.warningCount } : {}),
  });
  announcePreparedSetComplete(exportId, finished.partCount, finished.mode);
  void notifyBackupJobEnded({ kind: "export", id: exportId, outcome: "completed" });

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
