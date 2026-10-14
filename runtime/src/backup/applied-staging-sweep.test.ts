// The applied-staging sweep's schedule (operator ruling, 2026-10-02): never in
// the boot path, never before the gateway has been ready for a whole interval,
// never more often than every 20 minutes on a cadence drawn afresh each time,
// and a pass with nothing to do does no file work at all.

import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  APPLIED_STAGING_SWEEP_JITTER_MS,
  APPLIED_STAGING_SWEEP_MIN_MS,
  appliedStagingSweepDelayMs,
  runAppliedStagingSweep,
  startAppliedStagingSweep,
  stopAppliedStagingSweepForTests,
} from "./applied-staging-sweep.js";
import { importStagingPath } from "./import-staging-dir.js";
import { createImportRecord, importStagingDir } from "./import-staging.js";
import { markImportStagingCleared, updateImportStatus } from "./registry.js";

// Every file-system call, counted and passed through: a pass with nothing to do must make none.
const fsCalls = vi.hoisted(() => ({ count: 0, names: [] as string[] }));
function counted<T extends Record<string, unknown>>(module: T): T {
  const out: Record<string, unknown> = { ...module };
  for (const [name, value] of Object.entries(module)) {
    if (typeof value === "function" && /^[a-z]/.test(name)) {
      out[name] = (...args: unknown[]) => {
        fsCalls.count += 1;
        fsCalls.names.push(name);
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    }
  }
  return out as T;
}
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrapped = counted(actual as unknown as Record<string, unknown>);
  return { ...wrapped, promises: counted(actual.promises as unknown as Record<string, unknown>), default: wrapped };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrapped = counted(actual as unknown as Record<string, unknown>);
  return { ...wrapped, default: wrapped };
});

const MINUTE = 60_000;

describe("the applied-staging sweep's schedule", () => {
  afterEach(() => {
    stopAppliedStagingSweepForTests();
    vi.useRealTimers();
  });

  it("waits at least 20 minutes between passes, and a different time each time", () => {
    const draws = [0, 0.25, 0.5, 0.999, 1];
    const delays = draws.map((draw) => appliedStagingSweepDelayMs(() => draw));
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(APPLIED_STAGING_SWEEP_MIN_MS);
      expect(delay).toBeLessThanOrEqual(APPLIED_STAGING_SWEEP_MIN_MS + APPLIED_STAGING_SWEEP_JITTER_MS);
    }
    expect(new Set(delays).size).toBe(delays.length);
    expect(APPLIED_STAGING_SWEEP_MIN_MS).toBeGreaterThanOrEqual(20 * MINUTE);
  });

  it("makes no pass before the gateway is ready, nor until it has been ready for a whole interval", async () => {
    vi.useFakeTimers({ now: 0 });
    let readySince: number | null = null;
    const sweep = vi.fn(async () => 0);
    startAppliedStagingSweep({ random: () => 0, readySinceMs: () => readySince, sweep });
    // Started at boot: nothing runs then, nor for hours while the gateway is not ready.
    expect(sweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    expect(sweep).not.toHaveBeenCalled();
    // Ready now: the next tick (20 minutes on) finds it ready for less than an interval.
    readySince = Date.now() + 5 * MINUTE;
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(sweep).not.toHaveBeenCalled();
    // The tick after finds it ready for 35 minutes: the first pass.
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(sweep).toHaveBeenCalledOnce();
  });

  it("passes no more often than every 20 minutes, on a cadence drawn afresh each time", async () => {
    vi.useFakeTimers({ now: 0 });
    const draws = [0.9, 0.1, 0.6, 0.3, 0.8, 0.2];
    let next = 0;
    const passes: number[] = [];
    const sweep = vi.fn(async () => {
      passes.push(Date.now());
      return 0;
    });
    startAppliedStagingSweep({
      random: () => draws[next++ % draws.length],
      readySinceMs: () => -24 * 60 * MINUTE,
      sweep,
    });
    await vi.advanceTimersByTimeAsync(4 * 60 * MINUTE);
    expect(passes.length).toBeGreaterThanOrEqual(5);
    const gaps = passes.slice(1).map((at, index) => at - passes[index]);
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(APPLIED_STAGING_SWEEP_MIN_MS);
    }
    expect(new Set(gaps).size).toBeGreaterThan(1);
    // The first pass too is a whole interval after the start.
    expect(passes[0]).toBeGreaterThanOrEqual(APPLIED_STAGING_SWEEP_MIN_MS);
  });

  it("starts once however many times it is asked", async () => {
    vi.useFakeTimers({ now: 0 });
    const sweep = vi.fn(async () => 0);
    for (let n = 0; n < 3; n++) {
      startAppliedStagingSweep({ random: () => 0, readySinceMs: () => -60 * MINUTE, sweep });
    }
    await vi.advanceTimersByTimeAsync(APPLIED_STAGING_SWEEP_MIN_MS);
    expect(sweep).toHaveBeenCalledOnce();
  });
});

describe("a pass of the applied-staging sweep", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "applied-staging-"));
    setOrchestrationDbPathForTests(join(dir, "data", "orchestration.db"));
    getOrchestrationDb();
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("with nothing to do, asks the database and makes no file-system call", async () => {
    // An applied import already cleared, and imports that keep their staging.
    const cleared = createImportRecord("operator").id;
    updateImportStatus(cleared, "applied");
    markImportStagingCleared(cleared);
    for (const status of ["failed", "needs_attention", "previewed"] as const) {
      updateImportStatus(createImportRecord("operator").id, status);
    }
    fsCalls.count = 0;
    fsCalls.names = [];
    expect(await runAppliedStagingSweep()).toBe(0);
    expect(fsCalls.names).toEqual([]);
    expect(fsCalls.count).toBe(0);
  });

  it("with an applied import's staging left, deletes that folder only", async () => {
    const applied = createImportRecord("operator").id;
    writeFileSync(join(importStagingDir(applied), "extracted.bin"), "entries");
    updateImportStatus(applied, "applied");
    const failed = createImportRecord("operator").id;
    writeFileSync(join(importStagingDir(failed), "extracted.bin"), "entries");
    updateImportStatus(failed, "failed");
    fsCalls.count = 0;
    expect(await runAppliedStagingSweep()).toBe(1);
    // The counter sees the work when there is some: the instrument is not blind.
    expect(fsCalls.count).toBeGreaterThan(0);
    expect(fs.existsSync(importStagingPath(applied))).toBe(false);
    expect(fs.existsSync(join(importStagingPath(failed), "extracted.bin"))).toBe(true);
  });
});
