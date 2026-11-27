import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import { resolveStateDir } from "../canon/config-path.js";
import {
  DIAGNOSTICS_DIRNAME,
  HEAP_SNAPSHOTS_DIRNAME,
  HEAP_SNAPSHOT_CLI_TIMEOUT_MS,
  resolveDiagnosticsDir,
  resolveHeapSnapshotsDir,
} from "./heap-snapshot-paths.js";
import { isNotFoundPathError } from "./path-guards.js";
import type { StatfsFn } from "./resource-disk.js";
import { reserveStorage, type StorageAdmissionRefusal } from "./storage-admission.js";

export {
  DIAGNOSTICS_DIRNAME,
  HEAP_SNAPSHOTS_DIRNAME,
  HEAP_SNAPSHOT_CLI_TIMEOUT_MS,
  resolveDiagnosticsDir,
  resolveHeapSnapshotsDir,
};

/** Maximum number of retained `.heapsnapshot` files in the diagnostics directory. */
export const HEAP_SNAPSHOT_MAX_COUNT = 2;

/** Maximum age of retained `.heapsnapshot` files (1 hour). */
export const HEAP_SNAPSHOT_MAX_AGE_HOURS = 1;
export const HEAP_SNAPSHOT_MAX_AGE_MS = HEAP_SNAPSHOT_MAX_AGE_HOURS * 60 * 60 * 1000;

/** Periodic sweep interval for pruning expired heap snapshots (5 minutes). */
export const HEAP_SNAPSHOT_PRUNE_INTERVAL_MS = 5 * 60 * 1000;

/** Total size budget for retained `.heapsnapshot` files (2 GiB). */
export const HEAP_SNAPSHOT_MAX_DIR_BYTES = 2 * 1024 * 1024 * 1024;

/** Conservative minimum peak estimate for storage admission (256 MiB). */
export const HEAP_SNAPSHOT_MIN_ESTIMATE_BYTES = 256 * 1024 * 1024;

/** Conservative multiplier over live `used_heap_size` for V8 snapshot JSON serialization. */
export const HEAP_SNAPSHOT_HEAP_MULTIPLIER = 3;

/** Status record file written inside `<stateDir>/diagnostics/heapsnapshots/`. */
export const HEAP_SNAPSHOT_STATUS_FILENAME = "latest.json";

export type HeapSnapshotRetentionPolicy = {
  maxCount: number;
  maxAgeHours: number;
  maxTotalMB: number;
  summary: string;
};

export const HEAP_SNAPSHOT_RETENTION_POLICY: HeapSnapshotRetentionPolicy = {
  maxCount: HEAP_SNAPSHOT_MAX_COUNT,
  maxAgeHours: HEAP_SNAPSHOT_MAX_AGE_HOURS,
  maxTotalMB: Math.round(HEAP_SNAPSHOT_MAX_DIR_BYTES / (1024 * 1024)),
  summary:
    "Snapshots are kept for 1 hour (at most 2 snapshots, up to 2048 MB total) and pruned on a timer, on each capture, and at gateway boot.",
};

export type HeapSnapshotEntrySummary = {
  filename: string;
  path: string;
  sizeBytes: number;
  sizeMB: number;
  createdAt: string;
};

export type HeapSnapshotStatusRecord = {
  status: "idle" | "in_progress" | "completed" | "failed";
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  path?: string;
  filename?: string;
  sizeBytes?: number;
  sizeMB?: number;
  prunedCount?: number;
  error?: string;
  code?: string;
  retention: HeapSnapshotRetentionPolicy;
  snapshots?: HeapSnapshotEntrySummary[];
};

export type HeapSnapshotFailureCode =
  | "snapshot_in_progress"
  | StorageAdmissionRefusal
  | "unsafe_target_dir"
  | "write_failed";

export type CaptureHeapSnapshotResult =
  | {
      ok: true;
      path: string;
      filename: string;
      sizeBytes: number;
      sizeMB: number;
      elapsedMs: number;
      startedAt: string;
      finishedAt: string;
      prunedCount: number;
      retention: HeapSnapshotRetentionPolicy;
    }
  | {
      ok: false;
      code: HeapSnapshotFailureCode;
      message: string;
      startedAt?: string;
      elapsedMs?: number;
      estimatedBytes?: number;
      retention: HeapSnapshotRetentionPolicy;
    };

export type PruneHeapSnapshotsOptions = {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  nowMs?: number;
  maxCount?: number;
  maxAgeMs?: number;
  maxTotalBytes?: number;
  preserveFilename?: string;
  activeTmpFilename?: string;
};

export type PruneHeapSnapshotsResult = {
  prunedCount: number;
  prunedBytes: number;
  remainingCount: number;
  remainingBytes: number;
};

export type CaptureHeapSnapshotOptions = {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  /** Optional explicit basename (must end in `.heapsnapshot`, no path separators). */
  filename?: string;
  /** Optional filename prefix (defaults to `"heap"`). */
  filenamePrefix?: string;
  /** Test/caller seam for current wall time in ms. */
  now?: () => number;
  /** Test/caller seam for snapshot writer (defaults to `v8.writeHeapSnapshot`). */
  writeSnapshot?: (filePath: string) => string | void;
  /** Test/caller seam for estimated peak bytes (defaults to `max(3 * used_heap_size, 256 MiB)`). */
  estimatedBytes?: number;
  /** Test seam for `reserveStorage` filesystem measurement. */
  statfs?: StatfsFn;
  /** Retention overrides (defaults to policy constants). */
  maxCount?: number;
  maxAgeMs?: number;
  maxTotalBytes?: number;
};

type InFlightSnapshot = {
  startedAtMs: number;
  filename: string;
  tmpFilename: string;
};

const IN_FLIGHT_KEY = Symbol.for("player-one.heap-snapshot.in-flight");
const RETENTION_INTERVAL_KEY = Symbol.for("player-one.heap-snapshot.retention-interval");
const EXPIRY_TIMEOUT_KEY = Symbol.for("player-one.heap-snapshot.expiry-timeout");

type GlobalHeapSnapshotSlots = {
  [IN_FLIGHT_KEY]?: InFlightSnapshot | null;
  [RETENTION_INTERVAL_KEY]?: ReturnType<typeof setInterval> | null;
  [EXPIRY_TIMEOUT_KEY]?: ReturnType<typeof setTimeout> | null;
};

function getGlobalSlot(): GlobalHeapSnapshotSlots {
  return globalThis as unknown as GlobalHeapSnapshotSlots;
}

function getInFlight(): InFlightSnapshot | null {
  return getGlobalSlot()[IN_FLIGHT_KEY] ?? null;
}

function setInFlight(value: InFlightSnapshot | null): void {
  getGlobalSlot()[IN_FLIGHT_KEY] = value;
}

/** Test-only helper to clear the global single-flight slot. */
export function resetHeapSnapshotInFlightForTests(): void {
  setInFlight(null);
}

export type HeapSnapshotRetentionTimerOptions = {
  intervalMs?: number;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  maxAgeMs?: number;
  maxCount?: number;
  maxTotalBytes?: number;
  replace?: boolean;
  onPruned?: (result: PruneHeapSnapshotsResult) => void;
  onError?: (err: unknown) => void;
};

/**
 * Starts the single process-wide periodic timer that deletes expired
 * (>1 hour) and excess heap snapshots without waiting for another capture.
 *
 * First-call-wins across SIGUSR1 reloads unless `replace: true` is passed.
 */
export function startHeapSnapshotRetentionTimer(opts: HeapSnapshotRetentionTimerOptions = {}): void {
  const slots = getGlobalSlot();
  if (slots[RETENTION_INTERVAL_KEY]) {
    if (!opts.replace) {
      return;
    }
    clearInterval(slots[RETENTION_INTERVAL_KEY]);
    slots[RETENTION_INTERVAL_KEY] = null;
  }
  const intervalMs = Math.max(10, opts.intervalMs ?? HEAP_SNAPSHOT_PRUNE_INTERVAL_MS);
  const timer = setInterval(() => {
    void pruneHeapSnapshots({
      env: opts.env,
      homedir: opts.homedir,
      maxAgeMs: opts.maxAgeMs,
      maxCount: opts.maxCount,
      maxTotalBytes: opts.maxTotalBytes,
    })
      .then((res) => {
        if (res.prunedCount > 0) {
          opts.onPruned?.(res);
        }
      })
      .catch((err) => {
        opts.onError?.(err);
      });
  }, intervalMs);
  timer.unref?.();
  slots[RETENTION_INTERVAL_KEY] = timer;
}

/** Stops the periodic retention timer and any pending post-capture expiry timer. */
export function stopHeapSnapshotRetentionTimer(): void {
  const slots = getGlobalSlot();
  if (slots[RETENTION_INTERVAL_KEY]) {
    clearInterval(slots[RETENTION_INTERVAL_KEY]);
    slots[RETENTION_INTERVAL_KEY] = null;
  }
  if (slots[EXPIRY_TIMEOUT_KEY]) {
    clearTimeout(slots[EXPIRY_TIMEOUT_KEY]);
    slots[EXPIRY_TIMEOUT_KEY] = null;
  }
}

function schedulePostCaptureExpiryPrune(opts: {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  maxAgeMs: number;
  maxCount: number;
  maxTotalBytes: number;
}): void {
  const slots = getGlobalSlot();
  if (slots[EXPIRY_TIMEOUT_KEY]) {
    clearTimeout(slots[EXPIRY_TIMEOUT_KEY]);
    slots[EXPIRY_TIMEOUT_KEY] = null;
  }
  const delayMs = Math.max(10, opts.maxAgeMs + 1_000);
  const timer = setTimeout(() => {
    slots[EXPIRY_TIMEOUT_KEY] = null;
    void pruneHeapSnapshots({
      env: opts.env,
      homedir: opts.homedir,
      maxAgeMs: opts.maxAgeMs,
      maxCount: opts.maxCount,
      maxTotalBytes: opts.maxTotalBytes,
    }).catch(() => {
      // Best-effort post-capture expiry sweep; the periodic timer retries.
    });
  }, delayMs);
  timer.unref?.();
  slots[EXPIRY_TIMEOUT_KEY] = timer;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return err;
  }
  return fallback;
}

function roundMB(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function chmodStrict(targetPath: string, mode: number): void {
  if (process.platform === "win32") {
    return;
  }
  fs.chmodSync(targetPath, mode);
}

function assertRealDirectory(dirPath: string): void {
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to use symlink for diagnostics directory: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Diagnostics path is not a directory: ${dirPath}`);
  }
}

function ensureOwnedDir0700(dirPath: string): void {
  try {
    assertRealDirectory(dirPath);
    chmodStrict(dirPath, 0o700);
    return;
  } catch (err) {
    if (!isNotFoundPathError(err)) {
      throw err;
    }
  }
  fs.mkdirSync(dirPath, { mode: 0o700 });
  assertRealDirectory(dirPath);
  chmodStrict(dirPath, 0o700);
}

/**
 * Ensures `<stateDir>/diagnostics/heapsnapshots` exists with `0o700`
 * permissions and rejects symlinks at either directory level.
 */
export function ensureProtectedHeapSnapshotsDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir?: () => string,
): { stateDir: string; diagnosticsDir: string; snapshotsDir: string } {
  const stateDir = resolveStateDir(env, homedir);
  const diagnosticsDir = resolveDiagnosticsDir(env, homedir);
  const snapshotsDir = resolveHeapSnapshotsDir(env, homedir);
  fs.mkdirSync(stateDir, { recursive: true });
  ensureOwnedDir0700(diagnosticsDir);
  ensureOwnedDir0700(snapshotsDir);
  return { stateDir, diagnosticsDir, snapshotsDir };
}

function verifyExistingProtectedDirs(
  env: NodeJS.ProcessEnv = process.env,
  homedir?: () => string,
): { diagnosticsDir: string; snapshotsDir: string } | null {
  const diagnosticsDir = resolveDiagnosticsDir(env, homedir);
  const snapshotsDir = resolveHeapSnapshotsDir(env, homedir);
  try {
    assertRealDirectory(diagnosticsDir);
    assertRealDirectory(snapshotsDir);
    return { diagnosticsDir, snapshotsDir };
  } catch (err) {
    if (isNotFoundPathError(err)) {
      return null;
    }
    throw err;
  }
}

function sanitizeFilename(filename: string | undefined, prefix: string, startedAtMs: number): string {
  if (filename !== undefined) {
    const base = path.basename(filename);
    if (base !== filename || !base.endsWith(".heapsnapshot") || base.includes("..") || base.includes("\0")) {
      throw new Error(`Invalid heap snapshot filename: ${filename}`);
    }
    return base;
  }
  const safePrefix = prefix.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "") || "heap";
  const stamp = new Date(startedAtMs).toISOString().replace(/[:.]/gu, "-").replace(/Z$/u, "Z");
  const suffix = randomUUID().slice(0, 8);
  return `${safePrefix}-${stamp}-${suffix}.heapsnapshot`;
}

function estimateSnapshotPeakBytes(override?: number): number {
  if (override !== undefined) {
    return override;
  }
  const usedHeap = v8.getHeapStatistics().used_heap_size;
  return Math.max(Math.ceil(usedHeap * HEAP_SNAPSHOT_HEAP_MULTIPLIER), HEAP_SNAPSHOT_MIN_ESTIMATE_BYTES);
}

function writeStatusRecordAtomic(snapshotsDir: string, record: Omit<HeapSnapshotStatusRecord, "snapshots">): void {
  const statusPath = path.join(snapshotsDir, HEAP_SNAPSHOT_STATUS_FILENAME);
  const tmpPath = path.join(snapshotsDir, `.${HEAP_SNAPSHOT_STATUS_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    chmodStrict(tmpPath, 0o600);
    fs.renameSync(tmpPath, statusPath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp status file.
    }
  }
}

function listSnapshotEntries(snapshotsDir: string): HeapSnapshotEntrySummary[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(snapshotsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: Array<HeapSnapshotEntrySummary & { mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".heapsnapshot")) {
      continue;
    }
    const fullPath = path.join(snapshotsDir, entry.name);
    try {
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile()) {
        continue;
      }
      files.push({
        filename: entry.name,
        path: fullPath,
        sizeBytes: stat.size,
        sizeMB: roundMB(stat.size),
        createdAt: new Date(stat.mtimeMs).toISOString(),
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Ignore vanished entries.
    }
  }
  return files
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs || b.filename.localeCompare(a.filename))
    .map(({ mtimeMs: _mtimeMs, ...summary }) => summary);
}

/**
 * Deletes stale temporary files, `.heapsnapshot` files older than the age limit
 * (default 7 days), and oldest snapshots beyond the count (default 2) or total
 * size budget (default 2 GiB). Safe to run at boot even when no snapshots exist.
 */
export async function pruneHeapSnapshots(opts: PruneHeapSnapshotsOptions = {}): Promise<PruneHeapSnapshotsResult> {
  const verified = verifyExistingProtectedDirs(opts.env, opts.homedir);
  if (!verified) {
    return { prunedCount: 0, prunedBytes: 0, remainingCount: 0, remainingBytes: 0 };
  }

  const { snapshotsDir } = verified;
  const nowMs = opts.nowMs ?? Date.now();
  const maxCount = Math.max(0, opts.maxCount ?? HEAP_SNAPSHOT_MAX_COUNT);
  const maxAgeMs = Math.max(0, opts.maxAgeMs ?? HEAP_SNAPSHOT_MAX_AGE_MS);
  const maxTotalBytes = Math.max(0, opts.maxTotalBytes ?? HEAP_SNAPSHOT_MAX_DIR_BYTES);
  const inFlightTmp = getInFlight()?.tmpFilename;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(snapshotsDir, { withFileTypes: true });
  } catch (err) {
    if (isNotFoundPathError(err)) {
      return { prunedCount: 0, prunedBytes: 0, remainingCount: 0, remainingBytes: 0 };
    }
    throw err;
  }

  let prunedCount = 0;
  let prunedBytes = 0;

  type Candidate = {
    name: string;
    fullPath: string;
    sizeBytes: number;
    mtimeMs: number;
  };
  const candidates: Candidate[] = [];

  for (const entry of entries) {
    const name = entry.name;
    const fullPath = path.join(snapshotsDir, name);

    // Clean up orphaned temporary snapshot writes left by interrupted captures.
    if (name.endsWith(".tmp")) {
      if (name === opts.activeTmpFilename || name === inFlightTmp) {
        continue;
      }
      try {
        const stat = fs.lstatSync(fullPath);
        if (stat.isFile() || stat.isSymbolicLink()) {
          fs.rmSync(fullPath, { force: true });
          prunedCount += 1;
          prunedBytes += stat.isFile() ? stat.size : 0;
        }
      } catch {
        // Best-effort cleanup.
      }
      continue;
    }

    if (!name.endsWith(".heapsnapshot")) {
      continue;
    }

    try {
      const stat = fs.lstatSync(fullPath);
      if (!stat.isFile()) {
        continue;
      }
      if (name !== opts.preserveFilename && nowMs - stat.mtimeMs > maxAgeMs) {
        fs.rmSync(fullPath, { force: true });
        prunedCount += 1;
        prunedBytes += stat.size;
        continue;
      }
      candidates.push({
        name,
        fullPath,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Ignore vanished files.
    }
  }

  const ordered = candidates.toSorted((a, b) => {
    if (opts.preserveFilename) {
      if (a.name === opts.preserveFilename) {
        return -1;
      }
      if (b.name === opts.preserveFilename) {
        return 1;
      }
    }
    return b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name);
  });

  let remainingCount = 0;
  let remainingBytes = 0;

  for (const file of ordered) {
    const isPreserved = opts.preserveFilename !== undefined && file.name === opts.preserveFilename;
    const withinCount = remainingCount < maxCount;
    const withinBudget = remainingBytes + file.sizeBytes <= maxTotalBytes;
    if (isPreserved || (withinCount && withinBudget)) {
      remainingCount += 1;
      remainingBytes += file.sizeBytes;
      continue;
    }
    try {
      fs.rmSync(file.fullPath, { force: true });
      prunedCount += 1;
      prunedBytes += file.sizeBytes;
    } catch {
      remainingCount += 1;
      remainingBytes += file.sizeBytes;
    }
  }

  return { prunedCount, prunedBytes, remainingCount, remainingBytes };
}

/**
 * Reads the current heap snapshot status (in-flight progress or the last
 * persisted completion/failure record) plus the currently retained snapshots.
 */
export function readHeapSnapshotStatus(
  opts: {
    env?: NodeJS.ProcessEnv;
    homedir?: () => string;
    now?: () => number;
  } = {},
): HeapSnapshotStatusRecord {
  const now = opts.now ?? Date.now;
  const inFlight = getInFlight();
  const verified = verifyExistingProtectedDirs(opts.env, opts.homedir);
  const snapshots = verified ? listSnapshotEntries(verified.snapshotsDir) : [];

  if (inFlight) {
    return {
      status: "in_progress",
      startedAt: new Date(inFlight.startedAtMs).toISOString(),
      elapsedMs: Math.max(0, now() - inFlight.startedAtMs),
      filename: inFlight.filename,
      retention: HEAP_SNAPSHOT_RETENTION_POLICY,
      snapshots,
    };
  }

  if (verified) {
    const statusPath = path.join(verified.snapshotsDir, HEAP_SNAPSHOT_STATUS_FILENAME);
    try {
      const stat = fs.lstatSync(statusPath);
      if (stat.isFile()) {
        const parsed = JSON.parse(fs.readFileSync(statusPath, "utf8")) as Partial<HeapSnapshotStatusRecord>;
        if (
          parsed &&
          (parsed.status === "idle" ||
            parsed.status === "in_progress" ||
            parsed.status === "completed" ||
            parsed.status === "failed")
        ) {
          // If the previous process crashed mid-capture, `latest.json` may still
          // say `in_progress` even though no capture is running now.
          const effectiveStatus = parsed.status === "in_progress" ? "failed" : parsed.status;
          const error =
            parsed.status === "in_progress"
              ? "Previous heap snapshot did not finish before the gateway restarted."
              : parsed.error;
          return {
            ...parsed,
            status: effectiveStatus,
            ...(error !== undefined ? { error } : {}),
            retention: HEAP_SNAPSHOT_RETENTION_POLICY,
            snapshots,
          };
        }
      }
    } catch {
      // Fall through to idle record if unreadable or absent.
    }
  }

  return {
    status: "idle",
    retention: HEAP_SNAPSHOT_RETENTION_POLICY,
    snapshots,
  };
}

/**
 * Captures a V8 heap snapshot into `<stateDir>/diagnostics/heapsnapshots/` with:
 * - single-flight lock (rejects concurrent retries)
 * - `0o700` directory + `0o600` file permissions, rejecting symlinks
 * - pre-write retention pruning (7-day age limit + max 2 snapshots + 2 GiB cap)
 * - fail-closed `reserveStorage` disk space admission before blocking V8
 * - atomic `.tmp` write + rename and `latest.json` status record
 * - measured wall elapsed time
 */
export async function captureHeapSnapshot(opts: CaptureHeapSnapshotOptions = {}): Promise<CaptureHeapSnapshotResult> {
  const now = opts.now ?? Date.now;
  const existing = getInFlight();
  if (existing) {
    const elapsedMs = Math.max(0, now() - existing.startedAtMs);
    return {
      ok: false,
      code: "snapshot_in_progress",
      startedAt: new Date(existing.startedAtMs).toISOString(),
      elapsedMs,
      message: `A heap snapshot is already in progress (started ${Math.round(elapsedMs / 1000)}s ago). Wait for it to finish or query with {"statusOnly":true}.`,
      retention: HEAP_SNAPSHOT_RETENTION_POLICY,
    };
  }

  const startedAtMs = now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  let filename: string;
  try {
    filename = sanitizeFilename(opts.filename, opts.filenamePrefix ?? "heap", startedAtMs);
  } catch (err) {
    return {
      ok: false,
      code: "write_failed",
      startedAt: startedAtIso,
      elapsedMs: 0,
      message: errorMessage(err, "Invalid heap snapshot filename"),
      retention: HEAP_SNAPSHOT_RETENTION_POLICY,
    };
  }

  const tmpFilename = `${filename}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  setInFlight({ startedAtMs, filename, tmpFilename });

  let snapshotsDir = "";
  let tmpPath = "";
  let reservation: { release: () => void } | undefined;

  try {
    try {
      const dirs = ensureProtectedHeapSnapshotsDir(opts.env, opts.homedir);
      snapshotsDir = dirs.snapshotsDir;
    } catch (err) {
      return {
        ok: false,
        code: "unsafe_target_dir",
        startedAt: startedAtIso,
        elapsedMs: Math.max(0, now() - startedAtMs),
        message: errorMessage(err, "Refused to write heap snapshot to unsafe directory"),
        retention: HEAP_SNAPSHOT_RETENTION_POLICY,
      };
    }

    const maxCount = opts.maxCount ?? HEAP_SNAPSHOT_MAX_COUNT;
    const maxAgeMs = opts.maxAgeMs ?? HEAP_SNAPSHOT_MAX_AGE_MS;
    const maxTotalBytes = opts.maxTotalBytes ?? HEAP_SNAPSHOT_MAX_DIR_BYTES;
    const estimatedBytes = estimateSnapshotPeakBytes(opts.estimatedBytes);

    // Prune expired snapshots, stale tmp files, and older snapshots beyond the
    // keep-before-write headroom BEFORE checking disk space so a stale capture
    // does not block a fresh one.
    const prePrune = await pruneHeapSnapshots({
      env: opts.env,
      homedir: opts.homedir,
      nowMs: startedAtMs,
      maxCount: Math.max(0, maxCount - 1),
      maxAgeMs,
      maxTotalBytes: Math.max(0, maxTotalBytes - estimatedBytes),
      activeTmpFilename: tmpFilename,
    });

    const admitted = await reserveStorage({
      demands: [
        {
          path: snapshotsDir,
          peakBytes: estimatedBytes,
          label: "gateway heap snapshot",
        },
      ],
      statfs: opts.statfs,
    });

    if (!admitted.ok) {
      const finishedAtMs = now();
      const elapsedMs = Math.max(0, finishedAtMs - startedAtMs);
      const message = `Heap snapshot refused (${admitted.reason}): ${admitted.detail}`;
      writeStatusRecordAtomic(snapshotsDir, {
        status: "failed",
        startedAt: startedAtIso,
        finishedAt: new Date(finishedAtMs).toISOString(),
        elapsedMs,
        filename,
        code: admitted.reason,
        error: message,
        retention: HEAP_SNAPSHOT_RETENTION_POLICY,
      });
      return {
        ok: false,
        code: admitted.reason,
        startedAt: startedAtIso,
        elapsedMs,
        estimatedBytes,
        message,
        retention: HEAP_SNAPSHOT_RETENTION_POLICY,
      };
    }
    reservation = admitted.reservation;

    writeStatusRecordAtomic(snapshotsDir, {
      status: "in_progress",
      startedAt: startedAtIso,
      filename,
      retention: HEAP_SNAPSHOT_RETENTION_POLICY,
    });

    tmpPath = path.join(snapshotsDir, tmpFilename);
    const finalPath = path.join(snapshotsDir, filename);

    const writeStartPerf = opts.now ? startedAtMs : performance.now();
    const writer = opts.writeSnapshot ?? ((target: string) => v8.writeHeapSnapshot(target));
    writer(tmpPath);

    chmodStrict(tmpPath, 0o600);
    const sizeBytes = fs.statSync(tmpPath).size;
    fs.renameSync(tmpPath, finalPath);
    tmpPath = "";

    const postPrune = await pruneHeapSnapshots({
      env: opts.env,
      homedir: opts.homedir,
      nowMs: now(),
      maxCount,
      maxAgeMs,
      maxTotalBytes,
      preserveFilename: filename,
    });

    const finishedAtMs = now();
    const elapsedMs = opts.now
      ? Math.max(0, Math.round(finishedAtMs - startedAtMs))
      : Math.max(0, Math.round(performance.now() - writeStartPerf));
    const finishedAtIso = new Date(finishedAtMs).toISOString();
    const sizeMB = roundMB(sizeBytes);
    const prunedCount = prePrune.prunedCount + postPrune.prunedCount;

    writeStatusRecordAtomic(snapshotsDir, {
      status: "completed",
      startedAt: startedAtIso,
      finishedAt: finishedAtIso,
      elapsedMs,
      path: finalPath,
      filename,
      sizeBytes,
      sizeMB,
      prunedCount,
      retention: HEAP_SNAPSHOT_RETENTION_POLICY,
    });

    schedulePostCaptureExpiryPrune({
      env: opts.env,
      homedir: opts.homedir,
      maxAgeMs,
      maxCount,
      maxTotalBytes,
    });

    return {
      ok: true,
      path: finalPath,
      filename,
      sizeBytes,
      sizeMB,
      elapsedMs,
      startedAt: startedAtIso,
      finishedAt: finishedAtIso,
      prunedCount,
      retention: HEAP_SNAPSHOT_RETENTION_POLICY,
    };
  } catch (err) {
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of partial snapshot file.
      }
    }
    const finishedAtMs = now();
    const elapsedMs = Math.max(0, finishedAtMs - startedAtMs);
    const message = errorMessage(err, "Failed to write heap snapshot");
    if (snapshotsDir) {
      writeStatusRecordAtomic(snapshotsDir, {
        status: "failed",
        startedAt: startedAtIso,
        finishedAt: new Date(finishedAtMs).toISOString(),
        elapsedMs,
        filename,
        code: "write_failed",
        error: message,
        retention: HEAP_SNAPSHOT_RETENTION_POLICY,
      });
    }
    return {
      ok: false,
      code: "write_failed",
      startedAt: startedAtIso,
      elapsedMs,
      message,
      retention: HEAP_SNAPSHOT_RETENTION_POLICY,
    };
  } finally {
    reservation?.release();
    setInFlight(null);
  }
}
