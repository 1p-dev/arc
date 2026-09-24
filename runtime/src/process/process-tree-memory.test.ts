import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGuardedTreeSampler, measureProcessTreeMemory, type TreeMemoryMeasure } from "./process-tree-memory.js";

const roots: string[] = [];

const MiB_IN_KiB = 1024;

function fakeProcess(
  root: string,
  pid: number,
  ppid: number,
  rssKiB: number,
  smapsRollup?: { pssKiB: number } | { raw: string } | "unreadable",
): void {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "status"), `Name:\ttest\nPPid:\t${ppid}\nVmRSS:\t${rssKiB} kB\n`);
  if (smapsRollup === "unreadable") {
    // A directory in its place: the read throws, as EACCES does for a process
    // owned by someone else or a non-dumpable setuid one.
    fs.mkdirSync(path.join(dir, "smaps_rollup"));
  } else if (smapsRollup && "raw" in smapsRollup) {
    fs.writeFileSync(path.join(dir, "smaps_rollup"), smapsRollup.raw);
  } else if (smapsRollup) {
    fs.writeFileSync(
      path.join(dir, "smaps_rollup"),
      `00400000-7ffc00000000 ---p 00000000 00:00 0    [rollup]\nRss:\t${rssKiB} kB\nPss:\t${smapsRollup.pssKiB} kB\nPss_Anon:\t0 kB\n`,
    );
  }
}

function tempProcRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-tree-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("measureProcessTreeMemory", () => {
  it("sums the root and all descendants but excludes unrelated processes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-tree-"));
    roots.push(root);
    fakeProcess(root, 10, 1, 100);
    fakeProcess(root, 11, 10, 200);
    fakeProcess(root, 12, 11, 300);
    fakeProcess(root, 20, 1, 900);
    expect(measureProcessTreeMemory(10, root)).toEqual({
      rssBytes: 600 * 1024,
      processCount: 3,
    });
  });

  // #811: a headless Chromium tree read 2.2 to 2.3 times larger by the VmRSS
  // sum than by PSS, because every Chrome process maps the same libraries and
  // shared memory. The guard stopped renders the machine could hold.
  it("counts a page shared across the tree once, by PSS, when proportional is asked for", () => {
    const root = tempProcRoot();
    fakeProcess(root, 10, 1, 4 * MiB_IN_KiB, { pssKiB: 1 * MiB_IN_KiB });
    fakeProcess(root, 11, 10, 100 * MiB_IN_KiB, { pssKiB: 40 * MiB_IN_KiB });
    fakeProcess(root, 12, 10, 100 * MiB_IN_KiB, { pssKiB: 40 * MiB_IN_KiB });
    fakeProcess(root, 20, 1, 900 * MiB_IN_KiB, { pssKiB: 900 * MiB_IN_KiB });

    expect(measureProcessTreeMemory(10, root, { proportional: true })).toEqual({
      rssBytes: 204 * 1024 ** 2,
      processCount: 3,
      proportional: { bytes: 81 * 1024 ** 2, rssFallbackCount: 0 },
    });
  });

  it("falls back to VmRSS for each member whose smaps_rollup cannot be read", () => {
    const root = tempProcRoot();
    fakeProcess(root, 10, 1, 4 * MiB_IN_KiB, { pssKiB: 1 * MiB_IN_KiB });
    fakeProcess(root, 11, 10, 100 * MiB_IN_KiB, { pssKiB: 40 * MiB_IN_KiB });
    // A kernel before 4.14 has no smaps_rollup at all.
    fakeProcess(root, 12, 10, 30 * MiB_IN_KiB);
    // Another owner, or a setuid process that is not dumpable.
    fakeProcess(root, 13, 11, 20 * MiB_IN_KiB, "unreadable");
    // Readable, but no Pss line in it.
    fakeProcess(root, 14, 11, 10 * MiB_IN_KiB, { raw: "Rss:\t10240 kB\n" });

    expect(measureProcessTreeMemory(10, root, { proportional: true })).toEqual({
      rssBytes: 164 * 1024 ** 2,
      processCount: 5,
      proportional: { bytes: (1 + 40 + 30 + 20 + 10) * 1024 ** 2, rssFallbackCount: 3 },
    });
  });

  it("does not read smaps_rollup unless proportional is asked for", () => {
    const root = tempProcRoot();
    fakeProcess(root, 10, 1, 100, { pssKiB: 40 });
    expect(measureProcessTreeMemory(10, root)).toEqual({ rssBytes: 100 * 1024, processCount: 1 });
  });

  it.runIf(process.platform === "linux")("reads this process's own PSS from the real kernel", () => {
    const sample = measureProcessTreeMemory(process.pid, "/proc", { proportional: true });
    expect(sample?.proportional?.rssFallbackCount).toBe(0);
    expect(sample?.proportional?.bytes).toBeGreaterThan(0);
    expect(sample?.proportional?.bytes).toBeLessThanOrEqual(sample?.rssBytes ?? 0);
  });

  it("returns null when the root disappeared", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proc-tree-"));
    roots.push(root);
    expect(measureProcessTreeMemory(10, root)).toBeNull();
  });
});

describe("createGuardedTreeSampler", () => {
  const MiB = 1024 ** 2;
  const LIMIT = 1638 * MiB;

  // A tree whose RSS sum and PSS the test sets, counting PSS reads.
  function fakeTree(initial: { rss: number; pss: number; count: number }) {
    const state = { ...initial, pssReads: 0, clock: 0 };
    const measure: TreeMemoryMeasure = (_pid, options) => {
      const tree = { rssBytes: state.rss * MiB, processCount: state.count };
      const wanted = options?.proportional;
      const read = typeof wanted === "function" ? wanted(tree) : Boolean(wanted);
      if (!read) {
        return tree;
      }
      state.pssReads += 1;
      return { ...tree, proportional: { bytes: state.pss * MiB, rssFallbackCount: 0 } };
    };
    const sample = createGuardedTreeSampler({ limitBytes: LIMIT, measure, now: () => state.clock });
    return { state, sample: () => sample(1) };
  }

  it("reads no PSS while the RSS sum is within the limit", () => {
    const { state, sample } = fakeTree({ rss: 900, pss: 400, count: 3 });
    expect(sample()).toMatchObject({ bytes: 900 * MiB });
    expect(state.pssReads).toBe(0);
  });

  it("judges a tree over by RSS on its PSS, and lets it run when PSS is under", () => {
    const { state, sample } = fakeTree({ rss: 1735, pss: 760, count: 10 });
    expect(sample()).toMatchObject({ bytes: 760 * MiB, proportional: { bytes: 760 * MiB } });
    expect(state.pssReads).toBe(1);
  });

  it("keeps a PSS reading for two seconds while growth stays inside the room it left", () => {
    const { state, sample } = fakeTree({ rss: 1735, pss: 760, count: 10 });
    sample();
    state.clock = 500;
    state.rss = 1900;
    // 165 MiB of growth, well inside the 878 MiB the reading left: no new read,
    // and the estimate counts the growth as if it were all private.
    expect(sample()).toMatchObject({ bytes: (760 + 165) * MiB });
    expect(sample()?.proportional).toBeUndefined();
    expect(state.pssReads).toBe(1);

    state.clock = 2_000;
    sample();
    expect(state.pssReads).toBe(2);
  });

  it("reads PSS again at once when the tree gains a process or grows past the room left", () => {
    const { state, sample } = fakeTree({ rss: 1735, pss: 760, count: 10 });
    sample();
    state.clock = 100;
    state.count = 11;
    sample();
    expect(state.pssReads).toBe(2);

    state.clock = 200;
    state.rss = 1735 + 900;
    state.pss = 1700;
    const over = sample();
    expect(state.pssReads).toBe(3);
    expect(over).toMatchObject({ bytes: 1700 * MiB, proportional: { bytes: 1700 * MiB } });
  });

  it("only ever puts a tree over the limit on a fresh PSS reading", () => {
    const { state, sample } = fakeTree({ rss: 1735, pss: 760, count: 10 });
    sample();
    for (let step = 1; step <= 40; step += 1) {
      state.clock = step * 250;
      state.rss = 1735 + step * 40;
      state.pss = 760 + step * 30;
      const reading = sample();
      if ((reading?.bytes ?? 0) > LIMIT) {
        expect(reading?.proportional?.bytes).toBe(state.pss * MiB);
      }
    }
  });

  it("falls back to the RSS sum when PSS cannot be read at all", () => {
    const measure: TreeMemoryMeasure = () => ({ rssBytes: 1700 * MiB, processCount: 4 });
    const sample = createGuardedTreeSampler({ limitBytes: LIMIT, measure });
    expect(sample(1)).toMatchObject({ bytes: 1700 * MiB });
  });
});
