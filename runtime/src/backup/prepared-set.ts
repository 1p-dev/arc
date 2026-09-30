// The prepared backup: one export's parts, made ready for the three ways out
// (download, move by code, and the parts a restore reads), as the plan's
// "Transport" section describes (planning/backup-restore/full-export-import.md).
//
// Two modes, chosen by free space before the export starts:
//
//   wholeSet       every part is written first, then all are offered at once and
//                  live for the export's TTL (24 hours), as exports always have.
//   rollingWindow  each part is offered as soon as it is finalised, the writer
//                  waits while ROLLING_WINDOW_PARTS parts sit on disk, and a part
//                  is deleted once it has been downloaded in full or a move
//                  receipt confirms it (`confirmPartDelivered`).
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
import { getServedFile, removeServedFile, serveFilePath } from "../agents/tools/serve-file.js";
import {
  getOrchestrationDb as getDb,
  orchestrationDataDir as dataDir,
  sqlParams,
} from "../easy-db/orchestration-store.js";
import { sampleDiskMounts, type StatfsFn } from "../infra/resource-disk.js";
import { reserveStorage, type StorageReservation } from "../infra/storage-admission.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { listAudit } from "./audit.js";
import {
  BACKUP_SCHEMA_VERSION_V7,
  EXPORT_WARNINGS_LISTED,
  ROLLING_WINDOW_PARTS,
  formatPreparedSetManifestFileName,
  type ExportPhase,
  type ExportStatusResponse,
  type ExportWarning,
  type ManifestSummaryV7,
  type PreparedPartState,
  type PreparedPartStatus,
  type PreparedSetManifest,
  type PreparedSetMode,
} from "./full-contracts.js";
import {
  addExportPart,
  getExport,
  getExportPart,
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

/** A rolling window keeps a delivered part this long before deleting it, so a download's last range can be retried. */
const DEFAULT_DELIVERY_GRACE_MS = 30_000;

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
  | { kind: "partReady"; exportId: string; part: PreparedPartStatus }
  | { kind: "complete"; exportId: string; partCount: number; mode: PreparedSetMode }
  | { kind: "partDelivered"; exportId: string; partNumber: number; via: "download" | "move" }
  | { kind: "failed"; exportId: string; error: string };

type Listener = (event: PreparedSetEvent) => void;

function listeners(): Set<Listener> {
  return resolveGlobalSingleton(Symbol.for("easy.backup.prepared-set.listeners"), () => new Set<Listener>());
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
  return resolveGlobalMap<string, PreparedSetRun>(Symbol.for("easy.backup.prepared-set.runs"));
}

interface PreparedSetSettings {
  deliveryGraceMs: number;
}

function settings(): PreparedSetSettings {
  return resolveGlobalSingleton<PreparedSetSettings>(Symbol.for("easy.backup.prepared-set.settings"), () => ({
    deliveryGraceMs: DEFAULT_DELIVERY_GRACE_MS,
  }));
}

/** Tests: how long a rolling window keeps a delivered part. */
export function setPreparedSetDeliveryGraceForTests(ms: number | null): void {
  settings().deliveryGraceMs = ms ?? DEFAULT_DELIVERY_GRACE_MS;
}

/** True while this process is still writing the export's parts. */
export function hasLivePreparedSetRun(exportId: string): boolean {
  return runs().has(exportId);
}

/** Start the prepared set of a new export: its row and its window. Called by `startExport` before the export runs. */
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
       VALUES (?, ?, ?, 'packing', ?, ?)`,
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
  while (run.onDisk.size >= ROLLING_WINDOW_PARTS) {
    if (run.abort.signal.aborted) {
      throw new Error("export cancelled");
    }
    const remaining = run.deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new Error("the backup expired while waiting for its parts to be downloaded");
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
    // The part was written for this backup and goes with it.
    ownsFile: true,
    servedFor: "backup export",
    disposition: "attachment",
    etag: params.sha256,
    ...(params.token ? { token: params.token } : {}), // secret-scan-ok: a link id, not a credential
    onServedInFull: () => confirmPartDelivered(params.exportId, params.partNumber, "download"),
  });
  return served.token;
}

/**
 * The writer's `onPartFinalized`. A rolling window offers the part now; a whole
 * set records it as preparing and offers every part at `finishPreparedSet`.
 */
export async function registerFinalizedPart(exportId: string, part: WrittenPart): Promise<void> {
  const run = runs().get(exportId);
  const set = getSetRow(exportId);
  if (!set) {
    throw new Error(`prepared set missing for export ${exportId}`);
  }
  if (set.mode === "rollingWindow") {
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
    run?.onDisk.add(part.partNumber);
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
    return;
  }
  addExportPart({
    exportId,
    partNumber: part.partNumber,
    filename: part.filename,
    sha256: part.sha256,
    bytes: part.bytes,
    serveToken: "",
    state: "preparing",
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
}): Promise<void> {
  const { exportId } = params;
  const set = getSetRow(exportId);
  if (!set) {
    throw new Error(`prepared set missing for export ${exportId}`);
  }
  updateSetRow(exportId, { phase: "finishing" });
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
  const manifestServe = serveFilePath(manifestPath, {
    filename: manifestFilename,
    contentType: encrypted ? "application/octet-stream" : "application/json",
    ttlMinutes: linkTtlMinutes(params.expiresAt),
    maxTtlMinutes: linkTtlMinutes(params.expiresAt),
    ownsFile: true,
    servedFor: "backup export",
    disposition: "attachment",
    etag: manifestSha256,
  });

  const parts = listExportParts(exportId);
  if (set.mode === "wholeSet") {
    for (const part of parts) {
      if (part.state !== "preparing") {
        continue;
      }
      const token = servePart({
        exportId,
        partNumber: part.partNumber,
        path: join(outDir, part.filename),
        filename: part.filename,
        sha256: part.sha256,
        encrypted,
        expiresAt: params.expiresAt,
      });
      updateExportPart(exportId, part.partNumber, { state: "ready", serveToken: token });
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
  }
  const summary = (params.manifest as { summary?: unknown }).summary;
  updateSetRow(exportId, {
    phase: "done",
    manifestFilename,
    manifestBytes,
    manifestSha256,
    manifestServeToken: manifestServe.token, // secret-scan-ok: a link id, not a credential
    ...(summary && typeof summary === "object" ? { summaryJson: JSON.stringify(summary) } : {}),
  });
  runs().delete(exportId);
  emit({ kind: "complete", exportId, partCount: parts.length, mode: set.mode });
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
  for (const part of listExportParts(exportId)) {
    if (part.serveToken) {
      removeServedFile(part.serveToken);
    }
    if (part.state !== "deleted" && part.state !== "downloaded" && part.state !== "moved") {
      updateExportPart(exportId, part.partNumber, { state: "deleted" });
    }
  }
  const set = getSetRow(exportId);
  if (set?.manifestServeToken) {
    removeServedFile(set.manifestServeToken);
  }
  try {
    rmSync(preparedSetDir(exportId), { recursive: true, force: true });
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/**
 * A part reached its destination: downloaded in full (serve-file reports it) or
 * confirmed by a move receipt (the move adapter calls this). In a rolling
 * window the part is deleted after a short grace and the writer may open the
 * next one; in a whole set the part stays until the set expires.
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
  const served = serveFilePath(path, {
    filename: set.manifestFilename,
    contentType: set.encrypted === 1 ? "application/octet-stream" : "application/json",
    ttlMinutes: linkTtlMinutes(expiresAt),
    maxTtlMinutes: linkTtlMinutes(expiresAt),
    ownsFile: true,
    servedFor: "backup export",
    disposition: "attachment",
    ...(set.manifestSha256 ? { etag: set.manifestSha256 } : {}),
    ...(set.manifestServeToken ? { token: set.manifestServeToken } : {}), // secret-scan-ok: a link id, not a credential
  });
  if (served.token !== set.manifestServeToken) {
    updateSetRow(record.id, { manifestServeToken: served.token }); // secret-scan-ok: a link id, not a credential
  }
  return served.token;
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

/**
 * The export's prepared state as `backup.export.status` returns it: mode,
 * phase, progress, every part with its state and live link, the manifest's
 * link once the set is complete. Read from the database; links are re-served
 * after a restart. Null for an unknown export.
 */
export async function preparedSetStatus(exportId: string): Promise<ExportStatusResponse | null> {
  const record = getExport(exportId);
  if (!record) {
    return null;
  }
  const set = getSetRow(exportId);
  const outDir = preparedSetDir(exportId);
  const live = record.status === "building" || record.status === "ready";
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
    const token = offered ? ensurePartLink(record, set, part, path) : null;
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
  const manifestToken = set && live && set.phase === "done" ? ensureManifestLink(record, set) : null;
  const expiresAt = linksExpireAt(record, set);
  // What the run recorded when it finished: what it left out, and the
  // credential-shaped strings it carried anyway (lane 1's token scan).
  const ready = listAudit(1, 0, { action: "export.ready", targetId: exportId })[0];
  const skipped = Array.isArray(ready?.details?.skipped)
    ? (ready.details.skipped as ExportStatusResponse["skipped"])
    : [];
  const warnings = Array.isArray(ready?.details?.warnings)
    ? (ready.details.warnings as ExportWarning[]).slice(0, EXPORT_WARNINGS_LISTED)
    : [];
  const warningCount = typeof ready?.details?.warningCount === "number" ? ready.details.warningCount : warnings.length;
  return {
    exportId,
    status: record.status,
    mode: set?.mode ?? "wholeSet",
    phase: phaseOf(record, set),
    progress: { entitiesDone: set?.entitiesDone ?? 0, entitiesTotal: set?.entitiesTotal ?? 0 },
    parts,
    manifestUrl: manifestToken && set?.manifestFilename ? downloadUrl(manifestToken, set.manifestFilename) : null,
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    skipped,
    warnings,
    warningCount,
    error: record.error,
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
