// The prepared backup: one export's parts, made ready for the three ways out
// (download, move by code, and the parts a restore reads), as the plan's
// "Transport" section describes (private-repo/1p/plans/backup-restore/sections/03-full-export-import.md).
//
// Two modes, chosen by free space before the export starts:
//
//   wholeSet       every part is written first, then all are offered at once and
//                  live for the export's TTL (24 hours), as exports always have.
//   rollingWindow  each part is offered as soon as it is finalised, the writer
//                  waits while ROLLING_WINDOW_PARTS parts sit on disk, and a part
//                  is deleted once a move receipt confirms it, or once it has
//                  been downloaded in full, the next item has been asked for
//                  and a few minutes have passed (`confirmPartDelivered`).
//
// Every link is a serve the runtime owns (no `ownerAgentId`), so no agent's
// `serve_file` lists or removes it. Links are served and returned only to an
// `operator.admin` caller (`preparedSetStatus({ links: true })`); every other
// reader sees the parts' states and no link.
//
// What a caller reads comes from the database (`backup_prepared_sets`, the part
// rows' `state`), never from this process's memory, so a restart, a second
// module graph and the move's signed listing all see the same thing. The only
// in-memory state is the running export's window, which a restart ends: the
// reaper then fails the export (`ttl-cleaner.ts`).
//
// Light on purpose: the move adapter imports this at boot, so nothing here pulls
// in the zip writer or reader (`gateway/gateway-eager-graph.test.ts`).

import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open as openFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  extendServedFile,
  getServedFile,
  removeServedFile,
  serveCompositeFile,
  serveFilePath,
} from "../agents/tools/serve-file.js";
import { resolveOperatorTimeZone } from "../infra/operator-time-zone.js";
import { sampleDiskMounts, type StatfsFn } from "../infra/resource-disk.js";
import { reserveStorage, type StorageReservation } from "../infra/storage-admission.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getOrchestrationDb as getDb,
  orchestrationDataDir as dataDir,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { listAudit } from "./audit.js";
import { backupInfoText } from "./backup-info.js";
import { tarSegments } from "./bundle.js";
import {
  BACKUP_SCHEMA_VERSION_V7,
  BUNDLE_INFO_ENTRY,
  EXPORT_SKIPPED_LISTED,
  EXPORT_WARNINGS_LISTED,
  ROLLING_WINDOW_PARTS,
  formatPreparedSetBundleFileName,
  formatPreparedSetInfoFileName,
  formatPreparedSetManifestFileName,
  type ExportAddition,
  type ExportNote,
  type ExportNotesRequest,
  type ExportNotesResponse,
  type ExportPhase,
  type ExportStatusResponse,
  type ExportWarning,
  type ManifestSummaryV7,
  type PreparedPartState,
  type PreparedPartStatus,
  type PreparedSetManifest,
  type PreparedSetMode,
} from "./full-contracts.js";
import type { EntityType } from "./manifest.js";
import { InvalidCursorError, clampLimit, encodeCursor, readCursor } from "./paging.js";
import { flaggedFilesNote, readerLegacyNotes, readerStatusNotes, readerText, secretFilesNote } from "./reader-view.js";
import {
  addExportPart,
  countExportNotes,
  getExport,
  getExportPart,
  hasExportNotes,
  pageExportNotes,
  readerNoteCountsByGroup,
  listExportParts,
  updateExportPart,
  type ExportPartRecord,
  type ExportRecord,
} from "./registry.js";
import type { PartStreamEncryption, WrittenPart } from "./zip-stream.js";

const log = createSubsystemLogger("backup");

/**
 * Bytes per part. Parts bound what a download, an upload or a move holds at
 * once, two of them are the whole of a rolling window, and the instance
 * transfer component refuses files over 1 GB. A single file larger than a part
 * gets a part of its own (`ZipPartWriter.appendFile`).
 */
export const DEFAULT_PART_BYTES = 512 * 1024 * 1024;

/** How long a prepared backup lives: its links, and the rolling window's wait for a download. */
export const PREPARED_SET_TTL_MS = 24 * 60 * 60 * 1000;

/** A rolling window keeps a part a move receipt confirmed this long before deleting it. */
const DEFAULT_DELIVERY_GRACE_MS = 30_000;

/**
 * A rolling window keeps a part downloaded in full at least this long, and
 * until the next item (the next part, or the manifest after the last part) is
 * asked for: "served in full" means sent, not saved, and a download that broke
 * near its end is retried within minutes.
 */
const DEFAULT_DOWNLOAD_GRACE_MS = 3 * 60_000;

/** Progress is written to the database at most this often. */
const PROGRESS_WRITE_INTERVAL_MS = 1_000;

// ---------------------------------------------------------------------------
// Where parts live
// ---------------------------------------------------------------------------

/** Root of every export's parts. */
export function exportsRootDir(): string {
  const dir = join(dataDir(), "backups", "exports");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** One export's directory. */
export function preparedSetDir(exportId: string): string {
  return join(dataDir(), "backups", "exports", exportId);
}

/** SHA-256 of a file, streamed. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------
// Choosing the mode
// ---------------------------------------------------------------------------

/** How a backup of this size would be prepared here, or why it cannot be. */
export type PreparedSetPlan =
  | {
      ok: true;
      mode: PreparedSetMode;
      /** Space held for the preparation's peak; `startExport` releases it when the export ends. */
      reservation: StorageReservation;
      /** Free bytes where parts are prepared, when measured. */
      freeBytes: number | null;
    }
  | {
      ok: false;
      reason: "wont_fit";
      /** The least the preparation needs: two parts, or the whole archive when smaller. */
      neededBytes: number;
      /** Free bytes where parts are prepared, null when unmeasurable. */
      freeBytes: number | null;
      /** The storage admission's own sentence, with its margins. */
      detail: string;
    };

/**
 * Choose whole set or rolling window for an archive of `archiveBytes`, holding
 * the space it will need at its peak. Uses the runtime's one storage policy
 * (`infra/storage-admission.ts`), margins included. Refuses, with the numbers,
 * when even two parts do not fit.
 */
export async function planPreparedSet(params: {
  archiveBytes: number;
  partBytes?: number;
  statfs?: StatfsFn;
}): Promise<PreparedSetPlan> {
  const dir = exportsRootDir();
  const partBytes = params.partBytes ?? DEFAULT_PART_BYTES;
  const archiveBytes = Math.max(0, Math.ceil(params.archiveBytes));
  const freeBytes = await measureFreeBytes(dir, params.statfs);
  const whole = await reserveStorage({
    demands: [{ path: dir, peakBytes: archiveBytes, label: "the backup" }],
    statfs: params.statfs,
  });
  if (whole.ok) {
    return { ok: true, mode: "wholeSet", reservation: whole.reservation, freeBytes };
  }
  const windowBytes = ROLLING_WINDOW_PARTS * partBytes;
  if (archiveBytes <= windowBytes) {
    return {
      ok: false,
      reason: "wont_fit",
      neededBytes: archiveBytes,
      freeBytes,
      detail: whole.detail,
    };
  }
  const window = await reserveStorage({
    demands: [{ path: dir, peakBytes: windowBytes, label: "two backup parts" }],
    statfs: params.statfs,
  });
  if (window.ok) {
    return { ok: true, mode: "rollingWindow", reservation: window.reservation, freeBytes };
  }
  return {
    ok: false,
    reason: "wont_fit",
    neededBytes: windowBytes,
    freeBytes,
    detail: window.detail,
  };
}

async function measureFreeBytes(dir: string, statfs?: StatfsFn): Promise<number | null> {
  const [sample] = await sampleDiskMounts([{ path: dir, label: "backups" }], statfs);
  return sample ? sample.freeBytes : null;
}

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------

interface PreparedSetRow {
  exportId: string;
  mode: PreparedSetMode;
  encrypted: number;
  phase: ExportPhase;
  entitiesDone: number;
  entitiesTotal: number;
  deadlineAt: number;
  summaryJson: string | null;
  manifestFilename: string | null;
  manifestBytes: number | null;
  manifestSha256: string | null;
  manifestServeToken: string | null;
  /** The plain-language note beside the parts, once the set is complete. */
  infoFilename: string | null;
  infoServeToken: string | null;
  /** The finished whole set as one tar, served as it is read. */
  bundleServeToken: string | null;
}

function getSetRow(exportId: string): PreparedSetRow | null {
  const row = getDb()
    .prepare(`SELECT * FROM backup_prepared_sets WHERE exportId = ?`)
    .get(...sqlParams(exportId)) as PreparedSetRow | undefined;
  return row ?? null;
}

function updateSetRow(
  exportId: string,
  patch: Partial<Omit<PreparedSetRow, "exportId" | "mode" | "encrypted" | "deadlineAt">>,
): void {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    return;
  }
  getDb()
    .prepare(`UPDATE backup_prepared_sets SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE exportId = ?`)
    .run(...sqlParams(...entries.map(([, value]) => value), exportId));
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** What happens to a prepared set, for the move adapter and anything else that offers parts. */
export type PreparedSetEvent =
  | { kind: "phaseChanged"; exportId: string; phase: ExportPhase }
  | { kind: "partReady"; exportId: string; part: PreparedPartStatus }
  | { kind: "complete"; exportId: string; partCount: number; mode: PreparedSetMode }
  | { kind: "partDelivered"; exportId: string; partNumber: number; via: "download" | "move" }
  | { kind: "failed"; exportId: string; error: string }
  /** The export's links are withdrawn and its files deleted: deleted, expired or failed. Nothing of it may be served again. */
  | { kind: "discarded"; exportId: string };

type Listener = (event: PreparedSetEvent) => void;

function listeners(): Set<Listener> {
  return resolveGlobalSingleton(Symbol.for("player-one.backup.prepared-set.listeners"), () => new Set<Listener>());
}

/** Hear every prepared-set event in this process. Returns the unsubscribe. Events do not survive a restart: read `preparedSetStatus` for what exists now. */
export function subscribePreparedSet(listener: Listener): () => void {
  listeners().add(listener);
  return () => {
    listeners().delete(listener);
  };
}

function emit(event: PreparedSetEvent): void {
  for (const listener of listeners()) {
    try {
      listener(event);
    } catch (error) {
      log.warn(`prepared set listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// The running export's window (memory; a restart ends it)
// ---------------------------------------------------------------------------

interface PreparedSetRun {
  exportId: string;
  mode: PreparedSetMode;
  encrypted: boolean;
  deadlineAt: number;
  /** Finalised parts still on disk and not yet delivered. */
  onDisk: Set<number>;
  /** Wakes a writer waiting for a slot. */
  wake: Set<() => void>;
  abort: AbortController;
  progressWrittenAt: number;
}

function runs(): Map<string, PreparedSetRun> {
  return resolveGlobalMap<string, PreparedSetRun>(Symbol.for("player-one.backup.prepared-set.runs"));
}

interface PreparedSetSettings {
  deliveryGraceMs: number;
  downloadGraceMs: number;
}

function settings(): PreparedSetSettings {
  return resolveGlobalSingleton<PreparedSetSettings>(Symbol.for("player-one.backup.prepared-set.settings"), () => ({
    deliveryGraceMs: DEFAULT_DELIVERY_GRACE_MS,
    downloadGraceMs: DEFAULT_DOWNLOAD_GRACE_MS,
  }));
}

/** Tests: how long a rolling window keeps a moved part, and a downloaded one (the same unless given). */
export function setPreparedSetDeliveryGraceForTests(ms: number | null, downloadMs?: number | null): void {
  settings().deliveryGraceMs = ms ?? DEFAULT_DELIVERY_GRACE_MS;
  settings().downloadGraceMs = (downloadMs === undefined ? ms : downloadMs) ?? DEFAULT_DOWNLOAD_GRACE_MS;
}

/** A downloaded rolling-window part waiting to be deleted: after its grace, and once the next item was asked for. */
interface WaitingRelease {
  graceOver: boolean;
  release: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/** What a rolling window's downloads have asked for, in memory: part numbers requested, the manifest, and parts waiting to go. */
interface RollingDownloads {
  requested: Set<number>;
  manifestRequested: boolean;
  waiting: Map<number, WaitingRelease>;
}

function rollingDownloads(exportId: string): RollingDownloads {
  const all = resolveGlobalMap<string, RollingDownloads>(
    Symbol.for("player-one.backup.prepared-set.rolling-downloads"),
  );
  let state = all.get(exportId);
  if (!state) {
    state = { requested: new Set(), manifestRequested: false, waiting: new Map() };
    all.set(exportId, state);
  }
  return state;
}

function forgetRollingDownloads(exportId: string): void {
  const all = resolveGlobalMap<string, RollingDownloads>(
    Symbol.for("player-one.backup.prepared-set.rolling-downloads"),
  );
  for (const waiting of all.get(exportId)?.waiting.values() ?? []) {
    if (waiting.timer) {
      clearTimeout(waiting.timer);
    }
  }
  all.delete(exportId);
}

/** True once the item after this part has been asked for: the next part, or the manifest after the last part. */
function nextItemRequested(exportId: string, partNumber: number, state: RollingDownloads): boolean {
  if (state.requested.has(partNumber + 1)) {
    return true;
  }
  if (!state.manifestRequested || getSetRow(exportId)?.phase !== "done") {
    return false;
  }
  const last = Math.max(0, ...listExportParts(exportId).map((part) => part.partNumber));
  return partNumber === last;
}

/** Delete a waiting part once both hold: its grace is over and the next item was asked for. */
function releaseIfDue(exportId: string, partNumber: number): void {
  const state = rollingDownloads(exportId);
  const waiting = state.waiting.get(partNumber);
  if (!waiting?.graceOver || !nextItemRequested(exportId, partNumber, state)) {
    return;
  }
  state.waiting.delete(partNumber);
  waiting.release();
}

/** A GET of a rolling window's part or manifest link: the item before it may now go. */
function noteRequested(exportId: string, item: number | "manifest"): void {
  const state = rollingDownloads(exportId);
  if (item === "manifest") {
    state.manifestRequested = true;
    for (const partNumber of state.waiting.keys()) {
      releaseIfDue(exportId, partNumber);
    }
    return;
  }
  state.requested.add(item);
  releaseIfDue(exportId, item - 1);
}

/** A rolling window whose deadline passed with parts still waiting to be downloaded or moved. */
export class PartsNotTakenError extends Error {
  constructor() {
    super("the backup expired while waiting for its parts to be downloaded");
    this.name = "PartsNotTakenError";
  }
}

/** True while this process is still writing the export's parts. */
export function hasLivePreparedSetRun(exportId: string): boolean {
  return runs().has(exportId);
}

/**
 * Start the prepared set of a new export: its row and its window, in phase
 * `preparing` until its plan is settled. Called by `claimExport` before the
 * export is sized and run.
 */
export function beginPreparedSet(params: {
  exportId: string;
  mode: PreparedSetMode;
  encrypted: boolean;
  ttlMs?: number;
  summary?: ManifestSummaryV7 | null;
}): void {
  const deadlineAt = Date.now() + (params.ttlMs ?? PREPARED_SET_TTL_MS);
  getDb()
    .prepare(
      `INSERT INTO backup_prepared_sets (exportId, mode, encrypted, phase, deadlineAt, summaryJson)
       VALUES (?, ?, ?, 'preparing', ?, ?)`,
    )
    .run(
      ...sqlParams(
        params.exportId,
        params.mode,
        params.encrypted ? 1 : 0,
        deadlineAt,
        params.summary ? JSON.stringify(params.summary) : null,
      ),
    );
  runs().set(params.exportId, {
    exportId: params.exportId,
    mode: params.mode,
    encrypted: params.encrypted,
    deadlineAt,
    onDisk: new Set(),
    wake: new Set(),
    abort: new AbortController(),
    progressWrittenAt: 0,
  });
}

/** The mode an export's prepared set has now, or null when it has none. */
export function preparedSetMode(exportId: string): PreparedSetMode | null {
  return getSetRow(exportId)?.mode ?? null;
}

/** Pure SQLite snapshot of a prepared set's phase and counters; touches no files on disk. */
export function preparedSetProgressSnapshot(exportId: string): {
  phase: ExportPhase;
  entitiesDone: number;
  entitiesTotal: number;
  partsWritten: number;
  bytesWritten: number;
} | null {
  const set = getSetRow(exportId);
  if (!set) {
    return null;
  }
  const parts = listExportParts(exportId);
  return {
    phase: set.phase,
    entitiesDone: set.entitiesDone,
    entitiesTotal: set.entitiesTotal,
    partsWritten: parts.length,
    bytesWritten: parts.reduce((sum, part) => sum + part.bytes, 0),
  };
}

/**
 * Settles how a set begun before its backup was sized is prepared, once the
 * estimate has said: its mode (a whole set or the rolling window) and the
 * summary it shows until the manifest exists. Called before its parts are
 * written; `backup.export.status` reads the mode from here, and the phase
 * moves from `preparing` to `packing`.
 */
export function settlePreparedSetPlan(
  exportId: string,
  plan: { mode: PreparedSetMode; summary: ManifestSummaryV7 | null },
): void {
  const before = getSetRow(exportId)?.phase;
  getDb()
    .prepare(
      `UPDATE backup_prepared_sets
          SET mode = ?, summaryJson = ?, phase = CASE WHEN phase = 'preparing' THEN 'packing' ELSE phase END
        WHERE exportId = ?`,
    )
    .run(...sqlParams(plan.mode, plan.summary ? JSON.stringify(plan.summary) : null, exportId));
  const run = runs().get(exportId);
  if (run) {
    run.mode = plan.mode;
  }
  if (before === "preparing") {
    emit({ kind: "phaseChanged", exportId, phase: "packing" });
  }
}

/** Entities packed so far; written at most once a second, and always at the end. */
export function notePackProgress(exportId: string, entitiesDone: number, entitiesTotal: number): void {
  const run = runs().get(exportId);
  const now = Date.now();
  if (run && entitiesDone < entitiesTotal && now - run.progressWrittenAt < PROGRESS_WRITE_INTERVAL_MS) {
    return;
  }
  if (run) {
    run.progressWrittenAt = now;
  }
  updateSetRow(exportId, { entitiesDone, entitiesTotal });
}

/**
 * The writer's `beforeOpenPart`: in a rolling window, wait while
 * `ROLLING_WINDOW_PARTS` parts are on disk. Throws when the export is
 * cancelled or its deadline passes with nobody downloading.
 */
export async function waitForWindowSlot(exportId: string): Promise<void> {
  const run = runs().get(exportId);
  if (!run || run.mode !== "rollingWindow" || run.onDisk.size < ROLLING_WINDOW_PARTS) {
    return;
  }
  updateSetRow(exportId, { phase: "waitingForDownload" });
  emit({ kind: "phaseChanged", exportId, phase: "waitingForDownload" });
  while (run.onDisk.size >= ROLLING_WINDOW_PARTS) {
    if (run.abort.signal.aborted) {
      throw new Error("export cancelled");
    }
    const remaining = run.deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new PartsNotTakenError();
    }
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        run.wake.delete(done);
        run.abort.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(remaining, 60_000));
      timer.unref?.();
      run.wake.add(done);
      run.abort.signal.addEventListener("abort", done, { once: true });
    });
  }
  updateSetRow(exportId, { phase: "packing" });
  emit({ kind: "phaseChanged", exportId, phase: "packing" });
}

function linkTtlMinutes(expiresAt: number): number {
  return Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
}

function servePart(params: {
  exportId: string;
  partNumber: number;
  path: string;
  filename: string;
  sha256: string;
  encrypted: boolean;
  expiresAt: number;
  token?: string;
}): string {
  const minutes = linkTtlMinutes(params.expiresAt);
  const served = serveFilePath(params.path, {
    filename: params.filename,
    contentType: params.encrypted ? "application/octet-stream" : "application/zip",
    ttlMinutes: minutes,
    maxTtlMinutes: minutes,
    // The part was written for this backup and goes with it. No owner: no agent lists or ends this link.
    ownsFile: true,
    servedFor: "backup export",
    disposition: "attachment",
    etag: params.sha256,
    ...(params.token ? { token: params.token } : {}), // secret-scan-ok: a link id, not a credential
    onServedInFull: () => confirmPartDelivered(params.exportId, params.partNumber, "download"),
    onRequested: () => noteRequested(params.exportId, params.partNumber),
  });
  return served.token;
}

function serveManifest(params: {
  exportId: string;
  path: string;
  filename: string;
  encrypted: boolean;
  expiresAt: number;
  sha256: string | null;
  token?: string | null;
}): string {
  const minutes = linkTtlMinutes(params.expiresAt);
  const served = serveFilePath(params.path, {
    filename: params.filename,
    contentType: params.encrypted ? "application/octet-stream" : "application/json",
    ttlMinutes: minutes,
    maxTtlMinutes: minutes,
    ownsFile: true,
    servedFor: "backup export",
    disposition: "attachment",
    ...(params.sha256 ? { etag: params.sha256 } : {}),
    ...(params.token ? { token: params.token } : {}), // secret-scan-ok: a link id, not a credential
    onRequested: () => noteRequested(params.exportId, "manifest"),
  });
  return served.token;
}

function serveInfo(params: {
  exportId: string;
  path: string;
  filename: string;
  expiresAt: number;
  token?: string | null;
}): string {
  const minutes = linkTtlMinutes(params.expiresAt);
  return serveFilePath(params.path, {
    filename: params.filename,
    contentType: "text/plain; charset=utf-8",
    ttlMinutes: minutes,
    maxTtlMinutes: minutes,
    ownsFile: true,
    servedFor: "backup export",
    disposition: "attachment",
    ...(params.token ? { token: params.token } : {}), // secret-scan-ok: a link id, not a credential
  }).token;
}

/** What the note says about additions: the empty homes, and the rest by kind. */
function additionCounts(added: readonly ExportAddition[] | undefined): {
  emptyHomes: number;
  usedByChosen: Partial<Record<EntityType, number>>;
} {
  const usedByChosen: Partial<Record<EntityType, number>> = {};
  let emptyHomes = 0;
  for (const item of added ?? []) {
    if (item.why === "projectHome") {
      emptyHomes += 1;
    } else {
      usedByChosen[item.type] = (usedByChosen[item.type] ?? 0) + 1;
    }
  }
  return { emptyHomes, usedByChosen };
}

/** The note written beside a finished set, from its manifest: counts and facts, never a name or a path. */
function preparedSetInfo(
  manifest: Record<string, unknown> & { parts: unknown[] },
  encrypted: boolean,
  added: readonly ExportAddition[] | undefined,
): string {
  const summary = (manifest.summary ?? null) as ManifestSummaryV7 | null;
  const scope = manifest.scope as { kind?: unknown } | undefined;
  const made = typeof manifest.createdAt === "string" ? new Date(manifest.createdAt) : new Date();
  const parts = manifest.parts as Array<{ bytes?: unknown }>;
  return backupInfoText({
    createdAt: Number.isNaN(made.getTime()) ? new Date() : made,
    timeZone: resolveOperatorTimeZone()?.timeZone ?? "UTC",
    version: summary?.sourceRuntimeVersion ?? "unknown",
    wholeInstance: scope?.kind === "instance",
    counts: summary?.counts ?? {},
    ...additionCounts(added),
    projects: Array.isArray(manifest.projects) ? manifest.projects.length : 0,
    includesSecrets: summary?.includesSecrets === true, // secret-scan-ok: a flag, not a credential
    encrypted,
    partCount: parts.length,
    totalBytes: parts.reduce((sum, part) => sum + (typeof part.bytes === "number" ? part.bytes : 0), 0),
  });
}

/**
 * The writer's `onPartFinalized`: the part is offered now, in either mode. A
 * rolling window also counts it against its two parts on disk.
 */
export async function registerFinalizedPart(exportId: string, part: WrittenPart): Promise<void> {
  const run = runs().get(exportId);
  const set = getSetRow(exportId);
  if (!set) {
    throw new Error(`prepared set missing for export ${exportId}`);
  }
  // Offered the moment it is written, in either mode, so the operator can
  // download (or a move send) each part while the rest are still being
  // prepared. Its link lives to the set's deadline; a whole set's are moved
  // to the set's own expiry when it completes (finishPreparedSet).
  const token = servePart({
    exportId,
    partNumber: part.partNumber,
    path: part.path,
    filename: part.filename,
    sha256: part.sha256,
    encrypted: set.encrypted === 1,
    expiresAt: set.deadlineAt,
  });
  addExportPart({
    exportId,
    partNumber: part.partNumber,
    filename: part.filename,
    sha256: part.sha256,
    bytes: part.bytes,
    serveToken: token,
    state: "ready",
  });
  if (set.mode === "rollingWindow") {
    run?.onDisk.add(part.partNumber);
  }
  emit({
    kind: "partReady",
    exportId,
    part: {
      partNumber: part.partNumber,
      filename: part.filename,
      bytes: part.bytes,
      sha256: part.sha256,
      state: "ready",
      downloadUrl: downloadUrl(token, part.filename),
    },
  });
}

/**
 * Write the prepared-set manifest (the master manifest with every part's bytes
 * and SHA-256, through the same encryption as the parts), offer it, and offer a
 * whole set's parts. The set's summary becomes the manifest's own when it has one.
 */
export async function finishPreparedSet(params: {
  exportId: string;
  /** The master manifest with `parts` filled. */
  manifest: Record<string, unknown> & { parts: unknown[] };
  encryption?: PartStreamEncryption;
  /** When the links expire (the export's TTL). */
  expiresAt: number;
  /** What a chosen-items export carries beyond its selection, for the note's count of it. */
  added?: readonly ExportAddition[];
  /** Emit `{ kind: "complete" }` immediately (default true). Pass false when the caller emits after `markExportReady`. */
  notifyComplete?: boolean;
}): Promise<{ partCount: number; mode: PreparedSetMode }> {
  const { exportId } = params;
  const set = getSetRow(exportId);
  if (!set) {
    throw new Error(`prepared set missing for export ${exportId}`);
  }
  updateSetRow(exportId, { phase: "finishing" });
  emit({ kind: "phaseChanged", exportId, phase: "finishing" });
  const encrypted = set.encrypted === 1;
  const outDir = preparedSetDir(exportId);
  const manifestFilename = formatPreparedSetManifestFileName(exportId, encrypted);
  const manifestPath = join(outDir, manifestFilename);
  const body: Record<string, unknown> = {
    ...params.manifest,
    preparedSet: { mode: set.mode, encrypted },
  };
  const text = JSON.stringify(body, null, 2);
  if (params.encryption) {
    const encoder = await params.encryption.createEncryptStream();
    await pipeline(Readable.from([Buffer.from(text, "utf-8")]), encoder, createWriteStream(manifestPath));
  } else {
    writeFileSync(manifestPath, text, "utf-8");
  }
  const manifestBytes = statSync(manifestPath).size;
  const manifestSha256 = await sha256File(manifestPath);
  const manifestLink = serveManifest({
    exportId,
    path: manifestPath,
    filename: manifestFilename,
    encrypted,
    expiresAt: params.expiresAt,
    sha256: manifestSha256,
  });

  // The plain-language note, never encrypted: it holds nothing sensitive. A
  // note that cannot be written leaves the backup without it, never failed.
  let info: { infoFilename: string; infoServeToken: string } | null = null;
  try {
    const infoFilename = formatPreparedSetInfoFileName(exportId);
    const infoPath = join(outDir, infoFilename);
    writeFileSync(infoPath, preparedSetInfo(params.manifest, encrypted, params.added), "utf-8");
    info = {
      infoFilename,
      infoServeToken: serveInfo({ exportId, path: infoPath, filename: infoFilename, expiresAt: params.expiresAt }), // secret-scan-ok: a link id, not a credential
    };
  } catch (error) {
    log.warn(
      `evt=backup_info_unwritten export=${exportId} error=${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parts = listExportParts(exportId);
  if (set.mode === "wholeSet") {
    // Each part was offered as it was written, until the set's deadline; the
    // complete set's links all last to its own expiry. A link this process no
    // longer holds is re-served with that expiry when it is next read.
    for (const part of parts) {
      if (part.serveToken) {
        extendServedFile(part.serveToken, params.expiresAt);
      }
    }
  }
  const summary = (params.manifest as { summary?: unknown }).summary;
  updateSetRow(exportId, {
    phase: "done",
    manifestFilename,
    manifestBytes,
    manifestSha256,
    manifestServeToken: manifestLink, // secret-scan-ok: a link id, not a credential
    ...info,
    ...(summary && typeof summary === "object" ? { summaryJson: JSON.stringify(summary) } : {}),
  });
  runs().delete(exportId);
  if (params.notifyComplete !== false) {
    emit({ kind: "complete", exportId, partCount: parts.length, mode: set.mode });
  }
  return { partCount: parts.length, mode: set.mode };
}

/** Emit the `complete` event after `markExportReady` has committed the export's final row. */
export function announcePreparedSetComplete(exportId: string, partCount: number, mode: PreparedSetMode): void {
  emit({ kind: "complete", exportId, partCount, mode });
}

/** The export failed: stop its window, withdraw its links, delete its files. */
export function failPreparedSet(exportId: string, error: string): void {
  if (getSetRow(exportId)) {
    updateSetRow(exportId, { phase: "failed" });
  }
  discardPreparedSet(exportId);
  emit({ kind: "failed", exportId, error });
}

/** Withdraw an export's links and delete its files (delete, expiry, failure). Idempotent. */
export function discardPreparedSet(exportId: string): void {
  const run = runs().get(exportId);
  if (run) {
    run.abort.abort();
    for (const wake of run.wake) {
      wake();
    }
    runs().delete(exportId);
  }
  forgetRollingDownloads(exportId);
  for (const part of listExportParts(exportId)) {
    if (part.serveToken) {
      removeServedFile(part.serveToken);
    }
    if (part.state !== "deleted" && part.state !== "downloaded" && part.state !== "moved") {
      updateExportPart(exportId, part.partNumber, { state: "deleted" });
    }
  }
  const set = getSetRow(exportId);
  for (const token of [set?.manifestServeToken, set?.infoServeToken, set?.bundleServeToken]) {
    if (token) {
      removeServedFile(token);
    }
  }
  try {
    rmSync(preparedSetDir(exportId), { recursive: true, force: true });
  } catch {
    // best-effort
  }
  emit({ kind: "discarded", exportId });
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/**
 * A part reached its destination: downloaded in full (serve-file reports it) or
 * confirmed by a move receipt (the move adapter calls this). In a rolling
 * window a moved part is deleted after a short grace, and a downloaded one once
 * the next item has been asked for and a few minutes have passed, whichever is
 * later; then the writer may open the next part. In a whole set the part stays
 * until the set expires.
 */
export function confirmPartDelivered(exportId: string, partNumber: number, via: "download" | "move" = "move"): void {
  const part = getExportPart(exportId, partNumber);
  const set = getSetRow(exportId);
  if (!part || part.state === "preparing" || part.state === "deleted") {
    return;
  }
  const alreadyDelivered = part.state === "downloaded" || part.state === "moved";
  const next: PreparedPartState = via === "move" ? "moved" : "downloaded";
  if (part.state !== "moved") {
    updateExportPart(exportId, partNumber, { state: next });
  }
  if (alreadyDelivered) {
    return;
  }
  emit({ kind: "partDelivered", exportId, partNumber, via });
  if (set?.mode !== "rollingWindow") {
    return;
  }
  const release = (): void => {
    if (part.serveToken) {
      removeServedFile(part.serveToken);
    }
    rmSync(join(preparedSetDir(exportId), part.filename), { force: true });
    const run = runs().get(exportId);
    if (run) {
      run.onDisk.delete(partNumber);
      for (const wake of run.wake) {
        wake();
      }
    }
  };
  if (via === "download") {
    const waiting: WaitingRelease = { graceOver: false, release, timer: null };
    rollingDownloads(exportId).waiting.set(partNumber, waiting);
    const grace = settings().downloadGraceMs;
    if (grace <= 0) {
      waiting.graceOver = true;
    } else {
      waiting.timer = setTimeout(() => {
        waiting.graceOver = true;
        waiting.timer = null;
        releaseIfDue(exportId, partNumber);
      }, grace);
      waiting.timer.unref?.();
    }
    releaseIfDue(exportId, partNumber);
    return;
  }
  const waitingDownload = rollingDownloads(exportId).waiting.get(partNumber);
  if (waitingDownload?.timer) {
    clearTimeout(waitingDownload.timer);
  }
  rollingDownloads(exportId).waiting.delete(partNumber);
  const grace = settings().deliveryGraceMs;
  if (grace <= 0) {
    release();
    return;
  }
  const timer = setTimeout(release, grace);
  timer.unref?.();
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function downloadUrl(token: string, filename: string): string {
  return `/__files__/${token}/${encodeURIComponent(filename)}`;
}

/** When an export's links stop working. */
function linksExpireAt(record: ExportRecord, set: PreparedSetRow | null): number | null {
  return record.ttlExpiresAt ?? set?.deadlineAt ?? null;
}

/**
 * The part's link, re-served under its stored token when this process does not
 * hold it (after a restart): the link a browser is resuming on keeps working.
 */
function ensurePartLink(
  record: ExportRecord,
  set: PreparedSetRow | null,
  part: ExportPartRecord,
  path: string,
): string | null {
  const current = part.serveToken ? getServedFile(part.serveToken) : undefined;
  if (current && current.filePath === path) {
    return current.token;
  }
  const expiresAt = linksExpireAt(record, set);
  if (expiresAt === null || expiresAt <= Date.now() || !existsSync(path)) {
    return null;
  }
  const token = servePart({
    exportId: record.id,
    partNumber: part.partNumber,
    path,
    filename: part.filename,
    sha256: part.sha256,
    encrypted: set?.encrypted === 1,
    expiresAt,
    token: part.serveToken, // secret-scan-ok: a link id, not a credential
  });
  if (token !== part.serveToken) {
    updateExportPart(record.id, part.partNumber, { serveToken: token });
  }
  return token;
}

function ensureManifestLink(record: ExportRecord, set: PreparedSetRow): string | null {
  if (!set.manifestFilename) {
    return null;
  }
  const path = join(preparedSetDir(record.id), set.manifestFilename);
  const current = set.manifestServeToken ? getServedFile(set.manifestServeToken) : undefined;
  if (current && current.filePath === path) {
    return current.token;
  }
  const expiresAt = linksExpireAt(record, set);
  if (expiresAt === null || expiresAt <= Date.now() || !existsSync(path)) {
    return null;
  }
  const link = serveManifest({
    exportId: record.id,
    path,
    filename: set.manifestFilename,
    encrypted: set.encrypted === 1,
    expiresAt,
    sha256: set.manifestSha256,
    token: set.manifestServeToken, // secret-scan-ok: a link id, not a credential
  });
  if (link !== set.manifestServeToken) {
    updateSetRow(record.id, { manifestServeToken: link }); // secret-scan-ok: a link id, not a credential
  }
  return link;
}

function ensureInfoLink(record: ExportRecord, set: PreparedSetRow): string | null {
  if (!set.infoFilename) {
    return null;
  }
  const path = join(preparedSetDir(record.id), set.infoFilename);
  const current = set.infoServeToken ? getServedFile(set.infoServeToken) : undefined;
  if (current && current.filePath === path) {
    return current.token;
  }
  const expiresAt = linksExpireAt(record, set);
  if (expiresAt === null || expiresAt <= Date.now() || !existsSync(path)) {
    return null;
  }
  const link = serveInfo({
    exportId: record.id,
    path,
    filename: set.infoFilename,
    expiresAt,
    token: set.infoServeToken, // secret-scan-ok: a link id, not a credential
  });
  if (link !== set.infoServeToken) {
    updateSetRow(record.id, { infoServeToken: link }); // secret-scan-ok: a link id, not a credential
  }
  return link;
}

/**
 * The finished whole set as one tar (`bundle.ts`): every part in order, the
 * manifest, then the note as `BUNDLE_INFO_ENTRY`. Offered only while every
 * part is still on disk with the size it was written at; served under its
 * stored token, re-made after a restart, and expiring with the set.
 */
function ensureBundleLink(record: ExportRecord, set: PreparedSetRow): { token: string; bytes: number } | null {
  const expiresAt = linksExpireAt(record, set);
  if (expiresAt === null || expiresAt <= Date.now() || !set.manifestFilename || set.manifestBytes === null) {
    return null;
  }
  const dir = preparedSetDir(record.id);
  const parts = listExportParts(record.id).toSorted((a, b) => a.partNumber - b.partNumber);
  if (parts.length === 0 || parts.some((part) => part.state === "deleted" || part.state === "preparing")) {
    return null;
  }
  const files = parts.map((part) => ({ name: part.filename, path: join(dir, part.filename), size: part.bytes }));
  files.push({ name: set.manifestFilename, path: join(dir, set.manifestFilename), size: set.manifestBytes });
  const etag = createHash("sha256");
  for (const part of parts) {
    etag.update(part.sha256);
  }
  etag.update(set.manifestSha256 ?? "");
  if (set.infoFilename) {
    const infoPath = join(dir, set.infoFilename);
    if (existsSync(infoPath)) {
      files.push({ name: BUNDLE_INFO_ENTRY, path: infoPath, size: statSync(infoPath).size });
      etag.update(readFileSync(infoPath));
    }
  }
  for (const file of files) {
    if (!existsSync(file.path) || statSync(file.path).size !== file.size) {
      return null;
    }
  }
  const { segments, size } = tarSegments(files, new Date(record.createdAt));
  const current = set.bundleServeToken ? getServedFile(set.bundleServeToken) : undefined;
  if (current?.segments) {
    return { token: current.token, bytes: size }; // secret-scan-ok: a link id, not a credential
  }
  const minutes = linkTtlMinutes(expiresAt);
  const served = serveCompositeFile(segments, {
    filename: formatPreparedSetBundleFileName(record.id),
    contentType: "application/x-tar",
    etag: etag.digest("hex"),
    ttlMinutes: minutes,
    maxTtlMinutes: minutes,
    servedFor: "backup export",
    ...(set.bundleServeToken ? { token: set.bundleServeToken } : {}), // secret-scan-ok: a link id, not a credential
  });
  if (served.token !== set.bundleServeToken) {
    updateSetRow(record.id, { bundleServeToken: served.token }); // secret-scan-ok: a link id, not a credential
  }
  return { token: served.token, bytes: size }; // secret-scan-ok: a link id, not a credential
}

function phaseOf(record: ExportRecord, set: PreparedSetRow | null): ExportPhase {
  if (record.status === "failed") {
    return "failed";
  }
  if (set) {
    return set.phase;
  }
  return record.status === "building" ? "packing" : "done";
}

/** What a reader of the prepared set may be given. */
export interface PreparedSetStatusOptions {
  /**
   * Serve the download links and return them. Only for an `operator.admin`
   * caller (`backup.export.status`): a link is the whole of a part's
   * protection. Without it every `downloadUrl` and `manifestUrl` is null and
   * no link is served again after a restart.
   */
  links?: boolean;
  /**
   * Name the files the export left out for their names, flagged for a
   * credential's shape, or failed on: only for an `operator.admin` caller.
   * Without it a reader sees their stores and counts (reader-view.ts).
   */
  paths?: boolean;
}

/**
 * The export's prepared state as `backup.export.status` returns it: mode,
 * phase, progress, every part with its state, and, with `links`, each part's
 * live link and the manifest's once the set is complete (re-served after a
 * restart). Read from the database. Null for an unknown export.
 */
export async function preparedSetStatus(
  exportId: string,
  options: PreparedSetStatusOptions = {},
): Promise<ExportStatusResponse | null> {
  return (await readPreparedSet(exportId, options.links === true, options.paths === true))?.status ?? null;
}

/**
 * The prepared set without any link: its mode, how many parts are on offer
 * now, and its warning count. For readers that must never see or serve a link
 * (the `backup_status` agent tool). Null for an unknown export.
 */
export async function preparedSetOverview(exportId: string): Promise<{
  mode: PreparedSetMode;
  phase: ExportPhase;
  partsOffered: number;
  partsWritten: number;
  bytesWritten: number;
  entitiesDone: number;
  entitiesTotal: number;
  warningCount: number;
} | null> {
  const read = await readPreparedSet(exportId, false, false);
  if (!read) {
    return null;
  }
  const bytesWritten = read.status.parts.reduce((sum, part) => sum + (part.bytes ?? 0), 0);
  return {
    mode: read.status.mode,
    phase: read.status.phase,
    partsOffered: read.partsOffered,
    partsWritten: read.status.parts.length,
    bytesWritten,
    entitiesDone: read.status.progress.entitiesDone,
    entitiesTotal: read.status.progress.entitiesTotal,
    warningCount: read.status.warningCount,
  };
}

async function readPreparedSet(
  exportId: string,
  links: boolean,
  paths: boolean,
): Promise<{ status: ExportStatusResponse; partsOffered: number } | null> {
  const record = getExport(exportId);
  if (!record) {
    return null;
  }
  const set = getSetRow(exportId);
  const outDir = preparedSetDir(exportId);
  const live = record.status === "building" || record.status === "ready";
  const expiresAt = linksExpireAt(record, set);
  let partsOffered = 0;
  const parts: PreparedPartStatus[] = listExportParts(exportId).map((part) => {
    const path = join(outDir, part.filename);
    const onDisk = existsSync(path);
    let state: PreparedPartState = part.state ?? "ready";
    if (!live && state !== "downloaded" && state !== "moved") {
      state = "deleted";
    } else if (state === "ready" && !onDisk) {
      state = "deleted";
    }
    const offered = live && onDisk && state !== "preparing" && state !== "deleted";
    if (offered && expiresAt !== null && expiresAt > Date.now()) {
      partsOffered += 1;
    }
    const token = offered && links ? ensurePartLink(record, set, part, path) : null;
    const known = state !== "preparing";
    return {
      partNumber: part.partNumber,
      filename: part.filename,
      bytes: known ? part.bytes : null,
      sha256: known ? part.sha256 : null,
      state,
      downloadUrl: token ? downloadUrl(token, part.filename) : null,
    };
  });
  const complete = links && set !== null && live && set.phase === "done";
  const manifestToken = complete && set ? ensureManifestLink(record, set) : null;
  const infoToken = complete && set ? ensureInfoLink(record, set) : null;
  const bundle = complete && set && set.mode === "wholeSet" ? ensureBundleLink(record, set) : null;
  const { skipped, skippedCount, warnings, warningCount } = recordedNotes(exportId);
  const status: ExportStatusResponse = {
    exportId,
    status: record.status,
    mode: set?.mode ?? "wholeSet",
    phase: phaseOf(record, set),
    progress: { entitiesDone: set?.entitiesDone ?? 0, entitiesTotal: set?.entitiesTotal ?? 0 },
    parts,
    manifestUrl: manifestToken && set?.manifestFilename ? downloadUrl(manifestToken, set.manifestFilename) : null,
    infoUrl: infoToken && set?.infoFilename ? downloadUrl(infoToken, set.infoFilename) : null,
    bundleUrl: bundle ? downloadUrl(bundle.token, formatPreparedSetBundleFileName(exportId)) : null,
    bundleBytes: bundle?.bytes ?? null,
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    skipped,
    skippedCount,
    warnings,
    warningCount,
    error: record.error,
  };
  return { status: paths ? status : { ...status, ...readerStatusNotes(status) }, partsOffered };
}

/**
 * What the run recorded when it finished (its `export.ready` audit entry):
 * every item it left out, and the credential-shaped strings it carried anyway
 * (the token scan's warnings, listed up to `EXPORT_WARNINGS_LISTED`). Empty
 * until the export is ready.
 */
function recordedNotes(
  exportId: string,
  options: { all: boolean } = { all: false },
): {
  skipped: ExportStatusResponse["skipped"];
  skippedCount: number;
  warnings: ExportWarning[];
  warningCount: number;
} {
  const ready = listAudit(1, 0, { action: "export.ready", targetId: exportId })[0];
  const skipped = Array.isArray(ready?.details?.skipped)
    ? (ready.details.skipped as ExportStatusResponse["skipped"]).slice(
        0,
        options.all ? undefined : EXPORT_SKIPPED_LISTED,
      )
    : [];
  const skippedCount = typeof ready?.details?.skippedCount === "number" ? ready.details.skippedCount : skipped.length;
  const warnings = Array.isArray(ready?.details?.warnings)
    ? (ready.details.warnings as ExportWarning[]).slice(0, options.all ? undefined : EXPORT_WARNINGS_LISTED)
    : [];
  const warningCount = typeof ready?.details?.warningCount === "number" ? ready.details.warningCount : warnings.length;
  return { skipped, skippedCount, warnings, warningCount };
}

/**
 * What a caller who may not read the paths is shown in their place: per store,
 * how many files were left out for their names, then how many were carried
 * holding text shaped like a credential.
 */
function readerSummaries(exportId: string): ExportNote[] {
  const counts = readerNoteCountsByGroup(exportId);
  return [
    ...counts.filter((row) => row.secretFiles > 0).map((row) => secretFilesNote(row.group, row.secretFiles)),
    ...counts.filter((row) => row.flaggedFiles > 0).map((row) => flaggedFilesNote(row.group, row.flaggedFiles)),
  ];
}

/**
 * `backup.export.notes`: one page of what a finished export recorded, kept a
 * row each with the export (`backup_export_notes`) and paged in SQL: every item
 * it left out, then every warning, grouped by the store it belongs to, each
 * with what the UI words as its reason. Only an administrator (`secretNames`)
 * reads the path of a file left out for a credential store's name; any other
 * caller is given how many there were per store, first. When the export counted
 * more than it kept (`EXPORT_NOTES_KEPT`), a last note says how many more. The
 * list never changes once the export is ready, so the cursor is the last row
 * served, bound to its export. An export made before its notes were kept in
 * rows pages its audit entry's. Null for an unknown export.
 */
export function exportNotesPage(
  request: ExportNotesRequest,
  options: { paths: boolean } = { paths: false },
): ExportNotesResponse | null {
  if (!getExport(request.exportId)) {
    return null;
  }
  const limit = clampLimit(request.limit);
  const after = readCursor(request.cursor, { key: "string", id: "number" });
  if (after && (after.key !== request.exportId || !Number.isInteger(after.id) || after.id < -1)) {
    throw new InvalidCursorError("cursor was issued for another export");
  }
  if (!hasExportNotes(request.exportId)) {
    return legacyNotesPage(request.exportId, after?.id ?? -1, limit, options.paths);
  }
  const summaries = options.paths ? [] : readerSummaries(request.exportId);
  const lead = after ? [] : summaries.slice(0, limit);
  const afterSeq = after?.id ?? -1;
  const take = limit - lead.length;
  // One more than the page holds says whether another page follows.
  const fetched = pageExportNotes(request.exportId, { afterSeq, limit: take + 1, paths: options.paths });
  const rows = fetched.slice(0, take);
  const items: ExportNote[] = [
    ...lead,
    ...rows.map(
      (row): ExportNote =>
        row.kind === "skipped"
          ? { kind: "skipped", type: row.type, id: row.id, reason: options.paths ? row.reason : readerText(row.reason) }
          : { kind: row.kind, archivePath: row.archivePath, group: row.group },
    ),
  ];
  // Past the rows an export keeps, one last note says how many more there were.
  const more = notesNotKept(request.exportId);
  let follows = fetched.length > take;
  if (!follows && more > 0) {
    if (items.length < limit) {
      items.push(moreNote(more));
    } else {
      follows = true;
    }
  }
  return {
    items,
    nextCursor: follows ? encodeCursor({ key: request.exportId, id: rows.at(-1)?.seq ?? afterSeq }) : null,
    total: summaries.length + countExportNotes(request.exportId, options.paths) + (more > 0 ? 1 : 0),
  };
}

/** The last note of a list that holds fewer than the export counted: how many more, counted but not listed. */
function moreNote(more: number): ExportNote {
  return { kind: "skipped", type: "more", id: `and ${more} more`, reason: "Counted but not listed." };
}

/** How many of what an export recorded (its counts) it did not keep a row for. */
function notesNotKept(exportId: string): number {
  const { skippedCount, warningCount } = recordedNotes(exportId);
  return Math.max(0, skippedCount + warningCount - countExportNotes(exportId, true));
}

/** The notes of an export made before they were kept in rows: what its audit entry listed. */
function legacyNotesPage(exportId: string, afterIndex: number, limit: number, paths: boolean): ExportNotesResponse {
  // An export made before this release kept every item it skipped in its audit entry: all of them are listed.
  const { skipped, skippedCount, warnings, warningCount } = recordedNotes(exportId, { all: true });
  const more = Math.max(0, skippedCount + warningCount - skipped.length - warnings.length);
  const recorded: ExportNote[] = [
    ...skipped.map((item): ExportNote => ({ kind: "skipped", type: item.type, id: item.id, reason: item.reason })),
    ...warnings.map(
      (warning): ExportNote => ({
        kind: warning.kind === "masked" ? "masked" : "tokenShape",
        archivePath: warning.archivePath,
        // Recorded before warnings were grouped by store: no group.
        group: warning.group ?? "",
      }),
    ),
  ];
  // A reader is told the stores and counts of what names a credential's file, never the paths.
  const notes = [...(paths ? recorded : readerLegacyNotes(recorded)), ...(more > 0 ? [moreNote(more)] : [])];
  const start = afterIndex + 1;
  const items = notes.slice(start, start + limit);
  const last = start + items.length - 1;
  return {
    items,
    nextCursor: last + 1 < notes.length ? encodeCursor({ key: exportId, id: last }) : null,
    total: notes.length,
  };
}

/** True when the export's parts are encrypted; false for an export with no prepared set (before this round). */
export function preparedSetEncrypted(exportId: string): boolean {
  return getSetRow(exportId)?.encrypted === 1;
}

/**
 * The export's summary: the estimate's (`startExport({ summary })`) until the
 * manifest exists, then the manifest's own. Null when neither was recorded.
 */
export function preparedSetSummary(exportId: string): ManifestSummaryV7 | null {
  const set = getSetRow(exportId);
  if (!set?.summaryJson) {
    return null;
  }
  try {
    return JSON.parse(set.summaryJson) as ManifestSummaryV7;
  } catch {
    return null;
  }
}

/** An open prepared file: the handle passes to the caller, who closes it. */
export interface OpenedPreparedFile {
  handle: FileHandle;
  filename: string;
  bytes: number;
  sha256: string;
}

/**
 * Open one prepared part read-only, for the move's `openSource`. Null when the
 * part is not (or no longer) on disk: still preparing, delivered in a rolling
 * window, expired or deleted.
 */
export async function openPreparedPart(exportId: string, partNumber: number): Promise<OpenedPreparedFile | null> {
  const record = getExport(exportId);
  const part = getExportPart(exportId, partNumber);
  if (!record || !part || record.status === "failed" || record.status === "expired") {
    return null;
  }
  if (part.state === "preparing" || part.state === "deleted") {
    return null;
  }
  return await openIfPresent(join(preparedSetDir(exportId), part.filename), part.filename, part.bytes, part.sha256);
}

/** Open the prepared-set manifest read-only, once the set is complete. */
export async function openPreparedSetManifest(exportId: string): Promise<OpenedPreparedFile | null> {
  const record = getExport(exportId);
  const set = getSetRow(exportId);
  if (!record || !set?.manifestFilename || set.manifestBytes === null || !set.manifestSha256) {
    return null;
  }
  if (record.status !== "ready") {
    return null;
  }
  return await openIfPresent(
    join(preparedSetDir(exportId), set.manifestFilename),
    set.manifestFilename,
    set.manifestBytes,
    set.manifestSha256,
  );
}

async function openIfPresent(
  path: string,
  filename: string,
  bytes: number,
  sha256: string,
): Promise<OpenedPreparedFile | null> {
  let handle: FileHandle;
  try {
    handle = await openFile(path, "r");
  } catch {
    return null;
  }
  return { handle, filename, bytes, sha256 };
}

/**
 * The prepared-set manifest, parsed, for a plain (unencrypted) schema 7 set.
 * Null while the set is incomplete, when it is encrypted (its manifest is an
 * `age` file), or for an archive from before schema 7.
 */
export function readPreparedSetManifest(exportId: string): PreparedSetManifest | null {
  const set = getSetRow(exportId);
  if (!set?.manifestFilename || set.encrypted === 1) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(join(preparedSetDir(exportId), set.manifestFilename), "utf-8")) as {
      schemaVersion?: unknown;
    };
    return parsed.schemaVersion === BACKUP_SCHEMA_VERSION_V7 ? (parsed as PreparedSetManifest) : null;
  } catch {
    return null;
  }
}
