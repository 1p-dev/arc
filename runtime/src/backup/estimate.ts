// `backup.export.estimate`: what the Backup tab says before the button is
// pressed ("About 4.2 GB in 9 parts"), and the summary the start hands to the
// prepared set.
//
// Counts come from the packers' own candidate lists within the scope. Bytes
// come from the census: the three roots are walked the way the `instance`
// packer walks them, and every store a selected owner would carry is sized
// (workspace files only with "Include workspace files", secret stores only with
// "Include secrets", the vault and the row-dump databases at their file size).
// It is an estimate: a workspace whose files live outside the config home is
// not seen, and compression is assumed rather than measured. The same walk
// counts the files it sizes, per folder, so a backup that would hold more
// entries than a restore reads is refused before a part is written, naming the
// folders that hold the most.

import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { censusHasEntriesBelow, resolveCensusPathOwner, ROW_DUMP_DATABASE_PATHS } from "./census.js";
import { FolderFileCounts } from "./entry-limit.js";
import {
  INSTANCE_ENTITY_TYPE,
  type EntityTypeV7,
  type ExportEstimateRequest,
  type ExportEstimateResponse,
  type ManifestSummaryV7,
  type PreparedSetMode,
} from "./full-contracts.js";
import { buildManifestSummary } from "./manifest-summary.js";
import { SELECTION_KEY_BY_TYPE, type EntityType, type ExportFlags, type Selection } from "./manifest.js";
import { walkFilesAsync } from "./pack-files.js";
import { physicalRoots, resolveInstanceRoots } from "./pack-instance.js";
import { yieldTick } from "./pack-types.js";
import { getPacker, hasPacker } from "./pack.js";
import { planPreparedSet, type PreparedSetPlan } from "./prepared-set.js";
import { captureExportProjectGraph, exportSelectionFor, scopeEligibleIds, validateExportScope } from "./scope.js";

/** Archive bytes per restored byte assumed by the estimate: deflate on a typical mix of text, JSON and databases. */
export const ESTIMATED_COMPRESSION_RATIO = 0.6;

/** How the prepared set would hold an archive of a given size: lane 3's `planPreparedSet`, adapted. */
export type PreparedSetPlanner = (archiveBytes: number) => Promise<{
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

/** Bytes of a file, or of every file under a folder, each counted in `files` under `relPath`. */
async function sizeOf(path: string, relPath: string, files?: FolderFileCounts): Promise<number> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    return 0;
  }
  if (info.isFile()) {
    files?.add(relPath);
    return info.size;
  }
  if (!info.isDirectory()) {
    return 0;
  }
  let total = 0;
  for await (const file of walkFilesAsync(path)) {
    try {
      total += (await stat(file.absPath)).size;
      files?.add(`${relPath}/${file.relPath}`);
    } catch {
      // Gone while walking.
    }
  }
  return total;
}

/**
 * Uncompressed bytes the selected owners would carry, sized from the census
 * walk of the three roots, and the files that walk found, per folder.
 */
export async function measureSelection(
  selection: Selection,
  flags: ExportFlags,
): Promise<{ bytes: number; files: FolderFileCounts }> {
  const files = new FolderFileCounts();
  const types = selectedTypes(selection);
  const carries = (owner: ReturnType<typeof resolveCensusPathOwner>): boolean => {
    if (!owner) {
      // An unclassified store travels with the `instance` entity.
      return types.has(INSTANCE_ENTITY_TYPE);
    }
    if (owner.secret && !flags.includeSecrets) {
      return false;
    }
    switch (owner.owner) {
      case "instance":
        return types.has(INSTANCE_ENTITY_TYPE);
      case "packer":
        if (owner.packer === "workspace") {
          return types.has("workspace") && flags.includeWorkspaceFiles;
        }
        return types.has(owner.packer);
      default:
        return false;
    }
  };

  const roots = resolveInstanceRoots();
  let total = 0;
  const walk = async (dir: string, sharing: ReturnType<typeof physicalRoots>[number]["roots"], relDir: string) => {
    let names: string[];
    try {
      names = await readdir(relDir ? join(dir, relDir) : dir);
    } catch {
      return;
    }
    for (const name of names) {
      const relPath = relDir ? `${relDir}/${name}` : name;
      const absPath = join(dir, relPath);
      const candidates = sharing.map((root) => ({ root, path: relPath }));
      let isDirectory = false;
      try {
        const info = await lstat(absPath);
        if (info.isSymbolicLink()) {
          continue;
        }
        isDirectory = info.isDirectory();
      } catch {
        continue;
      }
      if (isDirectory && censusHasEntriesBelow(candidates)) {
        await walk(dir, sharing, relPath);
        continue;
      }
      if (carries(resolveCensusPathOwner(candidates))) {
        total += await sizeOf(absPath, relPath, files);
        await yieldTick();
      }
    }
  };
  for (const physical of physicalRoots(roots)) {
    await walk(physical.dir, physical.roots, "");
  }
  if (types.has(INSTANCE_ENTITY_TYPE)) {
    // Row dumps are read from these databases; their file size bounds the dumps.
    for (const path of Object.values(ROW_DUMP_DATABASE_PATHS)) {
      total += await sizeOf(join(roots.state, path), path);
    }
  }
  return { bytes: total, files };
}

/**
 * The estimate and the summary the export starts with, and the entries it
 * would write: every file the walk found (counted per folder) and one for each
 * entity.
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
  const { bytes, files } = await measureSelection(selection, request.flags);
  const archiveBytes = Math.ceil(bytes * ESTIMATED_COMPRESSION_RATIO);
  const partCount = Math.max(1, Math.ceil(archiveBytes / deps.partBytes));
  const plan = await deps.plan(archiveBytes);
  const summary = await buildManifestSummary({
    counts,
    restoredBytes: bytes,
    includesSecrets: request.flags.includeSecrets, // secret-scan-ok: a flag or field name, not a credential
    encrypted: false,
  });
  return {
    response: {
      counts,
      bytes,
      archiveBytes,
      partCount,
      freeBytes: plan.freeBytes,
      mode: plan.mode,
      fits: plan.fits,
    },
    summary,
    entries: { total: files.total + Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0), files },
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
  return async (archiveBytes) => {
    const plan = await planPreparedSet({ archiveBytes });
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
