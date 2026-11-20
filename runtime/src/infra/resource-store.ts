import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { PRESSURE_LEVELS, type PressureState } from "./resource-pressure.js";

const log = createSubsystemLogger("resource-monitor");

/**
 * History store for the resource monitor (#138): time-series samples of the
 * container envelope plus a small event log (pressure transitions, boots,
 * governor actions), backing the `system.resources.history|events` RPCs and
 * the Manage -> System graphs.
 *
 * SQLite via node:sqlite, file `<state>/resource-monitor/history.db`, the
 * runtime process is the single writer. Raw samples roll up to 1-minute and
 * 10-minute buckets so 30 days of history stays under a few thousand rows.
 *
 * Deliberately fail-open (same discipline as the routing store): if SQLite is
 * unavailable, writes are dropped with a warning and reads behave as empty --
 * monitoring degrades, the runtime never crash-loops over history data.
 */

const SCHEMA_VERSION = 2;

/** `resolution` column: seconds per bucket. 0 = raw samples at the live interval. */
export const RESOLUTION_RAW = 0;
export const RESOLUTION_MINUTE = 60;
export const RESOLUTION_TEN_MINUTES = 600;

export interface ResourceSampleRow {
  atMs: number;
  /** Working-set bytes (the OOM-relevant figure). */
  memUsedBytes: number | null;
  memPeakBytes: number | null;
  memLimitBytes: number | null;
  /**
   * The effective ceiling the fraction was measured against (#195 follow-up):
   * the cgroup limit wherever the node can honour it, lower where it cannot.
   * Null on rows written before it existed, which means "not recorded".
   */
  memCeilingBytes?: number | null;
  cpuPercent: number | null;
  cpuThrottledPercent: number | null;
  activeTasks: number | null;
  queuedTasks: number | null;
  processCount: number | null;
  stateLevel: number;
}

export interface ResourceEventRow {
  id: number;
  atMs: number;
  kind: string;
  detail: Record<string, unknown> | null;
}

export interface ResourceRetention {
  rawHours: number;
  minuteHours: number;
  tenMinuteDays: number;
}

export const DEFAULT_RESOURCE_RETENTION: ResourceRetention = {
  rawHours: 2,
  minuteHours: 48,
  tenMinuteDays: 30,
};

export function pressureStateLevel(state: PressureState): number {
  return Math.max(0, PRESSURE_LEVELS.indexOf(state));
}

export function pressureStateForLevel(level: number): PressureState {
  return PRESSURE_LEVELS[Math.min(Math.max(level, 0), PRESSURE_LEVELS.length - 1)];
}

type StoreState = {
  db: DatabaseSync;
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

let state: StoreState | null = null;
let openFailed = false;
let dbPathOverride: string | null = null;

/** Test hook: point the store at a temp file (null = default state dir). */
export function setResourceDbPathForTests(p: string | null): void {
  closeResourceStore();
  dbPathOverride = p;
  openFailed = false;
}

/** Test hook: the store's open connection, to read its pragmas (null when it cannot open). */
export function resourceStoreConnectionForTests(): DatabaseSync | null {
  return open()?.db ?? null;
}

export function closeResourceStore(): void {
  try {
    state?.db.close();
  } catch {
    // already closed
  }
  state = null;
}

function resourceDbPath(): string {
  if (dbPathOverride) {
    return dbPathOverride;
  }
  // Hermetic tests must never touch a developer's real history db.
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "resource-monitor", "history.db");
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resource_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS resource_samples (
      resolution INTEGER NOT NULL,
      ts INTEGER NOT NULL,
      mem_used INTEGER,
      mem_peak INTEGER,
      mem_limit INTEGER,
      mem_ceiling INTEGER,
      cpu_pct REAL,
      cpu_throttled_pct REAL,
      active_tasks INTEGER,
      queued_tasks INTEGER,
      proc_count INTEGER,
      state_level INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (resolution, ts)
    );
    CREATE TABLE IF NOT EXISTS resource_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      detail_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_resource_events_ts ON resource_events(ts);
  `);
  const row = db.prepare(`SELECT value_json FROM resource_settings WHERE key = 'schema_version'`).get() as
    | { value_json: string }
    | undefined;
  const current = row ? Number(JSON.parse(row.value_json)) : 0;
  if (current < 2) {
    // The effective ceiling, additive. A database created before this release
    // has the table without it; one created after has it already, so ask
    // SQLite rather than guessing from the version alone.
    const columns = db.prepare(`PRAGMA table_info(resource_samples)`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "mem_ceiling")) {
      db.exec(`ALTER TABLE resource_samples ADD COLUMN mem_ceiling INTEGER`);
    }
  }
  if (current < SCHEMA_VERSION) {
    // Forward-only migrations land here as `if (current < N) { ... }` blocks.
    db.prepare(
      `INSERT INTO resource_settings (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(JSON.stringify(SCHEMA_VERSION));
  }
}

function open(): StoreState | null {
  if (state) {
    return state;
  }
  if (openFailed) {
    return null;
  }
  try {
    const sqlite = requireNodeSqlite();
    const file = resourceDbPath();
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const db = new sqlite.DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL;");
    // As 1p.db and journal.db: in WAL mode NORMAL cannot corrupt the file, and
    // a sample's commit no longer waits on an fsync on the event loop. With
    // FULL, the resource-sample timer synced the disk several times a minute,
    // and on a loaded mai it was the busiest section in 19 event-loop stalls
    // in an hour (2026-11-20). A power cut may lose the last few samples.
    db.exec("PRAGMA synchronous = NORMAL;");
    migrate(db);
    state = { db, statements: new Map() };
    return state;
  } catch (err) {
    openFailed = true;
    log.warn(`resource store unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function stmt(s: StoreState, sql: string): ReturnType<DatabaseSync["prepare"]> {
  let prepared = s.statements.get(sql);
  if (!prepared) {
    prepared = s.db.prepare(sql);
    s.statements.set(sql, prepared);
  }
  return prepared;
}

// ── Writes ───────────────────────────────────────────────────────────────────

// Writes must NEVER throw into the caller: they run inside the monitor's tick,
// BEFORE alert emission, and the likeliest write failure (SQLITE_FULL — the
// history db lives on the very state-dir mount Phase 5 watches) coincides with
// exactly the incident being alerted on. A throwing write would swallow the
// alert and, after five ticks, disable the whole monitor. Rate-limit the warn
// so a full disk does not also flood the log every 10s.

let lastWriteWarnMs = 0;

function warnWriteFailure(what: string, err: unknown): void {
  const now = Date.now();
  if (now - lastWriteWarnMs < 60_000) {
    return;
  }
  lastWriteWarnMs = now;
  log.warn(`resource store ${what} failed (dropped): ${String(err)}`);
}

export function recordResourceSample(sample: ResourceSampleRow): void {
  const s = open();
  if (!s) {
    return;
  }
  try {
    stmt(
      s,
      `INSERT OR REPLACE INTO resource_samples
         (resolution, ts, mem_used, mem_peak, mem_limit, mem_ceiling, cpu_pct, cpu_throttled_pct,
          active_tasks, queued_tasks, proc_count, state_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      RESOLUTION_RAW,
      sample.atMs,
      sample.memUsedBytes,
      sample.memPeakBytes ?? sample.memUsedBytes,
      sample.memLimitBytes,
      sample.memCeilingBytes ?? null,
      sample.cpuPercent,
      sample.cpuThrottledPercent,
      sample.activeTasks,
      sample.queuedTasks,
      sample.processCount,
      sample.stateLevel,
    );
  } catch (err) {
    warnWriteFailure("sample write", err);
  }
}

export function recordResourceEvent(kind: string, detail?: Record<string, unknown>): void {
  const s = open();
  if (!s) {
    return;
  }
  try {
    stmt(s, `INSERT INTO resource_events (ts, kind, detail_json) VALUES (?, ?, ?)`).run(
      Date.now(),
      kind,
      detail ? JSON.stringify(detail) : null,
    );
  } catch (err) {
    warnWriteFailure(`event write (${kind})`, err);
  }
}

// ── Reads ────────────────────────────────────────────────────────────────────

export function queryResourceSamples(params: {
  fromMs: number;
  toMs: number;
  resolution: number;
  limit?: number;
}): ResourceSampleRow[] {
  const s = open();
  if (!s) {
    return [];
  }
  const limit = Math.min(Math.max(params.limit ?? 5000, 1), 20000);
  const rows = stmt(
    s,
    `SELECT ts, mem_used, mem_peak, mem_limit, mem_ceiling, cpu_pct, cpu_throttled_pct,
            active_tasks, queued_tasks, proc_count, state_level
     FROM resource_samples
     WHERE resolution = ? AND ts >= ? AND ts <= ?
     ORDER BY ts ASC LIMIT ?`,
  ).all(params.resolution, params.fromMs, params.toMs, limit) as Array<{
    ts: number;
    mem_used: number | null;
    mem_peak: number | null;
    mem_limit: number | null;
    mem_ceiling: number | null;
    cpu_pct: number | null;
    cpu_throttled_pct: number | null;
    active_tasks: number | null;
    queued_tasks: number | null;
    proc_count: number | null;
    state_level: number;
  }>;
  return rows.map((r) => ({
    atMs: r.ts,
    memUsedBytes: r.mem_used,
    memPeakBytes: r.mem_peak,
    memLimitBytes: r.mem_limit,
    memCeilingBytes: r.mem_ceiling,
    cpuPercent: r.cpu_pct,
    cpuThrottledPercent: r.cpu_throttled_pct,
    activeTasks: r.active_tasks,
    queuedTasks: r.queued_tasks,
    processCount: r.proc_count,
    stateLevel: r.state_level,
  }));
}

export function queryResourceEvents(params: { fromMs: number; toMs: number; limit?: number }): ResourceEventRow[] {
  const s = open();
  if (!s) {
    return [];
  }
  const limit = Math.min(Math.max(params.limit ?? 500, 1), 2000);
  const rows = stmt(
    s,
    `SELECT id, ts, kind, detail_json FROM resource_events
     WHERE ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT ?`,
  ).all(params.fromMs, params.toMs, limit) as Array<{
    id: number;
    ts: number;
    kind: string;
    detail_json: string | null;
  }>;
  return rows.map((r) => {
    let detail: Record<string, unknown> | null = null;
    if (r.detail_json) {
      try {
        detail = JSON.parse(r.detail_json) as Record<string, unknown>;
      } catch {
        detail = null;
      }
    }
    return { id: r.id, atMs: r.ts, kind: r.kind, detail };
  });
}

// ── Rollup + retention ──────────────────────────────────────────────────────

function readWatermark(s: StoreState, key: string): number {
  const row = stmt(s, `SELECT value_json FROM resource_settings WHERE key = ?`).get(key) as
    | { value_json: string }
    | undefined;
  if (!row) {
    return 0;
  }
  const value = Number(JSON.parse(row.value_json));
  return Number.isFinite(value) ? value : 0;
}

function writeWatermark(s: StoreState, key: string, value: number): void {
  stmt(
    s,
    `INSERT INTO resource_settings (key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(key, JSON.stringify(value));
}

function rollupInto(s: StoreState, sourceResolution: number, targetResolution: number, nowMs: number): number {
  const bucketMs = targetResolution * 1000;
  const watermarkKey = `rollup_${targetResolution}`;
  const from = readWatermark(s, watermarkKey);
  // Only complete buckets: everything before the bucket containing "now".
  const cutoff = Math.floor(nowMs / bucketMs) * bucketMs;
  if (cutoff <= from) {
    return 0;
  }
  // bucketMs/targetResolution are internal constants, inlined so the bucket
  // math stays SQLite integer division (bound number params degrade to REAL,
  // which would keep every row in its own "bucket").
  //
  // MIN for the ceiling where the limit takes MAX: a bucket's honest envelope
  // is the tightest it got, and that is what MAX(mem_peak) has to be read
  // against.
  const result = stmt(
    s,
    `INSERT OR REPLACE INTO resource_samples
       (resolution, ts, mem_used, mem_peak, mem_limit, mem_ceiling, cpu_pct, cpu_throttled_pct,
        active_tasks, queued_tasks, proc_count, state_level)
     SELECT ${targetResolution}, (ts / ${bucketMs}) * ${bucketMs},
            CAST(AVG(mem_used) AS INTEGER), MAX(mem_peak), MAX(mem_limit),
            MIN(mem_ceiling),
            AVG(cpu_pct), AVG(cpu_throttled_pct),
            MAX(active_tasks), MAX(queued_tasks), MAX(proc_count), MAX(state_level)
     FROM resource_samples
     WHERE resolution = ? AND ts >= ? AND ts < ?
     GROUP BY ts / ${bucketMs}`,
  ).run(sourceResolution, from, cutoff);
  writeWatermark(s, watermarkKey, cutoff);
  return Number(result.changes ?? 0);
}

/**
 * Roll raw samples into minute/ten-minute buckets and enforce retention.
 * Called from the monitor's periodic maintenance pass (not per sample).
 */
export function maintainResourceStore(params?: { nowMs?: number; retention?: Partial<ResourceRetention> }): {
  rolledMinute: number;
  rolledTenMinute: number;
  pruned: number;
} {
  const s = open();
  if (!s) {
    return { rolledMinute: 0, rolledTenMinute: 0, pruned: 0 };
  }
  const nowMs = params?.nowMs ?? Date.now();
  const retention = { ...DEFAULT_RESOURCE_RETENTION, ...params?.retention };

  // Same never-throw contract as the writes: this runs both in the tick and
  // as a disk self-help lever, where SQLITE_FULL is a live possibility (even
  // a DELETE can fail there — it needs journal space). Each stage is guarded
  // so a failing rollup still lets retention and the WAL truncate run.
  let rolledMinute = 0;
  let rolledTenMinute = 0;
  let pruned = 0;
  try {
    rolledMinute = rollupInto(s, RESOLUTION_RAW, RESOLUTION_MINUTE, nowMs);
    rolledTenMinute = rollupInto(s, RESOLUTION_MINUTE, RESOLUTION_TEN_MINUTES, nowMs);
  } catch (err) {
    warnWriteFailure("rollup", err);
  }
  try {
    const hour = 60 * 60 * 1000;
    const cutoffs: Array<[number, number]> = [
      [RESOLUTION_RAW, nowMs - retention.rawHours * hour],
      [RESOLUTION_MINUTE, nowMs - retention.minuteHours * hour],
      [RESOLUTION_TEN_MINUTES, nowMs - retention.tenMinuteDays * 24 * hour],
    ];
    for (const [resolution, cutoff] of cutoffs) {
      const result = stmt(s, `DELETE FROM resource_samples WHERE resolution = ? AND ts < ?`).run(resolution, cutoff);
      pruned += Number(result.changes ?? 0);
    }
    // Events share the longest retention window.
    const eventsCutoff = nowMs - retention.tenMinuteDays * 24 * hour;
    const eventsResult = stmt(s, `DELETE FROM resource_events WHERE ts < ?`).run(eventsCutoff);
    pruned += Number(eventsResult.changes ?? 0);
  } catch (err) {
    warnWriteFailure("retention prune", err);
  }

  try {
    s.db.exec("PRAGMA optimize;");
    s.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // checkpoint contention is harmless; the next pass retries
  }
  return { rolledMinute, rolledTenMinute, pruned };
}
