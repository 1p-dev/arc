import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeResourceStore,
  maintainResourceStore,
  pressureStateForLevel,
  pressureStateLevel,
  queryResourceEvents,
  queryResourceSamples,
  recordResourceEvent,
  recordResourceSample,
  resourceStoreConnectionForTests,
  RESOLUTION_MINUTE,
  RESOLUTION_RAW,
  RESOLUTION_TEN_MINUTES,
  setResourceDbPathForTests,
  type ResourceSampleRow,
} from "./resource-store.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "resource-store-"));
  setResourceDbPathForTests(path.join(dir, "history.db"));
});

afterEach(() => {
  setResourceDbPathForTests(null);
  closeResourceStore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const GIB = 1024 ** 3;

function sample(atMs: number, overrides: Partial<ResourceSampleRow> = {}): ResourceSampleRow {
  return {
    atMs,
    memUsedBytes: 1 * GIB,
    memPeakBytes: 1 * GIB,
    memLimitBytes: 4 * GIB,
    cpuPercent: 10,
    cpuThrottledPercent: 0,
    activeTasks: 1,
    queuedTasks: 0,
    processCount: 3,
    stateLevel: 0,
    ...overrides,
  };
}

describe("resource store", () => {
  it("opens history.db in WAL mode with synchronous NORMAL, so a sample's commit does not wait on an fsync", () => {
    // With SQLite's default FULL the resource-sample timer synced the disk
    // several times a minute on the event loop, stalling a loaded mai (2026-11-20).
    const db = resourceStoreConnectionForTests();
    if (!db) {
      throw new Error("the resource store did not open");
    }
    expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    // 1 is NORMAL; SQLite's default, FULL, is 2.
    expect((db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous).toBe(1);
  });

  it("round-trips raw samples", () => {
    recordResourceSample(sample(1000));
    recordResourceSample(sample(11000, { memUsedBytes: 2 * GIB, stateLevel: 2 }));
    const rows = queryResourceSamples({ fromMs: 0, toMs: 20000, resolution: RESOLUTION_RAW });
    expect(rows).toHaveLength(2);
    expect(rows[1].memUsedBytes).toBe(2 * GIB);
    expect(rows[1].stateLevel).toBe(2);
  });

  it("rolls raw samples into minute buckets with avg/peak/worst-state", () => {
    const minute = 60_000;
    // Six samples inside minute bucket [minute, 2*minute).
    for (let i = 0; i < 6; i++) {
      recordResourceSample(
        sample(minute + i * 10_000, {
          memUsedBytes: (i + 1) * GIB,
          memPeakBytes: (i + 1) * GIB,
          stateLevel: i === 3 ? 3 : 0,
        }),
      );
    }
    // Maintain with "now" inside the NEXT minute so the bucket is complete.
    const result = maintainResourceStore({ nowMs: 3 * minute });
    expect(result.rolledMinute).toBeGreaterThan(0);
    const rows = queryResourceSamples({
      fromMs: 0,
      toMs: 3 * minute,
      resolution: RESOLUTION_MINUTE,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].atMs).toBe(minute);
    // avg of 1..6 GiB = 3.5 GiB
    expect(rows[0].memUsedBytes).toBe(3.5 * GIB);
    expect(rows[0].memPeakBytes).toBe(6 * GIB);
    expect(rows[0].stateLevel).toBe(3);
  });

  it("does not roll incomplete buckets, and catches up later", () => {
    const minute = 60_000;
    recordResourceSample(sample(minute + 10_000));
    // "now" is inside the same minute: nothing complete yet.
    maintainResourceStore({ nowMs: minute + 30_000 });
    expect(queryResourceSamples({ fromMs: 0, toMs: 10 * minute, resolution: RESOLUTION_MINUTE })).toHaveLength(0);
    // Later the bucket completes.
    maintainResourceStore({ nowMs: 2 * minute + 1000 });
    expect(queryResourceSamples({ fromMs: 0, toMs: 10 * minute, resolution: RESOLUTION_MINUTE })).toHaveLength(1);
  });

  it("rolls minute buckets into ten-minute buckets", () => {
    const minute = 60_000;
    for (let i = 0; i < 20; i++) {
      recordResourceSample(sample(i * minute + 5000, { memUsedBytes: 1 * GIB }));
    }
    maintainResourceStore({ nowMs: 30 * minute });
    const tenMin = queryResourceSamples({
      fromMs: 0,
      toMs: 30 * minute,
      resolution: RESOLUTION_TEN_MINUTES,
    });
    expect(tenMin.length).toBe(2);
    expect(tenMin[0].atMs).toBe(0);
    expect(tenMin[1].atMs).toBe(10 * minute);
  });

  it("prunes per-resolution retention windows", () => {
    const now = 100 * 24 * 60 * 60 * 1000; // day 100
    const hour = 60 * 60 * 1000;
    recordResourceSample(sample(now - 3 * hour)); // raw, older than 2h -> pruned
    recordResourceSample(sample(now - 1 * hour)); // raw, kept
    maintainResourceStore({ nowMs: now });
    const raw = queryResourceSamples({ fromMs: 0, toMs: now, resolution: RESOLUTION_RAW });
    expect(raw).toHaveLength(1);
    expect(raw[0].atMs).toBe(now - 1 * hour);
  });

  it("records and queries events", () => {
    recordResourceEvent("pressure", { from: "ok", to: "high" });
    recordResourceEvent("boot", { cgroupMode: "v2" });
    const events = queryResourceEvents({ fromMs: 0, toMs: Date.now() + 1000 });
    expect(events).toHaveLength(2);
    expect(events[0].kind).toBe("pressure");
    expect(events[0].detail).toEqual({ from: "ok", to: "high" });
  });

  it("maps pressure state levels both ways", () => {
    expect(pressureStateLevel("ok")).toBe(0);
    expect(pressureStateLevel("critical")).toBe(3);
    expect(pressureStateForLevel(0)).toBe("ok");
    expect(pressureStateForLevel(3)).toBe("critical");
    expect(pressureStateForLevel(99)).toBe("critical");
  });

  it("fails open when the db path is unusable", () => {
    setResourceDbPathForTests(path.join(dir, "missing-dir-way", "\0bad", "x.db"));
    expect(() => recordResourceSample(sample(1000))).not.toThrow();
    expect(queryResourceSamples({ fromMs: 0, toMs: 2000, resolution: RESOLUTION_RAW })).toEqual([]);
  });
});
