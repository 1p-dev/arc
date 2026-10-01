// `backup.export.estimate`: what the Backup tab says before the button is
// pressed ("About 4.2 GB in 9 parts"), and the summary the start hands to the
// prepared set.
//
// Counts come from the packers' own candidate lists within the scope. Bytes
// come from the census: the three roots are walked the way the `instance`
// packer walks them, and every store a selected owner would carry is sized
// (workspace files only with "Include workspace files", secret stores only with
// "Include secrets", the vault and the row-dump databases at their file size).
// It is an estimate, and it errs large: a fixed compression ratio over
// everything (0.6) said 8.94 GB in 17 parts for a backup that came to 15.09 GB
// in 35, and the estimate is what chooses between a whole prepared set and the
// rolling window. So each file counts at its own size unless its kind is text
// deflate is known to shrink (`isCompressible`), databases included; already
// compressed media, archives, model weights and anything without a known kind
// count whole, with each entry's zip overhead on top. Parts are counted the
// way the writer cuts them (`ZipPartWriter`: on bytes appended, before
// compression, a large file opening a part of its own), not as archive bytes
// over the part size. A workspace whose files live outside the config home is
// still not seen. The same walk counts the files it sizes, per folder, so a
// backup that would hold more entries than a restore reads is refused before
// a part is written, naming the folders that hold the most.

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
import { DEFAULT_PART_BYTES, planPreparedSet, type PreparedSetPlan } from "./prepared-set.js";
import { captureExportProjectGraph, exportSelectionFor, scopeEligibleIds, validateExportScope } from "./scope.js";

/**
 * Archive bytes per restored byte for a file deflate is known to shrink: text,
 * JSON, transcripts, source, SQLite databases. Such content usually deflates
 * to between a tenth and a third; half errs large.
 */
export const COMPRESSIBLE_RATIO = 0.5;

/**
 * Archive bytes per restored byte for anything else. Deflate cannot shrink it
 * and frames it in stored blocks, five bytes for each block of at most 16 KiB
 * (0.03%); a tenth of a percent errs large.
 */
export const INCOMPRESSIBLE_RATIO = 1.001;

/**
 * Zip bytes per entry besides its data and its name, which a zip holds twice:
 * the local header (30), the data descriptor with Zip64 sizes (24), the
 * central directory record (46) and their Zip64 extra fields (32).
 */
export const ZIP_ENTRY_OVERHEAD_BYTES = 132;

/** Bytes every part adds besides its entries: its stored `part.json` header entry and the end-of-archive records. */
export const PART_OVERHEAD_BYTES = 1024;

/** `age` adds a 16-byte tag to every 64 KiB chunk of an encrypted part. */
const AGE_CHUNK_OVERHEAD = 16 / (64 * 1024);

/** File kinds deflate shrinks. Anything else, a file without an extension included, counts at its full size. */
const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  "md",
  "markdown",
  "txt",
  "text",
  "log",
  "json",
  "jsonl",
  "ndjson",
  "json5",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "csv",
  "tsv",
  "xml",
  "html",
  "htm",
  "css",
  "svg",
  "js",
  "mjs",
  "cjs",
  "ts",
  "mts",
  "cts",
  "tsx",
  "jsx",
  "py",
  "sh",
  "sql",
  "db",
  "sqlite",
  "sqlite3",
]);

/** True when a file's kind is one deflate shrinks, judged by its extension alone. */
export function isCompressible(relPath: string): boolean {
  const name = relPath.slice(relPath.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 && COMPRESSIBLE_EXTENSIONS.has(name.slice(dot + 1));
}

/** Archive bytes one file of `bytes` at `relPath` is estimated to take, its entry's overhead included. */
export function estimatedEntryBytes(relPath: string, bytes: number): number {
  const data = Math.ceil(bytes * (isCompressible(relPath) ? COMPRESSIBLE_RATIO : INCOMPRESSIBLE_RATIO));
  return data + ZIP_ENTRY_OVERHEAD_BYTES + 2 * Buffer.byteLength(relPath);
}

/**
 * The parts a writer cuts, simulated over the entries it would append: a file
 * that would carry a part holding other entries past the part size opens a new
 * part, and a part closes once its appended (uncompressed) bytes reach the part
 * size, so a file larger than a part fills one of its own. Counts parts and
 * the largest part's estimated archive bytes, each part's own overhead
 * (`PART_OVERHEAD_BYTES`) included.
 */
export class PartSimulation {
  partCount = 0;
  largestPartBytes = 0;
  private open = false;
  private appended = 0;
  private archived = 0;

  constructor(private readonly partBytes: number) {}

  add(bytes: number, archiveBytes: number): void {
    if (this.open && this.appended > 0 && this.appended + bytes > this.partBytes) {
      this.close();
    }
    if (!this.open) {
      this.open = true;
      this.partCount += 1;
      this.archived = PART_OVERHEAD_BYTES;
    }
    this.appended += bytes;
    this.archived += archiveBytes;
    if (this.appended >= this.partBytes) {
      this.close();
    }
  }

  /** The master manifest is the last entry, in a part of its own when the last one closed. */
  finish(manifestBytes: number): void {
    this.add(manifestBytes, manifestBytes);
    this.close();
  }

  private close(): void {
    if (this.open) {
      this.largestPartBytes = Math.max(this.largestPartBytes, this.archived);
    }
    this.open = false;
    this.appended = 0;
    this.archived = 0;
  }
}

/** What the walk measured: bytes restored, estimated archive bytes, files per folder and the parts. */
export interface SelectionMeasure {
  /** Uncompressed bytes the selected owners would carry. */
  bytes: number;
  /** Estimated archive bytes of the entries, by file kind with each entry's zip overhead; parts and `age` come on top. */
  archiveBytes: number;
  files: FolderFileCounts;
  parts: PartSimulation;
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
 * Sizes a file, or every file under a folder, into `measure`: each counted in
 * `files` under its path when `files` is given, and each an entry of the parts.
 */
async function sizeInto(
  measure: SelectionMeasure,
  path: string,
  relPath: string,
  files?: FolderFileCounts,
): Promise<void> {
  const one = (fileRelPath: string, bytes: number): void => {
    const archiveBytes = estimatedEntryBytes(fileRelPath, bytes);
    measure.bytes += bytes;
    measure.archiveBytes += archiveBytes;
    measure.parts.add(bytes, archiveBytes);
    files?.add(fileRelPath);
  };
  let info;
  try {
    info = await lstat(path);
  } catch {
    return;
  }
  if (info.isFile()) {
    one(relPath, info.size);
    return;
  }
  if (!info.isDirectory()) {
    return;
  }
  for await (const file of walkFilesAsync(path)) {
    try {
      one(`${relPath}/${file.relPath}`, (await stat(file.absPath)).size);
    } catch {
      // Gone while walking.
    }
  }
}

/**
 * What the selected owners would carry, sized from the census walk of the
 * three roots: bytes restored, estimated archive bytes and the parts they
 * fill, and the files that walk found, per folder.
 */
export async function measureSelection(
  selection: Selection,
  flags: ExportFlags,
  partBytes: number = DEFAULT_PART_BYTES,
): Promise<SelectionMeasure> {
  const files = new FolderFileCounts();
  const measure: SelectionMeasure = { bytes: 0, archiveBytes: 0, files, parts: new PartSimulation(partBytes) };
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
        await sizeInto(measure, absPath, relPath, files);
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
      await sizeInto(measure, join(roots.state, path), path);
    }
  }
  return measure;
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
  const measured = await measureSelection(selection, request.flags, deps.partBytes);
  const { bytes, files, parts } = measured;
  // The entity bundles and the manifest are small; the manifest closes the set.
  parts.finish(ZIP_ENTRY_OVERHEAD_BYTES);
  const partCount = Math.max(1, parts.partCount);
  // Every part's own overhead, then `age`'s tags in case the parts are encrypted.
  const archiveBytes = Math.ceil((measured.archiveBytes + partCount * PART_OVERHEAD_BYTES) * (1 + AGE_CHUNK_OVERHEAD));
  const plan = await deps.plan(archiveBytes, {
    largestPartBytes: Math.ceil(parts.largestPartBytes * (1 + AGE_CHUNK_OVERHEAD)),
  });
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
