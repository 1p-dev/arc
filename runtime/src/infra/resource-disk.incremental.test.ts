import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDiskAttributionSampler,
  diskAttributionCounters,
  resetDiskAttributionCountersForTests,
} from "./resource-disk.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function ageMtimes(dir: string, ageMs = 10_000): Promise<void> {
  const past = (Date.now() - ageMs) / 1000;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await ageMtimes(full, ageMs);
    } else if (entry.isFile()) {
      await fs.utimes(full, past, past);
    }
  }
  await fs.utimes(dir, past, past);
}

afterEach(async () => {
  resetDiskAttributionCountersForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("createDiskAttributionSampler incremental walk and folder mtime cache", () => {
  it("resumes from its saved cursor across bounded passes instead of staying truncated", async () => {
    const stateDir = await makeTempDir("disk-attr-resume-");
    const ws = path.join(stateDir, "workspaces", "big-ws");
    await fs.mkdir(ws, { recursive: true });
    for (let d = 0; d < 4; d += 1) {
      const sub = path.join(ws, `dir-${d}`);
      await fs.mkdir(sub);
      for (let f = 0; f < 10; f += 1) {
        await fs.writeFile(path.join(sub, `f-${f}.bin`), Buffer.alloc(100));
      }
    }
    await ageMtimes(stateDir);

    const sampler = createDiskAttributionSampler({
      stateDir,
      playerOneHome: null,
      entryBudget: 15,
    });

    const pass1 = await sampler.sample();
    const ws1 = pass1.find((entry) => entry.label === "workspace");
    expect(ws1?.truncated).toBe(true);
    expect(sampler.hasInProgressCycle()).toBe(true);

    let entries = pass1;
    for (let attempt = 0; attempt < 6 && sampler.hasInProgressCycle(); attempt += 1) {
      entries = await sampler.sample();
    }

    expect(sampler.hasInProgressCycle()).toBe(false);
    const finalWs = entries.find((entry) => entry.label === "workspace");
    expect(finalWs?.truncated).toBe(false);
    expect(finalWs?.bytes).toBe(4 * 10 * 100);
  });

  it("costs O(changed folders) on steady-state refresh and re-reads only a mutated folder", async () => {
    const stateDir = await makeTempDir("disk-attr-mtime-");
    const ws = path.join(stateDir, "workspaces", "alpha");
    for (let d = 0; d < 10; d += 1) {
      const sub = path.join(ws, `sub-${d}`);
      await fs.mkdir(sub, { recursive: true });
      for (let f = 0; f < 25; f += 1) {
        await fs.writeFile(path.join(sub, `file-${f}.bin`), Buffer.alloc(40));
      }
    }
    await ageMtimes(stateDir);

    const sampler = createDiskAttributionSampler({
      stateDir,
      playerOneHome: null,
      racyWindowMs: 2_000,
    });

    // Pass 1: cold walk reads all 11 folders (alpha + 10 subdirs) and stats 250 files.
    resetDiskAttributionCountersForTests();
    const cold = await sampler.sample();
    expect(cold.find((entry) => entry.label === "workspace")?.bytes).toBe(10 * 25 * 40);
    expect(diskAttributionCounters.folderReads).toBe(11);
    expect(diskAttributionCounters.lstats).toBeGreaterThanOrEqual(250);

    // Pass 2: nothing changed -> 0 folderReads, only folder lstats (11), 11 cacheHits.
    resetDiskAttributionCountersForTests();
    const warm = await sampler.sample();
    expect(warm.find((entry) => entry.label === "workspace")?.bytes).toBe(10 * 25 * 40);
    expect(diskAttributionCounters.folderReads).toBe(0);
    expect(diskAttributionCounters.cacheHits).toBe(11);
    expect(diskAttributionCounters.lstats).toBe(11);

    // Mutate one subfolder only -> only that 1 subfolder is re-listed.
    const changedSub = path.join(ws, "sub-3");
    await fs.writeFile(path.join(changedSub, "added.bin"), Buffer.alloc(1_000));
    await ageMtimes(changedSub, 5_000);

    resetDiskAttributionCountersForTests();
    const afterAdd = await sampler.sample();
    expect(afterAdd.find((entry) => entry.label === "workspace")?.bytes).toBe(10 * 25 * 40 + 1_000);
    expect(diskAttributionCounters.folderReads).toBe(1);
    expect(diskAttributionCounters.cacheHits).toBe(10);

    // Remove a subfolder -> parent + pruned totals stay exact.
    await fs.rm(path.join(ws, "sub-9"), { recursive: true, force: true });
    await ageMtimes(ws, 5_000);

    const afterRemove = await sampler.sample();
    expect(afterRemove.find((entry) => entry.label === "workspace")?.bytes).toBe(9 * 25 * 40 + 1_000);
  });

  it("picks up in-place file growth when the rolling reverify interval elapses", async () => {
    const stateDir = await makeTempDir("disk-attr-reverify-");
    const media = path.join(stateDir, "media");
    await fs.mkdir(media, { recursive: true });
    const file = path.join(media, "growing.bin");
    await fs.writeFile(file, Buffer.alloc(500));
    await ageMtimes(stateDir);

    const baseNow = Date.now();
    const sampler = createDiskAttributionSampler({
      stateDir,
      playerOneHome: null,
      racyWindowMs: 2_000,
      reverifyIntervalMs: 60_000,
    });

    const first = await sampler.sample({ nowMs: baseNow });
    expect(first.find((entry) => entry.label === "media")?.bytes).toBe(500);

    // Grow file in place without moving media/ dir mtime.
    const dirStatBefore = await fs.stat(media);
    await fs.writeFile(file, Buffer.alloc(2_500));
    await fs.utimes(media, dirStatBefore.atime, dirStatBefore.mtime);

    // Before reverify interval: cache hit.
    resetDiskAttributionCountersForTests();
    await sampler.sample({ nowMs: baseNow + 10_000 });
    expect(diskAttributionCounters.folderReads).toBe(0);

    // After reverify interval: re-reads folder and observes the new size.
    resetDiskAttributionCountersForTests();
    const afterReverify = await sampler.sample({ nowMs: baseNow + 61_000 });
    expect(diskAttributionCounters.folderReads).toBe(1);
    expect(afterReverify.find((entry) => entry.label === "media")?.bytes).toBe(2_500);
  });
});
