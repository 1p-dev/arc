import fs from "node:fs/promises";
import path from "node:path";
import { parseByteSize } from "../cli/parse-bytes.js";
import type { CronConfig } from "../config/types.cron.js";
import type { CronDeliveryStatus, CronRunStatus, CronRunTelemetry } from "./types.js";

export type CronRunLogEntry = {
  ts: number;
  jobId: string;
  action: "finished";
  status?: CronRunStatus;
  error?: string;
  summary?: string;
  delivered?: boolean;
  deliveryStatus?: CronDeliveryStatus;
  deliveryError?: string;
  sessionId?: string;
  sessionKey?: string;
  runAtMs?: number;
  durationMs?: number;
  nextRunAtMs?: number;
} & CronRunTelemetry;

export type CronRunLogSortDir = "asc" | "desc";
export type CronRunLogStatusFilter = "all" | "ok" | "error" | "skipped";

export type ReadCronRunLogPageOptions = {
  limit?: number;
  offset?: number;
  jobId?: string;
  status?: CronRunLogStatusFilter;
  statuses?: CronRunStatus[];
  deliveryStatus?: CronDeliveryStatus;
  deliveryStatuses?: CronDeliveryStatus[];
  query?: string;
  transformErrorForQuery?: (error: string | undefined) => string;
  sortDir?: CronRunLogSortDir;
};

export type CronRunLogPageResult = {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
};

type ReadCronRunLogAllPageOptions = Omit<ReadCronRunLogPageOptions, "jobId"> & {
  storePath: string;
  jobNameById?: Record<string, string>;
  jobIds?: ReadonlySet<string>;
};

function assertSafeCronRunLogJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!trimmed) {
    throw new Error("invalid cron run log job id");
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error("invalid cron run log job id");
  }
  return trimmed;
}

export function resolveCronRunLogPath(params: { storePath: string; jobId: string }) {
  const storePath = path.resolve(params.storePath);
  const dir = path.dirname(storePath);
  const runsDir = path.resolve(dir, "runs");
  const safeJobId = assertSafeCronRunLogJobId(params.jobId);
  const resolvedPath = path.resolve(runsDir, `${safeJobId}.jsonl`);
  if (!resolvedPath.startsWith(`${runsDir}${path.sep}`)) {
    throw new Error("invalid cron run log job id");
  }
  return resolvedPath;
}

const writesByPath = new Map<string, Promise<void>>();

type CachedRunLogFile = {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  ino: number;
  /** Entries in original file order. */
  entries: CronRunLogEntry[];
  /** Entries sorted descending by ts (stable relative to file order). */
  entriesDesc: CronRunLogEntry[];
  minTs: number;
  maxTs: number;
  /** Count per `${status ?? ""}\0${deliveryStatus ?? "not-requested"}` bucket. */
  bucketCounts: Map<string, number>;
  /** Distinct jobIds present in this file. */
  jobIds: Set<string>;
};

type CachedRunsDir = {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  ino: number;
  jsonlFiles: string[];
};

const MAX_CACHED_RUN_LOG_FILES = 2_048;
const RUN_LOG_STAT_CONCURRENCY = 32;
const runLogFileCache = new Map<string, CachedRunLogFile>();
const runsDirCache = new Map<string, CachedRunsDir>();

function bucketKeyFor(entry: Pick<CronRunLogEntry, "status" | "deliveryStatus">): string {
  return `${entry.status ?? ""}\0${entry.deliveryStatus ?? "not-requested"}`;
}

function buildCachedRunLogFile(
  stat: { mtimeMs: number; size: number; ctimeMs: number; ino: number },
  entries: CronRunLogEntry[],
): CachedRunLogFile {
  const entriesDesc = entries.toSorted((a, b) => b.ts - a.ts);
  const bucketCounts = new Map<string, number>();
  const jobIds = new Set<string>();
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entry.ts < minTs) {
      minTs = entry.ts;
    }
    if (entry.ts > maxTs) {
      maxTs = entry.ts;
    }
    const key = bucketKeyFor(entry);
    bucketCounts.set(key, (bucketCounts.get(key) ?? 0) + 1);
    jobIds.add(entry.jobId);
  }
  return {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    entries,
    entriesDesc,
    minTs,
    maxTs,
    bucketCounts,
    jobIds,
  };
}

function setCachedRunLogFile(resolvedPath: string, value: CachedRunLogFile): void {
  if (runLogFileCache.has(resolvedPath)) {
    runLogFileCache.delete(resolvedPath);
  } else if (runLogFileCache.size >= MAX_CACHED_RUN_LOG_FILES) {
    const oldestKey = runLogFileCache.keys().next().value;
    if (oldestKey !== undefined) {
      runLogFileCache.delete(oldestKey);
    }
  }
  runLogFileCache.set(resolvedPath, value);
}

/** Clear in-memory run-log caches (primarily for tests). */
export function clearCronRunLogCacheForTests(): void {
  runLogFileCache.clear();
  runsDirCache.clear();
}

async function setSecureFileMode(filePath: string): Promise<void> {
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

export const DEFAULT_CRON_RUN_LOG_MAX_BYTES = 2_000_000;
export const DEFAULT_CRON_RUN_LOG_KEEP_LINES = 2_000;

export function resolveCronRunLogPruneOptions(cfg?: CronConfig["runLog"]): {
  maxBytes: number;
  keepLines: number;
} {
  let maxBytes = DEFAULT_CRON_RUN_LOG_MAX_BYTES;
  if (cfg?.maxBytes !== undefined) {
    try {
      maxBytes = parseByteSize(String(cfg.maxBytes).trim(), { defaultUnit: "b" });
    } catch {
      maxBytes = DEFAULT_CRON_RUN_LOG_MAX_BYTES;
    }
  }

  let keepLines = DEFAULT_CRON_RUN_LOG_KEEP_LINES;
  if (typeof cfg?.keepLines === "number" && Number.isFinite(cfg.keepLines) && cfg.keepLines > 0) {
    keepLines = Math.floor(cfg.keepLines);
  }

  return { maxBytes, keepLines };
}

export function getPendingCronRunLogWriteCountForTests() {
  return writesByPath.size;
}

async function drainPendingWrite(filePath: string): Promise<void> {
  const resolved = path.resolve(filePath);
  const pending = writesByPath.get(resolved);
  if (pending) {
    await pending.catch(() => undefined);
  }
}

async function pruneIfNeeded(filePath: string, opts: { maxBytes: number; keepLines: number }): Promise<boolean> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat || stat.size <= opts.maxBytes) {
    return false;
  }

  const raw = await fs.readFile(filePath, "utf-8").catch(() => "");
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const kept = lines.slice(Math.max(0, lines.length - opts.keepLines));
  const { randomBytes } = await import("node:crypto");
  const tmp = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, `${kept.join("\n")}\n`, { encoding: "utf-8", mode: 0o600 });
    await setSecureFileMode(tmp);
    await fs.rename(tmp, filePath);
  } finally {
    // A failed write/rename (ENOSPC is the live case: the disk-pressure
    // self-help sweep runs exactly when the disk is full) must not leak a
    // partial .tmp — the reclaiming lever would otherwise ADD files to the
    // full disk. No-op after a successful rename.
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
  await setSecureFileMode(filePath);
  runLogFileCache.delete(path.resolve(filePath));
  return true;
}

async function enqueueRunLogWrite(filePath: string, fn: () => Promise<void>): Promise<void> {
  const resolved = path.resolve(filePath);
  const prev = writesByPath.get(resolved) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  writesByPath.set(resolved, next);
  try {
    await next;
  } finally {
    if (writesByPath.get(resolved) === next) {
      writesByPath.delete(resolved);
    }
  }
}

export async function appendCronRunLog(
  filePath: string,
  entry: CronRunLogEntry,
  opts?: { maxBytes?: number; keepLines?: number },
) {
  const resolved = path.resolve(filePath);
  await enqueueRunLogWrite(resolved, async () => {
    const runDir = path.dirname(resolved);
    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    await fs.chmod(runDir, 0o700).catch(() => undefined);
    const serialized = JSON.stringify(entry);
    await fs.appendFile(resolved, `${serialized}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
    await setSecureFileMode(resolved);
    const pruned = await pruneIfNeeded(resolved, {
      maxBytes: opts?.maxBytes ?? DEFAULT_CRON_RUN_LOG_MAX_BYTES,
      keepLines: opts?.keepLines ?? DEFAULT_CRON_RUN_LOG_KEEP_LINES,
    });
    runsDirCache.delete(runDir);
    if (pruned) {
      runLogFileCache.delete(resolved);
      return;
    }
    // Incrementally update a warm per-file cache entry so the next poll does
    // not re-read the whole JSONL file after a single append.
    const existing = runLogFileCache.get(resolved);
    if (existing) {
      const stat = await fs.stat(resolved).catch(() => null);
      const parsed = parseRunLogLine(serialized);
      if (stat && parsed) {
        existing.entries.push(parsed);
        if (existing.entriesDesc.length === 0 || parsed.ts > existing.entriesDesc[0].ts) {
          existing.entriesDesc.unshift(parsed);
        } else {
          existing.entriesDesc = existing.entries.toSorted((a, b) => b.ts - a.ts);
        }
        if (parsed.ts < existing.minTs) {
          existing.minTs = parsed.ts;
        }
        if (parsed.ts > existing.maxTs) {
          existing.maxTs = parsed.ts;
        }
        const key = bucketKeyFor(parsed);
        existing.bucketCounts.set(key, (existing.bucketCounts.get(key) ?? 0) + 1);
        existing.jobIds.add(parsed.jobId);
        existing.mtimeMs = stat.mtimeMs;
        existing.size = stat.size;
        existing.ctimeMs = stat.ctimeMs;
        existing.ino = stat.ino;
      } else {
        runLogFileCache.delete(resolved);
      }
    }
  });
}

/**
 * On-demand sweep applying the append-time size bounds to EVERY run log under
 * the store's runs dir. The append-time prune only fires when a log grows, so
 * an idle job's oversized log never shrinks without this. Used by the
 * disk-pressure self-help pass (#138 Phase 5). Each prune is serialised
 * through the same per-file write chain as appends, so a sweep cannot drop a
 * concurrent append. Per-file fail-open; returns how many files shrank.
 */
export async function pruneAllCronRunLogs(opts?: {
  storePath?: string;
  maxBytes?: number;
  keepLines?: number;
}): Promise<number> {
  const storePath = opts?.storePath ?? (await import("./store.js")).DEFAULT_CRON_STORE_PATH;
  const runsDir = path.resolve(path.dirname(path.resolve(storePath)), "runs");
  let names: string[];
  try {
    names = await fs.readdir(runsDir);
  } catch {
    return 0;
  }
  let pruned = 0;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) {
      continue;
    }
    const filePath = path.join(runsDir, name);
    try {
      const before = (await fs.stat(filePath)).size;
      await enqueueRunLogWrite(filePath, async () => {
        await pruneIfNeeded(filePath, {
          maxBytes: opts?.maxBytes ?? DEFAULT_CRON_RUN_LOG_MAX_BYTES,
          keepLines: opts?.keepLines ?? DEFAULT_CRON_RUN_LOG_KEEP_LINES,
        });
      });
      const after = await fs.stat(filePath).then((s) => s.size);
      if (after < before) {
        pruned += 1;
      }
    } catch {
      // A single unreadable log must not stop the sweep.
    }
  }
  return pruned;
}

export async function readCronRunLogEntries(
  filePath: string,
  opts?: { limit?: number; jobId?: string },
): Promise<CronRunLogEntry[]> {
  await drainPendingWrite(filePath);
  const limit = Math.max(1, Math.min(5000, Math.floor(opts?.limit ?? 200)));
  const page = await readCronRunLogEntriesPage(filePath, {
    jobId: opts?.jobId,
    limit,
    offset: 0,
    status: "all",
    sortDir: "desc",
  });
  return page.entries.toReversed();
}

function normalizeRunStatusFilter(status?: string): CronRunLogStatusFilter {
  if (status === "ok" || status === "error" || status === "skipped" || status === "all") {
    return status;
  }
  return "all";
}

function normalizeRunStatuses(opts?: {
  statuses?: CronRunStatus[];
  status?: CronRunLogStatusFilter;
}): CronRunStatus[] | null {
  if (Array.isArray(opts?.statuses) && opts.statuses.length > 0) {
    const filtered = opts.statuses.filter(
      (status): status is CronRunStatus => status === "ok" || status === "error" || status === "skipped",
    );
    if (filtered.length > 0) {
      return Array.from(new Set(filtered));
    }
  }
  const status = normalizeRunStatusFilter(opts?.status);
  if (status === "all") {
    return null;
  }
  return [status];
}

function normalizeDeliveryStatuses(opts?: {
  deliveryStatuses?: CronDeliveryStatus[];
  deliveryStatus?: CronDeliveryStatus;
}): CronDeliveryStatus[] | null {
  if (Array.isArray(opts?.deliveryStatuses) && opts.deliveryStatuses.length > 0) {
    const filtered = opts.deliveryStatuses.filter(
      (status): status is CronDeliveryStatus =>
        status === "delivered" || status === "not-delivered" || status === "unknown" || status === "not-requested",
    );
    if (filtered.length > 0) {
      return Array.from(new Set(filtered));
    }
  }
  if (
    opts?.deliveryStatus === "delivered" ||
    opts?.deliveryStatus === "not-delivered" ||
    opts?.deliveryStatus === "unknown" ||
    opts?.deliveryStatus === "not-requested"
  ) {
    return [opts.deliveryStatus];
  }
  return null;
}

function parseRunLogLine(line: string, jobId?: string): CronRunLogEntry | null {
  try {
    const obj = JSON.parse(line) as Partial<CronRunLogEntry> | null;
    if (!obj || typeof obj !== "object") {
      return null;
    }
    if (obj.action !== "finished") {
      return null;
    }
    if (typeof obj.jobId !== "string" || obj.jobId.trim().length === 0) {
      return null;
    }
    if (typeof obj.ts !== "number" || !Number.isFinite(obj.ts)) {
      return null;
    }
    if (jobId && obj.jobId !== jobId) {
      return null;
    }
    const usage = obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : undefined;
    const entry: CronRunLogEntry = {
      ts: obj.ts,
      jobId: obj.jobId,
      action: "finished",
      status: obj.status,
      error: obj.error,
      summary: obj.summary,
      runAtMs: obj.runAtMs,
      durationMs: obj.durationMs,
      nextRunAtMs: obj.nextRunAtMs,
      model: typeof obj.model === "string" && obj.model.trim() ? obj.model : undefined,
      provider: typeof obj.provider === "string" && obj.provider.trim() ? obj.provider : undefined,
      usage: usage
        ? {
            input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
            output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
            total_tokens: typeof usage.total_tokens === "number" ? usage.total_tokens : undefined,
            cache_read_tokens: typeof usage.cache_read_tokens === "number" ? usage.cache_read_tokens : undefined,
            cache_write_tokens: typeof usage.cache_write_tokens === "number" ? usage.cache_write_tokens : undefined,
          }
        : undefined,
    };
    if (typeof obj.delivered === "boolean") {
      entry.delivered = obj.delivered;
    }
    if (
      obj.deliveryStatus === "delivered" ||
      obj.deliveryStatus === "not-delivered" ||
      obj.deliveryStatus === "unknown" ||
      obj.deliveryStatus === "not-requested"
    ) {
      entry.deliveryStatus = obj.deliveryStatus;
    }
    if (typeof obj.modelNotice === "string") {
      entry.modelNotice = obj.modelNotice;
    }
    if (typeof obj.deliveryError === "string") {
      entry.deliveryError = obj.deliveryError;
    }
    if (typeof obj.sessionId === "string" && obj.sessionId.trim().length > 0) {
      entry.sessionId = obj.sessionId;
    }
    if (typeof obj.sessionKey === "string" && obj.sessionKey.trim().length > 0) {
      entry.sessionKey = obj.sessionKey;
    }
    return entry;
  } catch {
    // ignore invalid lines
    return null;
  }
}

function parseAllRunLogEntries(raw: string, opts?: { jobId?: string }): CronRunLogEntry[] {
  const jobId = opts?.jobId?.trim() || undefined;
  if (!raw.trim()) {
    return [];
  }
  const parsed: CronRunLogEntry[] = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }
    const entry = parseRunLogLine(line, jobId);
    if (entry) {
      parsed.push(entry);
    }
  }
  return parsed;
}

function matchesStatusAndDelivery(
  entry: Pick<CronRunLogEntry, "status" | "deliveryStatus">,
  statuses: CronRunStatus[] | null,
  deliveryStatuses: CronDeliveryStatus[] | null,
): boolean {
  if (statuses && (!entry.status || !statuses.includes(entry.status))) {
    return false;
  }
  if (deliveryStatuses) {
    const deliveryStatus = entry.deliveryStatus ?? "not-requested";
    if (!deliveryStatuses.includes(deliveryStatus)) {
      return false;
    }
  }
  return true;
}

function countMatchingInCachedFile(
  cached: CachedRunLogFile,
  statuses: CronRunStatus[] | null,
  deliveryStatuses: CronDeliveryStatus[] | null,
): number {
  if (!statuses && !deliveryStatuses) {
    return cached.entries.length;
  }
  let total = 0;
  for (const [key, count] of cached.bucketCounts) {
    const sep = key.indexOf("\0");
    const status = sep > 0 ? (key.slice(0, sep) as CronRunStatus) : undefined;
    const deliveryStatus = key.slice(sep + 1) as CronDeliveryStatus;
    if (matchesStatusAndDelivery({ status, deliveryStatus }, statuses, deliveryStatuses)) {
      total += count;
    }
  }
  return total;
}

async function readCachedRunLogFile(filePath: string): Promise<CachedRunLogFile | null> {
  const resolved = path.resolve(filePath);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat) {
    runLogFileCache.delete(resolved);
    return null;
  }
  const cached = runLogFileCache.get(resolved);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  ) {
    return cached;
  }
  const raw = await fs.readFile(resolved, "utf-8").catch(() => "");
  const entries = parseAllRunLogEntries(raw);
  const next = buildCachedRunLogFile(stat, entries);
  setCachedRunLogFile(resolved, next);
  return next;
}

async function listRunsDirJsonlFiles(runsDir: string): Promise<string[]> {
  const dirStat = await fs.stat(runsDir).catch(() => null);
  if (!dirStat) {
    runsDirCache.delete(runsDir);
    return [];
  }
  const cached = runsDirCache.get(runsDir);
  if (
    cached &&
    cached.mtimeMs === dirStat.mtimeMs &&
    cached.size === dirStat.size &&
    cached.ctimeMs === dirStat.ctimeMs &&
    cached.ino === dirStat.ino
  ) {
    return cached.jsonlFiles;
  }
  const files = await fs.readdir(runsDir, { withFileTypes: true }).catch(() => []);
  const jsonlFiles = files
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => path.join(runsDir, entry.name));
  runsDirCache.set(runsDir, {
    mtimeMs: dirStat.mtimeMs,
    size: dirStat.size,
    ctimeMs: dirStat.ctimeMs,
    ino: dirStat.ino,
    jsonlFiles,
  });
  return jsonlFiles;
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

function kWayMergeRunLogFiles(params: {
  files: readonly { file: CachedRunLogFile; order: number }[];
  sortDir: CronRunLogSortDir;
  statuses: CronRunStatus[] | null;
  deliveryStatuses: CronDeliveryStatus[] | null;
  offset: number;
  limit: number;
}): CronRunLogEntry[] {
  const { files, sortDir, statuses, deliveryStatuses, offset, limit } = params;
  const need = offset + limit;
  if (need <= 0 || files.length === 0) {
    return [];
  }
  const desc = sortDir === "desc";
  const ordered = files.toSorted((a, b) => {
    const primary = desc ? b.file.maxTs - a.file.maxTs : a.file.minTs - b.file.minTs;
    return primary !== 0 ? primary : a.order - b.order;
  });

  type Cursor = {
    list: readonly CronRunLogEntry[];
    idx: number;
    order: number;
  };

  const findNextMatching = (list: readonly CronRunLogEntry[], start: number): number => {
    for (let i = start; i < list.length; i++) {
      if (matchesStatusAndDelivery(list[i], statuses, deliveryStatuses)) {
        return i;
      }
    }
    return -1;
  };

  const openCursor = (entry: { file: CachedRunLogFile; order: number }): Cursor | null => {
    const list = desc ? entry.file.entriesDesc : entry.file.entries.toSorted((a, b) => a.ts - b.ts);
    const first = findNextMatching(list, 0);
    return first >= 0 ? { list, idx: first, order: entry.order } : null;
  };

  const active: Cursor[] = [];
  let nextFileIdx = 0;
  const page: CronRunLogEntry[] = [];
  let emitted = 0;

  while (emitted < need) {
    // Open any next file whose extreme timestamp could beat (or tie) the best active cursor.
    let bestActiveTs = desc ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    for (const c of active) {
      const ts = c.list[c.idx].ts;
      if (desc ? ts > bestActiveTs : ts < bestActiveTs) {
        bestActiveTs = ts;
      }
    }
    while (nextFileIdx < ordered.length) {
      const candidate = ordered[nextFileIdx];
      const extreme = desc ? candidate.file.maxTs : candidate.file.minTs;
      if (active.length > 0 && (desc ? extreme < bestActiveTs : extreme > bestActiveTs)) {
        break;
      }
      nextFileIdx += 1;
      const cursor = openCursor(candidate);
      if (cursor) {
        active.push(cursor);
        const ts = cursor.list[cursor.idx].ts;
        if (desc ? ts > bestActiveTs : ts < bestActiveTs) {
          bestActiveTs = ts;
        }
      }
    }
    if (active.length === 0) {
      break;
    }

    // Select winning cursor: highest ts for desc (lowest for asc), tie-break by original file order.
    let bestPos = 0;
    for (let i = 1; i < active.length; i++) {
      const cur = active[i];
      const best = active[bestPos];
      const curTs = cur.list[cur.idx].ts;
      const bestTs = best.list[best.idx].ts;
      if ((desc ? curTs > bestTs : curTs < bestTs) || (curTs === bestTs && cur.order < best.order)) {
        bestPos = i;
      }
    }

    const winner = active[bestPos];
    if (emitted >= offset) {
      page.push({ ...winner.list[winner.idx] });
    }
    emitted += 1;

    const nextIdx = findNextMatching(winner.list, winner.idx + 1);
    if (nextIdx >= 0) {
      winner.idx = nextIdx;
    } else {
      active.splice(bestPos, 1);
    }
  }

  return page;
}

function filterRunLogEntries(
  entries: CronRunLogEntry[],
  opts: {
    statuses: CronRunStatus[] | null;
    deliveryStatuses: CronDeliveryStatus[] | null;
    query: string;
    queryTextForEntry: (entry: CronRunLogEntry) => string;
  },
): CronRunLogEntry[] {
  return entries.filter((entry) => {
    if (opts.statuses && (!entry.status || !opts.statuses.includes(entry.status))) {
      return false;
    }
    if (opts.deliveryStatuses) {
      const deliveryStatus = entry.deliveryStatus ?? "not-requested";
      if (!opts.deliveryStatuses.includes(deliveryStatus)) {
        return false;
      }
    }
    if (!opts.query) {
      return true;
    }
    return opts.queryTextForEntry(entry).toLowerCase().includes(opts.query);
  });
}

export async function readCronRunLogEntriesPage(
  filePath: string,
  opts?: ReadCronRunLogPageOptions,
): Promise<CronRunLogPageResult> {
  await drainPendingWrite(filePath);
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
  const statuses = normalizeRunStatuses(opts);
  const deliveryStatuses = normalizeDeliveryStatuses(opts);
  const query = opts?.query?.trim().toLowerCase() ?? "";
  const sortDir: CronRunLogSortDir = opts?.sortDir === "asc" ? "asc" : "desc";
  const jobId = opts?.jobId?.trim() || undefined;
  const cached = await readCachedRunLogFile(filePath);
  if (!cached || cached.entries.length === 0) {
    return {
      entries: [],
      total: 0,
      offset: 0,
      limit,
      hasMore: false,
      nextOffset: null,
    };
  }
  const all = jobId ? cached.entries.filter((entry) => entry.jobId === jobId) : cached.entries;
  const filtered = filterRunLogEntries(all, {
    statuses,
    deliveryStatuses,
    query,
    queryTextForEntry: (entry) => {
      const errorText = opts?.transformErrorForQuery ? opts.transformErrorForQuery(entry.error) : (entry.error ?? "");
      return [entry.summary ?? "", errorText, entry.jobId].join(" ");
    },
  });
  const sorted =
    sortDir === "asc" ? filtered.toSorted((a, b) => a.ts - b.ts) : filtered.toSorted((a, b) => b.ts - a.ts);
  const total = sorted.length;
  const offset = Math.max(0, Math.min(total, Math.floor(opts?.offset ?? 0)));
  const entries = sorted.slice(offset, offset + limit).map((entry) => ({ ...entry }));
  const nextOffset = offset + entries.length;
  return {
    entries,
    total,
    offset,
    limit,
    hasMore: nextOffset < total,
    nextOffset: nextOffset < total ? nextOffset : null,
  };
}

export async function readCronRunLogEntriesPageAll(opts: ReadCronRunLogAllPageOptions): Promise<CronRunLogPageResult> {
  const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
  const statuses = normalizeRunStatuses(opts);
  const deliveryStatuses = normalizeDeliveryStatuses(opts);
  const query = opts.query?.trim().toLowerCase() ?? "";
  const sortDir: CronRunLogSortDir = opts.sortDir === "asc" ? "asc" : "desc";
  const runsDir = path.resolve(path.dirname(path.resolve(opts.storePath)), "runs");
  const jsonlFiles = await listRunsDirJsonlFiles(runsDir);
  if (jsonlFiles.length === 0) {
    return {
      entries: [],
      total: 0,
      offset: 0,
      limit,
      hasMore: false,
      nextOffset: null,
    };
  }
  const pendingWrites = jsonlFiles.filter((f) => writesByPath.has(path.resolve(f)));
  if (pendingWrites.length > 0) {
    await Promise.all(pendingWrites.map((f) => drainPendingWrite(f)));
  }

  const loadedFiles = await mapWithConcurrency(jsonlFiles, RUN_LOG_STAT_CONCURRENCY, (filePath) =>
    readCachedRunLogFile(filePath),
  );

  let canUseFastMerge = !query;
  const candidateFiles: Array<{ file: CachedRunLogFile; order: number }> = [];
  for (let i = 0; i < loadedFiles.length; i++) {
    const file = loadedFiles[i];
    if (!file || file.entries.length === 0) {
      continue;
    }
    if (opts.jobIds) {
      let hasIncluded = false;
      let hasExcluded = false;
      for (const id of file.jobIds) {
        if (opts.jobIds.has(id)) {
          hasIncluded = true;
        } else {
          hasExcluded = true;
        }
      }
      if (!hasIncluded) {
        continue;
      }
      if (hasExcluded) {
        canUseFastMerge = false;
      }
    }
    candidateFiles.push({ file, order: i });
  }

  let total = 0;
  let offset = 0;
  let entries: CronRunLogEntry[];

  if (canUseFastMerge) {
    const matchingFiles: Array<{ file: CachedRunLogFile; order: number }> = [];
    for (const candidate of candidateFiles) {
      const count = countMatchingInCachedFile(candidate.file, statuses, deliveryStatuses);
      if (count > 0) {
        total += count;
        matchingFiles.push(candidate);
      }
    }
    offset = Math.max(0, Math.min(total, Math.floor(opts.offset ?? 0)));
    entries = kWayMergeRunLogFiles({
      files: matchingFiles,
      sortDir,
      statuses,
      deliveryStatuses,
      offset,
      limit,
    });
  } else {
    const all: CronRunLogEntry[] = [];
    for (const { file } of candidateFiles) {
      for (const entry of file.entries) {
        if (!opts.jobIds || opts.jobIds.has(entry.jobId)) {
          all.push(entry);
        }
      }
    }
    const filtered = filterRunLogEntries(all, {
      statuses,
      deliveryStatuses,
      query,
      queryTextForEntry: (entry) => {
        const jobName = opts.jobNameById?.[entry.jobId] ?? "";
        const errorText = opts.transformErrorForQuery ? opts.transformErrorForQuery(entry.error) : (entry.error ?? "");
        return [entry.summary ?? "", errorText, entry.jobId, jobName].join(" ");
      },
    });
    const sorted =
      sortDir === "asc" ? filtered.toSorted((a, b) => a.ts - b.ts) : filtered.toSorted((a, b) => b.ts - a.ts);
    total = sorted.length;
    offset = Math.max(0, Math.min(total, Math.floor(opts.offset ?? 0)));
    entries = sorted.slice(offset, offset + limit).map((entry) => ({ ...entry }));
  }

  if (opts.jobNameById) {
    for (const entry of entries) {
      const jobName = opts.jobNameById[entry.jobId];
      if (jobName) {
        (entry as CronRunLogEntry & { jobName?: string }).jobName = jobName;
      }
    }
  }
  const nextOffset = offset + entries.length;
  return {
    entries,
    total,
    offset,
    limit,
    hasMore: nextOffset < total,
    nextOffset: nextOffset < total ? nextOffset : null,
  };
}
