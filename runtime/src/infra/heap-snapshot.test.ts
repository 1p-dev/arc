import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveGatewayCliTimeoutMs } from "../cli/gateway-cli/call.js";
import {
  captureHeapSnapshot,
  HEAP_SNAPSHOT_CLI_TIMEOUT_MS,
  HEAP_SNAPSHOT_MAX_AGE_HOURS,
  HEAP_SNAPSHOT_MAX_AGE_MS,
  HEAP_SNAPSHOT_MAX_COUNT,
  HEAP_SNAPSHOT_STATUS_FILENAME,
  pruneHeapSnapshots,
  readHeapSnapshotStatus,
  resetHeapSnapshotInFlightForTests,
  resolveDiagnosticsDir,
  resolveHeapSnapshotsDir,
  startHeapSnapshotRetentionTimer,
  stopHeapSnapshotRetentionTimer,
} from "./heap-snapshot.js";
import type { StatfsFn } from "./resource-disk.js";
import { resetStorageAdmissionForTests } from "./storage-admission.js";

const GIB = 1024 * 1024 * 1024;

function okStatfs(freeBytes = 20 * GIB, totalBytes = 100 * GIB): StatfsFn {
  return async () => ({ totalBytes, freeBytes });
}

describe("heap snapshot capture, protection, and retention", () => {
  let root = "";
  let stateDir = "";
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    resetHeapSnapshotInFlightForTests();
    resetStorageAdmissionForTests();
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "player-one-heap-snapshot-"));
    stateDir = path.join(root, "state");
    await fsp.mkdir(stateDir, { recursive: true });
    env = { ...process.env, PLAYER_ONE_STATE_DIR: stateDir };
  });

  afterEach(async () => {
    stopHeapSnapshotRetentionTimer();
    resetHeapSnapshotInFlightForTests();
    resetStorageAdmissionForTests();
    if (root) {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("writes into <stateDir>/diagnostics/heapsnapshots with 0o700/0o600 permissions, real elapsed time, and retention info", async () => {
    let clock = 1_787_000_000_000;
    const result = await captureHeapSnapshot({
      env,
      now: () => clock,
      estimatedBytes: 1024 * 1024,
      statfs: okStatfs(),
      writeSnapshot: (targetPath) => {
        expect(targetPath.endsWith(".tmp")).toBe(true);
        clock += 2_350;
        fs.writeFileSync(targetPath, '{"snapshot":{"meta":{}}}');
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    const diagnosticsDir = resolveDiagnosticsDir(env);
    const snapshotsDir = resolveHeapSnapshotsDir(env);
    expect(path.dirname(result.path)).toBe(snapshotsDir);
    expect(result.elapsedMs).toBe(2_350);
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(result.retention.maxCount).toBe(HEAP_SNAPSHOT_MAX_COUNT);
    expect(result.retention.maxAgeHours).toBe(HEAP_SNAPSHOT_MAX_AGE_HOURS);
    expect(result.retention.summary).toContain("kept for 1 hour");
    expect(result.retention.summary).toContain("at most 2 snapshots");

    if (process.platform !== "win32") {
      expect(fs.statSync(diagnosticsDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(snapshotsDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(result.path).mode & 0o777).toBe(0o600);
    }

    const status = readHeapSnapshotStatus({ env });
    expect(status.status).toBe("completed");
    expect(status.path).toBe(result.path);
    expect(status.elapsedMs).toBe(2_350);
    expect(status.snapshots).toHaveLength(1);
    expect(status.snapshots?.[0]?.filename).toBe(result.filename);
  });

  it("rejects concurrent retries with snapshot_in_progress and exposes in_progress status", async () => {
    let releaseStatfs: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseStatfs = resolve;
    });

    const firstPromise = captureHeapSnapshot({
      env,
      estimatedBytes: 1024 * 1024,
      statfs: async (p) => {
        await gate;
        return await okStatfs()(p);
      },
      writeSnapshot: (targetPath) => {
        fs.writeFileSync(targetPath, "snapshot-bytes");
      },
    });

    // Wait a tick so the first call acquires the single-flight lock and awaits statfs.
    await Promise.resolve();
    const statusWhileRunning = readHeapSnapshotStatus({ env });
    expect(statusWhileRunning.status).toBe("in_progress");

    const second = await captureHeapSnapshot({
      env,
      estimatedBytes: 1024 * 1024,
      statfs: okStatfs(),
      writeSnapshot: (targetPath) => {
        fs.writeFileSync(targetPath, "should-not-run");
      },
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.code).toBe("snapshot_in_progress");
      expect(second.message).toContain("statusOnly");
    }

    releaseStatfs?.();
    const first = await firstPromise;
    expect(first.ok).toBe(true);
  });

  it("refuses fail-closed on insufficient space or unreadable capacity before writing", async () => {
    let writerCalled = false;
    const lowSpace = await captureHeapSnapshot({
      env,
      estimatedBytes: 1 * GIB,
      statfs: okStatfs(1 * GIB, 10 * GIB),
      writeSnapshot: () => {
        writerCalled = true;
      },
    });
    expect(lowSpace.ok).toBe(false);
    if (!lowSpace.ok) {
      expect(lowSpace.code).toBe("insufficient_space");
    }
    expect(writerCalled).toBe(false);

    const unreadable = await captureHeapSnapshot({
      env,
      estimatedBytes: 1024 * 1024,
      statfs: async () => {
        throw new Error("EACCES");
      },
      writeSnapshot: () => {
        writerCalled = true;
      },
    });
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) {
      expect(unreadable.code).toBe("capacity_unreadable");
    }
    expect(writerCalled).toBe(false);
  });

  it("cleans up the temp file and records failure when writeHeapSnapshot throws", async () => {
    const result = await captureHeapSnapshot({
      env,
      estimatedBytes: 1024 * 1024,
      statfs: okStatfs(),
      writeSnapshot: (targetPath) => {
        fs.writeFileSync(targetPath, "partial");
        throw new Error("simulated disk error");
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("write_failed");
      expect(result.message).toContain("simulated disk error");
    }

    const entries = fs.readdirSync(resolveHeapSnapshotsDir(env));
    expect(entries.filter((name) => name.endsWith(".tmp") || name.endsWith(".heapsnapshot"))).toEqual([]);

    const status = readHeapSnapshotStatus({ env });
    expect(status.status).toBe("failed");
    expect(status.error).toContain("simulated disk error");
  });

  it("retains at most 2 snapshots and deletes snapshots older than 1 hour on capture, at boot, and on a timer", async () => {
    const snapshotsDir = resolveHeapSnapshotsDir(env);
    fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });

    const nowMs = 1_787_000_000_000;
    const oldFile = path.join(snapshotsDir, "heap-old.heapsnapshot");
    const midFile = path.join(snapshotsDir, "heap-mid.heapsnapshot");
    const recentFile = path.join(snapshotsDir, "heap-recent.heapsnapshot");
    const orphanTmp = path.join(snapshotsDir, "heap-crashed.heapsnapshot.tmp");

    for (const file of [oldFile, midFile, recentFile, orphanTmp]) {
      fs.writeFileSync(file, "payload");
    }

    // 70 minutes old (> 1 hour retention), 30 minutes old, and 10 minutes old.
    const expired = new Date(nowMs - HEAP_SNAPSHOT_MAX_AGE_MS - 10 * 60 * 1000);
    const thirtyMinAgo = new Date(nowMs - 30 * 60 * 1000);
    const tenMinAgo = new Date(nowMs - 10 * 60 * 1000);
    fs.utimesSync(oldFile, expired, expired);
    fs.utimesSync(midFile, thirtyMinAgo, thirtyMinAgo);
    fs.utimesSync(recentFile, tenMinAgo, tenMinAgo);

    // Boot-time prune deletes the >1 hour snapshot and orphan tmp, leaving the 2 recent ones.
    const bootPrune = await pruneHeapSnapshots({ env, nowMs });
    expect(bootPrune.prunedCount).toBe(2);
    expect(bootPrune.remainingCount).toBe(2);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(orphanTmp)).toBe(false);
    expect(fs.existsSync(midFile)).toBe(true);
    expect(fs.existsSync(recentFile)).toBe(true);

    // Capturing a fresh snapshot prunes the oldest of the 2 so total stays at most 2.
    const capture = await captureHeapSnapshot({
      env,
      now: () => nowMs + 60_000,
      estimatedBytes: 1024 * 1024,
      statfs: okStatfs(),
      writeSnapshot: (targetPath) => {
        fs.writeFileSync(targetPath, "fresh-snapshot");
      },
    });
    expect(capture.ok).toBe(true);
    if (!capture.ok) {
      return;
    }
    expect(capture.prunedCount).toBe(1);
    expect(fs.existsSync(midFile)).toBe(false);
    expect(fs.existsSync(recentFile)).toBe(true);
    expect(fs.existsSync(capture.path)).toBe(true);

    const remaining = fs.readdirSync(snapshotsDir).filter((name) => name.endsWith(".heapsnapshot"));
    expect(remaining).toHaveLength(2);

    // Periodic timer deletes expired snapshots without waiting for another capture.
    const timerExpired = path.join(snapshotsDir, "heap-timer-expired.heapsnapshot");
    fs.writeFileSync(timerExpired, "old-secret-payload");
    const twoHoursAgo = new Date(Date.now() - 2 * HEAP_SNAPSHOT_MAX_AGE_MS);
    fs.utimesSync(timerExpired, twoHoursAgo, twoHoursAgo);

    const prunedByTimer = await new Promise<number>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("retention timer did not fire")), 2_000);
      startHeapSnapshotRetentionTimer({
        env,
        intervalMs: 25,
        replace: true,
        onPruned: (res) => {
          clearTimeout(deadline);
          resolve(res.prunedCount);
        },
        onError: (err) => {
          clearTimeout(deadline);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      });
    });
    stopHeapSnapshotRetentionTimer();
    expect(prunedByTimer).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(timerExpired)).toBe(false);
  });

  it("refuses to write through a symlinked diagnostics directory", async () => {
    const decoyDir = path.join(root, "decoy");
    await fsp.mkdir(decoyDir, { recursive: true });
    await fsp.symlink(decoyDir, resolveDiagnosticsDir(env));

    const result = await captureHeapSnapshot({
      env,
      estimatedBytes: 1024 * 1024,
      statfs: okStatfs(),
      writeSnapshot: (targetPath) => {
        fs.writeFileSync(targetPath, "must-not-write");
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unsafe_target_dir");
    }
    expect(fs.readdirSync(decoyDir)).toEqual([]);
  });

  it("marks an orphaned in_progress status file as failed after restart", async () => {
    const snapshotsDir = resolveHeapSnapshotsDir(env);
    fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(snapshotsDir, HEAP_SNAPSHOT_STATUS_FILENAME),
      JSON.stringify({ status: "in_progress", startedAt: "2026-11-27T10:00:00.000Z" }),
    );

    const status = readHeapSnapshotStatus({ env });
    expect(status.status).toBe("failed");
    expect(status.error).toContain("restarted");
  });

  it("raises the CLI default timeout for debug.heapsnapshot without overriding explicit --timeout", () => {
    expect(resolveGatewayCliTimeoutMs("debug.heapsnapshot", { timeout: "10000", timeoutExplicit: false })).toBe(
      HEAP_SNAPSHOT_CLI_TIMEOUT_MS,
    );
    expect(resolveGatewayCliTimeoutMs("debug.heapsnapshot", { timeout: "45000", timeoutExplicit: true })).toBe(45_000);
    expect(resolveGatewayCliTimeoutMs("debug.heapsnapshot", {})).toBe(HEAP_SNAPSHOT_CLI_TIMEOUT_MS);
    expect(resolveGatewayCliTimeoutMs("health", { timeout: "10000", timeoutExplicit: false })).toBe(10_000);
  });
});
