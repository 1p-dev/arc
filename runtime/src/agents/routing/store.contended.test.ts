import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import {
  holdWriteLockFromAnotherProcess,
  reportMeasurement,
  type WriteLockHolder,
} from "../../player-one-db/contended-write.test-helpers.js";
import {
  closeRoutingStore,
  deleteSessionRoutingRows,
  getSessionRoute,
  maintainRoutingStore,
  maintainRoutingStoreAsync,
  ROUTING_DB_BUSY_TIMEOUT_MS,
  setRoutingDbPathForTests,
  setSessionRoute,
} from "./store.js";

/**
 * `routing.db` is the store this lane could PROVE cross-process contention on
 * rather than infer it.
 *
 * Traced with a `node:sqlite` interposer loaded into the CLI with `--require`,
 * a plain `1p models list` opens `<state>/routing.db` read-write and runs
 * `INSERT INTO routing_settings`. So the competing writer here is not a
 * hypothetical: it is the command an operator or an agent runs, against a
 * running gateway, on the same file. The store's own comment at `open()` said
 * as much when the pragma was added (#563) -- "a CLI command against a running
 * runtime" -- and the pragma is what turns that moment into a stopped process.
 *
 * The lock is taken from a SEPARATE PROCESS because these writes are
 * synchronous: a second connection in this process could never release its
 * lock while the thread sat inside the wait.
 */

// Longer than `MAX_SLICE_ELU_BACKSTOP_MS` so a synchronous SQLite `busy_timeout`
// sleep across the full lock still trips the ELU backstop, while staying well
// below `ROUTING_DB_BUSY_TIMEOUT_MS` (5 000 ms) so neither CONTROL nor
// cooperative waits time out under shared box load.
const HOLD_MS = 2_500;
const PROBE_INTERVAL_MS = 25;

// Per-slice thread-CPU ceiling: each cooperative retry attempt takes < 1 ms of
// thread CPU, whereas a synchronous CPU spin burns >= 200 ms in one slice.
// `process.threadCpuUsage()` ignores OS preemption under shared runner-host load.
const MAX_SLICE_CPU_MS = 200;

// Generous active event-loop utilization backstop (matching #1356 and #1384):
// catches sleeping synchronous holds (SQLite `busy_timeout`, `Atomics.wait`)
// that thread CPU does not count, while leaving wide headroom for CFS
// throttling mid-callback on loaded build boxes (replacing the 400 ms limit
// that flaked at 678 ms under box load).
const MAX_SLICE_ELU_BACKSTOP_MS = 2_000;

// Minimum independent 25 ms timer ticks observed while a contended async write
// waits out `HOLD_MS`: a cooperative wait yields repeatedly and runs dozens of
// ticks, while a synchronous lock hold before yielding gets 0 ticks.
const MIN_COOPERATIVE_TICKS = 3;

type LoopCooperationMeasurement<T> = {
  result: T;
  spentMs: number;
  maxSliceCpuMs: number;
  maxSliceEluMs: number;
  ticks: number;
};

/**
 * Measures event-loop cooperation during a routing-store operation without a
 * tight wall-clock / ELU ceiling that flakes under shared runner-host load:
 * - `maxSliceCpuMs`: worst thread CPU (user + system) burned between 25 ms
 *   ticks (or over the whole call if none ran); immune to OS descheduling.
 * - `maxSliceEluMs`: worst active `performance.eventLoopUtilization()` delta
 *   between samples; catches sleeping waits (SQLite `busy_timeout`,
 *   `Atomics.wait`) that thread CPU misses.
 * - `ticks`: independent 25 ms interval callbacks that ran while `work` was
 *   in flight; cleared immediately on resolution so post-call sleeps are never
 *   counted as cooperation.
 */
async function measureLoopCooperation<T>(work: () => T | Promise<T>): Promise<LoopCooperationMeasurement<T>> {
  let lastCpu = process.threadCpuUsage();
  let lastElu = performance.eventLoopUtilization();
  let maxSliceCpuMs = 0;
  let maxSliceEluMs = 0;
  let ticks = 0;

  const sample = () => {
    const cpu = process.threadCpuUsage();
    const cpuMs = (cpu.user - lastCpu.user + (cpu.system - lastCpu.system)) / 1_000;
    lastCpu = cpu;
    if (cpuMs > maxSliceCpuMs) {
      maxSliceCpuMs = cpuMs;
    }

    const elu = performance.eventLoopUtilization();
    const eluMs = performance.eventLoopUtilization(elu, lastElu).active;
    lastElu = elu;
    if (eluMs > maxSliceEluMs) {
      maxSliceEluMs = eluMs;
    }
  };

  const interval = setInterval(() => {
    sample();
    ticks += 1;
  }, PROBE_INTERVAL_MS);

  const started = Date.now();
  try {
    const result = await work();
    const spentMs = Date.now() - started;
    sample();
    return { result, spentMs, maxSliceCpuMs, maxSliceEluMs, ticks };
  } finally {
    clearInterval(interval);
  }
}

describe("routing.db writes under cross-process contention", () => {
  let root: string;
  let dbFile: string;
  let holder: WriteLockHolder | null = null;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-contended-"));
    dbFile = path.join(root, "routing.db");
    setRoutingDbPathForTests(dbFile);
    // Open and migrate before the holder exists: the first open is itself a
    // series of writes, and this measures the steady-state statement.
    await setSessionRoute("agent:main:warmup", { list: "fast" });
  });

  afterEach(() => {
    holder?.stop();
    holder = null;
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("CONTROL: the same statement on the pragma stops the loop", { timeout: 60_000 }, async () => {
    // The instrument, proved able to fail: what `routing.session.set` did on
    // every call before this lane.
    //
    // Driven as the raw statement on the store's own connection, because
    // there is deliberately no synchronous twin left to measure. A twin moves
    // the seam every double of a module names -- four gateway tests found
    // that the hard way on the external-user stamp -- so the pair was folded
    // into one asynchronous export and the RED arm became the statement
    // itself.
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    let threw: unknown;
    const measured = await measureLoopCooperation(() => {
      try {
        // A second connection to the same file, opened exactly as `open()`
        // opens the store's: WAL, and the same busy timeout. The store exports
        // no database handle, and it should not grow one just to be measured.
        const sqlite = requireNodeSqlite();
        const control = new sqlite.DatabaseSync(dbFile);
        try {
          control.exec(`PRAGMA busy_timeout = ${ROUTING_DB_BUSY_TIMEOUT_MS};`);
          control.exec("PRAGMA journal_mode = WAL;");
          control
            .prepare(
              `INSERT INTO routing_sessions (session_key, use_json, updated_at) VALUES (?, ?, ?)
               ON CONFLICT(session_key) DO UPDATE SET use_json = excluded.use_json, updated_at = excluded.updated_at`,
            )
            .run("agent:main:control", JSON.stringify({ list: "fast" }), Date.now());
        } finally {
          control.close();
        }
      } catch (error) {
        threw = error;
      }
    });

    reportMeasurement("the raw route upsert on the pragma CONTROL", {
      spent: measured.spentMs,
      cpu: Math.round(measured.maxSliceCpuMs),
      elu: Math.round(measured.maxSliceEluMs),
      ticks: measured.ticks,
      threw: threw ? "yes" : "no",
    });

    expect(measured.spentMs).toBeGreaterThan(HOLD_MS / 2);
    // SQLite sleeps through the wait rather than spinning, so thread CPU stays
    // low, while the ELU backstop and zero ticks still see the held loop.
    expect(measured.maxSliceEluMs, `maxSliceEluMs=${measured.maxSliceEluMs.toFixed(1)}ms`).toBeGreaterThan(HOLD_MS / 2);
    expect(measured.ticks).toBe(0);
  });

  it("setSessionRoute waits it out without stopping the loop", { timeout: 60_000 }, async () => {
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const measured = await measureLoopCooperation(() => setSessionRoute("agent:main:contended", { list: "fast" }));

    reportMeasurement("setSessionRoute", {
      spent: measured.spentMs,
      cpu: Math.round(measured.maxSliceCpuMs),
      elu: Math.round(measured.maxSliceEluMs),
      ticks: measured.ticks,
    });

    // The route still lands: the tolerance for contention is unchanged.
    expect(getSessionRoute("agent:main:contended")).toBeTruthy();
    expect(measured.spentMs).toBeGreaterThan(HOLD_MS / 2);
    expect(measured.ticks, `ticks=${measured.ticks}`).toBeGreaterThanOrEqual(MIN_COOPERATIVE_TICKS);
    expect(measured.maxSliceCpuMs, `maxSliceCpuMs=${measured.maxSliceCpuMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_CPU_MS,
    );
    expect(measured.maxSliceEluMs, `maxSliceEluMs=${measured.maxSliceEluMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_ELU_BACKSTOP_MS,
    );
  });

  it("deleteSessionRoutingRows waits it out without stopping the loop", { timeout: 60_000 }, async () => {
    await setSessionRoute("agent:main:doomed", { list: "fast" });
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const measured = await measureLoopCooperation(() => deleteSessionRoutingRows("agent:main:doomed"));

    reportMeasurement("deleteSessionRoutingRows", {
      spent: measured.spentMs,
      cpu: Math.round(measured.maxSliceCpuMs),
      elu: Math.round(measured.maxSliceEluMs),
      ticks: measured.ticks,
    });

    expect(getSessionRoute("agent:main:doomed")).toBeUndefined();
    expect(measured.spentMs).toBeGreaterThan(HOLD_MS / 2);
    expect(measured.ticks, `ticks=${measured.ticks}`).toBeGreaterThanOrEqual(MIN_COOPERATIVE_TICKS);
    expect(measured.maxSliceCpuMs, `maxSliceCpuMs=${measured.maxSliceCpuMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_CPU_MS,
    );
    expect(measured.maxSliceEluMs, `maxSliceEluMs=${measured.maxSliceEluMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_ELU_BACKSTOP_MS,
    );
  });

  it("CONTROL: the maintenance pass on the pragma stops the loop on its checkpoint", { timeout: 60_000 }, async () => {
    // `maintainRoutingStore` ends in `PRAGMA wal_checkpoint(TRUNCATE)`, which
    // wants the file to itself. On a `setInterval` that is the worst single
    // blocker in this store: a timer callback nothing is waiting for, able to
    // stop the runtime for the whole of the pragma's tolerance.
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const measured = await measureLoopCooperation(() => maintainRoutingStore());

    reportMeasurement("maintainRoutingStore CONTROL", {
      spent: measured.spentMs,
      cpu: Math.round(measured.maxSliceCpuMs),
      elu: Math.round(measured.maxSliceEluMs),
      ticks: measured.ticks,
    });

    expect(measured.maxSliceEluMs, `maxSliceEluMs=${measured.maxSliceEluMs.toFixed(1)}ms`).toBeGreaterThan(HOLD_MS / 2);
    expect(measured.ticks).toBe(0);
  });

  it("maintainRoutingStoreAsync keeps the loop alive through the same pass", { timeout: 60_000 }, async () => {
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const measured = await measureLoopCooperation(() => maintainRoutingStoreAsync());

    reportMeasurement("maintainRoutingStoreAsync", {
      spent: measured.spentMs,
      cpu: Math.round(measured.maxSliceCpuMs),
      elu: Math.round(measured.maxSliceEluMs),
      ticks: measured.ticks,
    });

    // The pass still reports its counts: the shape of the answer is unchanged.
    expect(measured.result).toEqual({
      expiredActivations: expect.any(Number),
      sweptSessionRows: expect.any(Number),
      agedUnavailable: expect.any(Number),
    });
    expect(measured.spentMs).toBeGreaterThan(HOLD_MS / 2);
    expect(measured.ticks, `ticks=${measured.ticks}`).toBeGreaterThanOrEqual(MIN_COOPERATIVE_TICKS);
    expect(measured.maxSliceCpuMs, `maxSliceCpuMs=${measured.maxSliceCpuMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_CPU_MS,
    );
    expect(measured.maxSliceEluMs, `maxSliceEluMs=${measured.maxSliceEluMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_ELU_BACKSTOP_MS,
    );
  });

  it("an unavailable store still refuses rather than reporting success", { timeout: 30_000 }, async () => {
    // The synchronous export throws `routing store unavailable`, and
    // `routing.session.set` answers that as UNAVAILABLE. The first draft of
    // the async twin ran through the fail-open helper, which resolves null,
    // and would have told the caller its route was set when no row exists.
    // A DIRECTORY, not a missing file: `open()` creates missing parents, so a
    // path that does not exist yet opens perfectly well and would prove
    // nothing. SQLite refuses to open a directory as a database.
    const asDirectory = path.join(root, "not-a-database");
    fs.mkdirSync(asDirectory, { recursive: true });
    setRoutingDbPathForTests(asDirectory);
    // The store's open is fail-open by design, so an unavailable store is a
    // rejection from the writer, not a crash at open.
    await expect(setSessionRoute("agent:main:nowhere", { list: "fast" })).rejects.toThrow(/routing store unavailable/);
  });

  it("uncontended writes are unchanged", { timeout: 30_000 }, async () => {
    const measured = await measureLoopCooperation(async () => {
      await setSessionRoute("agent:main:quiet", { list: "fast" });
      await maintainRoutingStoreAsync();
    });
    expect(getSessionRoute("agent:main:quiet")).toBeTruthy();
    expect(measured.maxSliceCpuMs, `maxSliceCpuMs=${measured.maxSliceCpuMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_CPU_MS,
    );
    expect(measured.maxSliceEluMs, `maxSliceEluMs=${measured.maxSliceEluMs.toFixed(1)}ms`).toBeLessThan(
      MAX_SLICE_ELU_BACKSTOP_MS,
    );
  });
});
