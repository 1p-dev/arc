/**
 * Owner-candidate files a dead acquirer left beside a lock are removed, and
 * only those (#879). tenant-1a2b3c4e still carried one from the 2026-09-10 dead-pod
 * incident sixteen days later. A candidate goes only when nothing could still
 * use it: not the lock's own record, older than the stale window, and its owner
 * provably dead by the proof reclaim already uses.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireFileLock,
  resetFileLockStateForTest,
  resolveFileLockPath,
  sweepDeadLockCandidates,
} from "./file-lock.js";

const STALE_MS = 30_000;
let dir: string;
let target: string;

function lockPath(): string {
  return resolveFileLockPath(fs.realpathSync(target));
}

/** A candidate file as `createOwnerCandidate` writes one, aged by `ageMs`. */
function writeCandidate(name: string, owner: { hostname: string; pid: number }, ageMs: number): string {
  const candidate = `${lockPath()}.candidate-${name}`;
  fs.writeFileSync(
    candidate,
    JSON.stringify({
      version: 2,
      generation: `gen-${name}`,
      hostname: owner.hostname,
      pid: owner.pid,
      processStartTime: null,
      createdAt: Date.now() - ageMs,
    }),
    { mode: 0o600 },
  );
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(candidate, when, when);
  return candidate;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-candidates-"));
  target = path.join(dir, "1p.json");
  fs.writeFileSync(target, "{}\n");
});

afterEach(async () => {
  await resetFileLockStateForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("sweeping dead owner candidates beside a lock", () => {
  it("removes a dead pod's candidate and keeps every one something could still use", async () => {
    const hour = 60 * 60 * 1000;
    // A pod that died holding nothing: another host, silent for a day.
    const deadPod = writeCandidate("dead-pod", { hostname: "tenant-dead-pod-xyz", pid: 142 }, 24 * hour);
    // A process on this host whose PID cannot be a live one.
    const deadLocal = writeCandidate("dead-local", { hostname: os.hostname(), pid: 2_147_483_000 }, hour);
    // THE CONTROLS. A live process on this host, however old its candidate.
    const liveLocal = writeCandidate("live-local", { hostname: os.hostname(), pid: process.pid }, hour);
    // Another host, but inside its heartbeat allowance.
    const lateRemote = writeCandidate("late-remote", { hostname: "tenant-late-pod", pid: 7 }, STALE_MS * 2);
    // Any owner, but younger than the stale window: it may be mid-acquire.
    const young = writeCandidate("young", { hostname: "tenant-dead-pod-xyz", pid: 142 }, 1_000);

    const sweep = await sweepDeadLockCandidates(target, { staleMs: STALE_MS });

    expect(sweep.removed.map((entry) => entry.path).toSorted()).toEqual([deadLocal, deadPod].toSorted());
    // Every line names whose it was: the pod (its hostname) and the process.
    expect(sweep.removed.find((entry) => entry.path === deadPod)?.owner).toEqual({
      hostname: "tenant-dead-pod-xyz",
      pid: 142,
    });
    expect(sweep.kept.find((entry) => entry.path === liveLocal)?.owner).toEqual({
      hostname: os.hostname(),
      pid: process.pid,
    });
    expect(fs.existsSync(deadPod)).toBe(false);
    expect(fs.existsSync(deadLocal)).toBe(false);
    for (const kept of [liveLocal, lateRemote, young]) {
      expect(fs.existsSync(kept)).toBe(true);
    }
    expect(sweep.kept.map((entry) => path.basename(entry.path)).toSorted()).toEqual(
      [liveLocal, lateRemote, young].map((file) => path.basename(file)).toSorted(),
    );
  });

  it("leaves a candidate that IS the lock's record to the lock's own reclaim", async () => {
    // An owner killed after linking its candidate to the lock and before
    // unlinking it leaves the two as one inode. That record is the LOCK's, and
    // reclaim (which removes the candidate with it) is what decides; the sweep
    // does not act on a lock, only on what beside it holds nothing.
    const hour = 60 * 60 * 1000;
    fs.writeFileSync(
      lockPath(),
      JSON.stringify({
        version: 2,
        generation: "gen-held",
        hostname: "tenant-dead-pod-xyz",
        pid: 142,
        processStartTime: null,
        createdAt: Date.now() - 24 * hour,
      }),
      { mode: 0o600 },
    );
    const old = new Date(Date.now() - 24 * hour);
    fs.utimesSync(lockPath(), old, old);
    const linked = `${lockPath()}.candidate-held`;
    fs.linkSync(lockPath(), linked);

    const sweep = await sweepDeadLockCandidates(target, { staleMs: STALE_MS });

    expect(sweep.removed).toEqual([]);
    expect(sweep.kept).toEqual([
      {
        path: linked,
        reason: "it is the lock's own owner record",
        owner: { hostname: "tenant-dead-pod-xyz", pid: 142 },
      },
    ]);
    expect(fs.existsSync(linked)).toBe(true);
  });

  it("leaves nothing behind of its own after an ordinary acquire and release", async () => {
    const lock = await acquireFileLock(target, {
      stale: STALE_MS,
      retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
    });
    await lock.release();
    expect(fs.readdirSync(dir).filter((name) => name.includes(".candidate-"))).toEqual([]);
  });

  it("removes nothing it has not reached once its signal aborts, and leaves those for the next sweep", async () => {
    const hour = 60 * 60 * 1000;
    const deadPod = writeCandidate("dead-pod", { hostname: "tenant-dead-pod-xyz", pid: 142 }, 24 * hour);
    const deadLocal = writeCandidate("dead-local", { hostname: os.hostname(), pid: 2_147_483_000 }, hour);
    // The gateway's close (gateway/boot-jobs.ts), already given.
    const controller = new AbortController();
    controller.abort();

    await expect(sweepDeadLockCandidates(target, { staleMs: STALE_MS, signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    );

    expect(fs.existsSync(deadPod)).toBe(true);
    expect(fs.existsSync(deadLocal)).toBe(true);
    // The next sweep, unstopped, removes both.
    const sweep = await sweepDeadLockCandidates(target, { staleMs: STALE_MS });
    expect(sweep.removed.map((entry) => entry.path).toSorted()).toEqual([deadLocal, deadPod].toSorted());
  });

  it("finds nothing to do where there is nothing", async () => {
    expect(await sweepDeadLockCandidates(target, { staleMs: STALE_MS })).toEqual({ removed: [], kept: [] });
  });
});
