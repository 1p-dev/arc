// `backup.export.estimate`: what the Backup tab says before the button is
// pressed ("Download size about 4.2 GB in 9 parts"), and the summary the start
// hands to the prepared set.
//
// Counts come from the packers' own candidate lists within the scope. Bytes
// and parts come from packing: the export's own list of entities
// (`resolveExportEntities`) is packed by the export's own packers into a
// writer that cuts parts by the real writer's rules but writes nothing
// (`SizingPartWriter`), and sizes every entry at its uncompressed size with
// the zip, part and encryption overheads on top. It must never be below the
// backup, because it is what chooses between a whole prepared set and the
// rolling window. Two earlier estimates erred small on a live instance: one
// assumed compression, and both walked the census once, while the packers
// carry some trees twice (an agent's workspace through both the agent and its
// Workspace, a Memory Space inside its Workspace) and the walk never saw a
// Workspace outside the config home. Packing is what the backup does, so there
// is nothing left to drift.
//
// Packing for an estimate reads only what a packer needs to know what it would
// write: folders are walked and files sized, not read; the `instance` packer
// sizes a database snapshot from its file and write-ahead log, and the vault
// from its store, rather than taking or decrypting them; the chat packer reads
// each transcript for its attachments but writes no redacted copy. The same
// count of entries, per folder, lets a backup that would hold more entries
// than a restore reads be refused before a part is written, naming the
// folders that hold the most.

import { isAbsolute, relative } from "node:path";
import { getEasyBuildInfo } from "../platform/build-info.js";
import type { FolderFileCounts } from "./entry-limit.js";
import { appendProjectAvatars, buildMasterManifest, packContextFor, resolveExportEntities } from "./export.js";
import type {
  EntityTypeV7,
  ExportEstimateRequest,
  ExportEstimateResponse,
  ManifestSummaryV7,
  PreparedSetMode,
} from "./full-contracts.js";
import { buildManifestSummary } from "./manifest-summary.js";
import { SELECTION_KEY_BY_TYPE, type EntityType, type ManifestEntity, type Selection } from "./manifest.js";
import { physicalRoots, resolveInstanceRoots } from "./pack-instance.js";
import { yieldTick } from "./pack-types.js";
import { getPacker, hasPacker } from "./pack.js";
import { DEFAULT_PART_BYTES, planPreparedSet, type PreparedSetPlan } from "./prepared-set.js";
import {
  captureExportProjectGraph,
  exportSelectionFor,
  filterGraphToExportedEntities,
  scopeEligibleIds,
  validateExportScope,
} from "./scope.js";
import { SizingPartWriter } from "./sizing-writer.js";

/** What packing into the sizing writer measured. */
export interface SelectionMeasure {
  /** Uncompressed bytes the backup would carry: what a restore writes back (`restoredBytes`). */
  bytes: number;
  /** Archive bytes of every part, overheads and encryption included. */
  archiveBytes: number;
  /** Parts the writer would cut. */
  partCount: number;
  /** The largest part's archive bytes. */
  largestPartBytes: number;
  /** Entries the parts would hold, each part's header included: what a restore's bound counts. */
  entries: number;
  /** Files per folder, under their paths in the instance's roots where they have one. */
  files: FolderFileCounts;
}

/** How the prepared set would hold an archive of a given size, whose largest part is given: lane 3's `planPreparedSet`, adapted. */
export type PreparedSetPlanner = (
  archiveBytes: number,
  options?: { largestPartBytes?: number },
) => Promise<{
  mode: PreparedSetMode;
  fits: boolean;
  freeBytes: number;
}>;

function selectedTypes(selection: Selection): Set<EntityType> {
  const types = new Set<EntityType>();
  for (const [type, key] of Object.entries(SELECTION_KEY_BY_TYPE) as Array<[EntityType, keyof Selection]>) {
    const value = selection[key];
    if (value === "all" || (Array.isArray(value) && value.length > 0)) {
      types.add(type);
    }
  }
  return types;
}

/** Entities per selected type within the scope. */
export async function countSelection(
  scope: ExportEstimateRequest["scope"],
  selection: Selection,
): Promise<Partial<Record<EntityTypeV7, number>>> {
  validateExportScope(scope, selection);
  const graph = captureExportProjectGraph(scope);
  const eligible = scopeEligibleIds(scope, selection, graph);
  const projectIds = graph.projects.map((project) => project.sourceId);
  const counts: Partial<Record<EntityTypeV7, number>> = {};
  for (const type of selectedTypes(selection)) {
    const value = selection[SELECTION_KEY_BY_TYPE[type]];
    if (Array.isArray(value)) {
      counts[type] = value.length;
      continue;
    }
    counts[type] = hasPacker(type) ? await getPacker(type).count({ projectIds, eligible: eligible?.[type] }) : 0;
  }
  return counts;
}

/**
 * The path a file is named by when a backup holds too many: relative to the
 * instance root it lives under (`workspaces/app/node_modules`), or as it is
 * when it lives outside them.
 */
function instanceFolderPath(): (absPath: string) => string | null {
  const dirs = physicalRoots(resolveInstanceRoots()).map((root) => root.dir);
  return (absPath) => {
    for (const dir of dirs) {
      const rel = relative(dir, absPath);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        return rel.split("\\").join("/");
      }
    }
    return absPath.split("\\").join("/").replace(/^\/+/, "");
  };
}

/**
 * Packs what a backup of `request` would carry into a writer that only
 * counts, the way the export packs it: the same entities in the same order,
 * the Projects' avatars, then the master manifest. An entity whose packer
 * fails here counts what it appended before failing, as it would in the
 * backup, which skips it or fails there.
 */
export async function measureSelection(
  request: Pick<ExportEstimateRequest, "scope" | "flags"> & { selection: Selection },
  partBytes: number = DEFAULT_PART_BYTES,
): Promise<SelectionMeasure> {
  const options = { selection: request.selection, scope: request.scope, flags: request.flags };
  const plan = await resolveExportEntities(options);
  const writer = new SizingPartWriter({ partBytesThreshold: partBytes, folderPathOf: instanceFolderPath() });
  const ctx = packContextFor(writer, request.flags, plan.selectedProjectIds);
  const entities: ManifestEntity[] = [];
  const skipped: Array<{ type: string; id: string; reason: string }> = [];
  for (const item of plan.resolved) {
    try {
      const entity = await getPacker(item.type).pack(item.id, ctx);
      entities.push({
        ...entity,
        logicalKey: entity.logicalKey ?? entity.id,
        addedBy: item.addedBy,
        ...(item.dependencyReason ? { dependencyReason: item.dependencyReason } : {}),
      });
    } catch (err) {
      skipped.push({ type: item.type, id: item.id, reason: err instanceof Error ? err.message : String(err) });
    }
    await yieldTick();
  }
  const graph = filterGraphToExportedEntities(plan.selectedProjectGraph, entities, plan.selectedProjectIds);
  const projects = await appendProjectAvatars(writer, graph);
  await writer.ensureOpen();
  const master = await buildMasterManifest({
    exportId: "0".repeat(22),
    partCount: writer.openPartNumber,
    platformVersion: getEasyBuildInfo().commit,
    actor: "estimate",
    options,
    projects,
    graph,
    entities,
    skipped,
    restoredBytes: writer.appendedBytes,
    encrypted: true,
  });
  await writer.append("manifest.json", JSON.stringify(master, null, 2));
  const bytes = writer.appendedBytes;
  const parts = await writer.sizeParts();
  return {
    bytes,
    archiveBytes: parts.archiveBytes,
    partCount: parts.partCount,
    largestPartBytes: parts.largestPartBytes,
    entries: writer.entryCount,
    files: writer.folderCounts,
  };
}

/**
 * The estimate and the summary the export starts with, and the entries it
 * would write, every part's header included, counted per folder.
 */
export async function estimateExport(
  request: ExportEstimateRequest,
  deps: { plan: PreparedSetPlanner; partBytes: number },
): Promise<{
  response: ExportEstimateResponse;
  summary: ManifestSummaryV7;
  entries: { total: number; files: FolderFileCounts };
}> {
  const selection = exportSelectionFor(request.scope, request.selection);
  const counts = await countSelection(request.scope, selection);
  const measured = await measureSelection({ scope: request.scope, flags: request.flags, selection }, deps.partBytes);
  const plan = await deps.plan(measured.archiveBytes, { largestPartBytes: measured.largestPartBytes });
  const summary = await buildManifestSummary({
    counts,
    restoredBytes: measured.bytes,
    includesSecrets: request.flags.includeSecrets, // secret-scan-ok: a flag or field name, not a credential
    encrypted: false,
  });
  return {
    response: {
      counts,
      bytes: measured.bytes,
      archiveBytes: measured.archiveBytes,
      partCount: Math.max(1, measured.partCount),
      freeBytes: plan.freeBytes,
      mode: plan.mode,
      fits: plan.fits,
    },
    summary,
    entries: { total: measured.entries, files: measured.files },
  };
}

/**
 * The prepared set's own rule (`planPreparedSet`, `prepared-set.ts`): the whole
 * set when it fits, else a rolling window of two parts, else no. The plan holds
 * the space it will need; `keep` takes a plan that fits, reservation and all,
 * and without it the reservation is released at once, because an estimate
 * holds nothing.
 */
export function preparedSetPlanner(keep?: (plan: Extract<PreparedSetPlan, { ok: true }>) => void): PreparedSetPlanner {
  return async (archiveBytes, options = {}) => {
    // A rolling window holds two parts on disk, and a part holding one file
    // larger than the part size is that file's size.
    const plan = await planPreparedSet({
      archiveBytes,
      partBytes: Math.max(DEFAULT_PART_BYTES, Math.ceil(options.largestPartBytes ?? 0)),
    });
    if (plan.ok) {
      if (keep) {
        keep(plan);
      } else {
        plan.reservation.release();
      }
      return { mode: plan.mode, fits: true, freeBytes: plan.freeBytes ?? 0 };
    }
    // What was tried last: the rolling window when the whole set could not fit.
    return {
      mode: plan.neededBytes < archiveBytes ? "rollingWindow" : "wholeSet",
      fits: false,
      freeBytes: plan.freeBytes ?? 0,
    };
  };
}
