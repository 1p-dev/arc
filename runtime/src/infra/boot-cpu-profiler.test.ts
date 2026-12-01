/**
 * Boot-window block attribution.
 *
 * The property that matters is the one the tenant did not have: when the loop
 * is held during boot, the log names the CODE that held it. So the live cases
 * here really do arm the profiler, really do block the loop inside a function
 * with a name nothing else in this repository uses, and assert that the name
 * and its file come back out of the lines the instrument prints. A suite built
 * entirely on fixtures would pin the wording and prove nothing about the
 * instrument.
 *
 * The fixture cases beside them pin the three decisions the live cases cannot
 * observe reliably: that self time is charged to the nearest APPLICATION frame
 * rather than to the `node:` leaf a block usually sits in, that a block is
 * sliced out of the profile by its own wall-clock window, and that the record
 * of blocks keeps the worst one when it overflows.
 *
 * The boot profiler's state lives on `globalThis`, so with file isolation
 * turned off (`PLAYER_ONE_TEST_NO_ISOLATE=1`) a suite that had already wound it
 * down would leave this one testing a pass-through. The slot is therefore
 * cleared before this file runs, which is what makes the open-step case
 * independent of file order.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOOT_BLOCK_ARM_THRESHOLD_MS,
  BOOT_BLOCK_ATTRIBUTION_MS,
  BOOT_CPU_HARD_CAP_MS,
  BOOT_CPU_QUIET_MS,
  BOOT_CPU_SAMPLING_INTERVAL_US,
  type BootCpuRecord,
  closeBootCpuWindow,
  type CpuProfile,
  describeCallFrame,
  describeRecordedBlock,
  isBootCpuProfilerRunning,
  MAX_RECORDED_BOOT_BLOCKS,
  observeBootLoopLag,
  readBootCpuRecord,
  recordedBootBlocks,
  resetBootCpuProfilerForTests,
  setBootCpuRecordPathForTests,
  shortenScriptUrl,
  shouldArmBootCpuProfiler,
  startBootCpuProfiler,
  summariseSampleWindow,
} from "./boot-cpu-profiler.js";
import { bootTime, setBootLogger, setBootTimingReportPathForTests } from "./boot-profiler.js";
import { startEventLoopMonitor, stopEventLoopMonitor } from "./event-loop-monitor.js";

/**
 * A name nothing else in this repository carries, so finding it in a log line
 * is proof the sampler saw this stack and not a coincidence.
 *
 * It burns in ~20 ms slices and RECURSES for the next one, which is not
 * decoration. A flat `while` loop is small enough for V8 to inline into its
 * caller once the caller is optimised, and a sampling profiler reads physical
 * stack frames: the second call in this suite was attributed to
 * `(anonymous) boot-cpu-profiler.test.ts:256`, the arrow that called it. The
 * frame survives the inliner here because the function calls itself. The same
 * effect is on every profile a tenant produces, and it is the argument for the
 * primary line charging self time to the nearest APPLICATION frame rather than
 * insisting on a leaf.
 */
function playerOneBootLoopAttributionProbeSpin(durationMs: number, until = Date.now() + durationMs): number {
  let accumulator = 0;
  const sliceEnd = Date.now() + 20;
  while (Date.now() < sliceEnd) {
    // Enough work between clock reads that the samples land here rather than
    // in Date.now, and enough that V8 cannot fold the loop away.
    for (let i = 1; i <= 20_000; i += 1) {
      accumulator += Math.sqrt(i + accumulator);
    }
  }
  if (Date.now() < until) {
    return accumulator + playerOneBootLoopAttributionProbeSpin(durationMs, until);
  }
  return accumulator;
}

/**
 * Whether a report line names the probe. The name is the proof the sampler saw
 * the probe's stack, but the recursion above does not always keep its frame:
 * on CI run 36019580720 (#817) V8 charged the probe's samples to the arrow that
 * called it, reported as `(anonymous) src/infra/boot-cpu-profiler.test.ts:534`,
 * while the same commit named the probe locally and on earlier runs. An
 * anonymous frame in THIS file is the same proof: nothing else in it holds the
 * loop for a second. Any other frame, or a line naming no frame, still fails.
 */
const PROBE_FRAME = /playerOneBootLoopAttributionProbeSpin|\(anonymous\) src\/infra\/boot-cpu-profiler\.test\.ts:\d+/;
function namesTheProbe(line: string | undefined): boolean {
  return line !== undefined && PROBE_FRAME.test(line);
}

const warnings: string[] = [];
const infos: string[] = [];
const log = {
  warn: (message: string) => warnings.push(message),
  info: (message: string) => infos.push(message),
};

/**
 * The record lives under the state dir in production. Here it is pinned to a
 * temp file so the suite proves the real read and the real write rather than
 * whatever the test environment's HOME happens to resolve to.
 */
let recordDir = "";
function recordPath(): string {
  return path.join(recordDir, "boot-cpu-record.json");
}

/**
 * A previous boot bad enough to buy this one a profile. Most of the cases below
 * exercise the ARMED instrument, and after this change that is a boot which
 * follows a bad one -- so they set up the condition rather than assume it.
 */
function seedBadPreviousBoot(maxBootBlockMs = 9073): void {
  fs.writeFileSync(
    recordPath(),
    JSON.stringify({ bootAt: new Date().toISOString(), maxBootBlockMs, attributed: false } satisfies BootCpuRecord),
  );
}

beforeAll(() => {
  delete (globalThis as Record<string, unknown>).__playerOneBootProfiler;
  setBootLogger({ info: () => {}, warn: () => {} });
  setBootTimingReportPathForTests(`${process.env.TMPDIR ?? "/tmp"}/player-one-boot-cpu-profiler-test.json`);
  recordDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-boot-cpu-record-"));
  setBootCpuRecordPathForTests(recordPath());
});

beforeEach(() => {
  resetBootCpuProfilerForTests();
  fs.rmSync(recordPath(), { force: true });
  seedBadPreviousBoot();
  warnings.length = 0;
  infos.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  resetBootCpuProfilerForTests();
  stopEventLoopMonitor();
});

afterAll(() => {
  resetBootCpuProfilerForTests();
  setBootCpuRecordPathForTests(null);
  fs.rmSync(recordDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

describe("naming a frame", () => {
  it("anchors a bundled chunk on dist/ and drops the content hash", () => {
    // The deployed gateway is a code-split bundle, so every frame in a tenant's
    // profile carries a hash that changes with the build. Left in, the same
    // function reads as a different one on the next release.
    expect(shortenScriptUrl("file:///app/dist/subsystem-p7bpNfCI.js")).toBe("dist/subsystem.js");
    expect(shortenScriptUrl("file:///app/dist/gateway-cli-B4G1Y-ZP.js")).toBe("dist/gateway-cli.js");
  });

  it("leaves a lower-case eight-character segment alone", () => {
    // The control for the rule above: rolldown's hashes are mixed case, and an
    // honest name can be eight characters. `my-resolver.js` must survive.
    expect(shortenScriptUrl("file:///app/dist/my-resolver.js")).toBe("dist/my-resolver.js");
  });

  it("anchors a dependency on its package and a source file on src/", () => {
    expect(shortenScriptUrl("file:///app/node_modules/ajv/dist/compile/codegen/index.js")).toBe(
      "nm:ajv/dist/compile/codegen/index.js",
    );
    expect(shortenScriptUrl("file:///home/x/runtime/src/skills/sync.ts")).toBe("src/skills/sync.ts");
    // Our own package installed from npm reads as our dist, hash stripped; any other package stays nm:.
    expect(shortenScriptUrl("file:///home/op/.npm-global/lib/node_modules/player-one/dist/store-BVsQ3faE.js")).toBe(
      "dist/store.js",
    );
    expect(shortenScriptUrl("file:///srv/node_modules/player-one-helper/dist/index.js")).toBe(
      "nm:player-one-helper/dist/index.js",
    );
    expect(shortenScriptUrl("node:fs")).toBe("node:fs");
  });

  it("prints the protocol's zero-based line one-based, and a builtin as native", () => {
    expect(describeCallFrame({ functionName: "loadIndex", url: "file:///a/src/x.ts", lineNumber: 211 })).toBe(
      "loadIndex src/x.ts:212",
    );
    expect(describeCallFrame({ functionName: "parse", url: "", lineNumber: 0 })).toBe("parse (native)");
    expect(describeCallFrame({ functionName: "", url: "file:///a/src/x.ts", lineNumber: 0 })).toBe(
      "(anonymous) src/x.ts:1",
    );
  });
});

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

const NODES = [
  { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2, 4] },
  {
    id: 2,
    callFrame: { functionName: "loadSkillIndex", url: "file:///a/src/skills/sync.ts", lineNumber: 41 },
    children: [3, 6],
  },
  { id: 3, callFrame: { functionName: "readFileSync", url: "node:fs", lineNumber: 440 } },
  { id: 4, callFrame: { functionName: "somethingElse", url: "file:///a/src/other.ts", lineNumber: 9 } },
  { id: 5, callFrame: { functionName: "(idle)", url: "", lineNumber: -1 } },
  // A native builtin: node:sqlite's `StatementSync.all`, an fs binding, JSON.parse.
  { id: 6, callFrame: { functionName: "all", url: "", lineNumber: -1 } },
  // A dependency frame under our own: chokidar's walk, asked for by somethingElse.
  {
    id: 7,
    callFrame: { functionName: "_addToNodeFs", url: "file:///a/node_modules/chokidar/handler.js", lineNumber: 566 },
  },
];
NODES[3].children = [7];

/** A profile of consecutive 10 ms samples, in the order the segments are given. */
function profileOf(segments: Array<{ node: number; samples: number }>): CpuProfile {
  const samples: number[] = [];
  const timeDeltas: number[] = [];
  for (const segment of segments) {
    for (let i = 0; i < segment.samples; i += 1) {
      samples.push(segment.node);
      timeDeltas.push(10_000);
    }
  }
  return { nodes: NODES, startTime: 0, endTime: samples.length * 10_000, samples, timeDeltas };
}

describe("summarising a window", () => {
  it("names the repository frame above a dependency as the owner, and skips the owners line when ours already heads the self line", () => {
    // The tenant's chokidar walk read `_addToNodeFs nm:chokidar/handler.js`
    // for 3.9 s and jiti's resolver for 2.2 s: the dependency that ran, with
    // no line saying which of our functions asked. Owners charge every
    // repository frame on the stack.
    const summary = summariseSampleWindow(profileOf([{ node: 7, samples: 100 }]), 0, 1_000_000);
    expect(summary.app[0]).toEqual({ label: "_addToNodeFs nm:chokidar/handler.js:567", ms: 1000 });
    expect(summary.owners).toEqual([{ label: "somethingElse src/other.ts:10", ms: 1000 }]);
    const lines = describeRecordedBlock(profileOf([{ node: 7, samples: 100 }]), 1_000, {
      index: 1,
      lagMs: 1_000,
      endedAtMs: 1_000,
      endedAtUptimeS: 1,
      openSteps: [],
    });
    expect(lines[1]).toBe(
      "[event-loop] boot cpu block #1: on the stack for the longest, of our own code -- somethingElse src/other.ts:10 1000ms",
    );
    // Our own frame at the head of the self line: no owners line, it would repeat it.
    const ours = describeRecordedBlock(profileOf([{ node: 3, samples: 100 }]), 1_000, {
      index: 2,
      lagMs: 1_000,
      endedAtMs: 1_000,
      endedAtUptimeS: 1,
      openSteps: [],
    });
    expect(ours.some((line) => line.includes("of our own code"))).toBe(false);
  });

  it("charges self time to the nearest application frame above a node: leaf", () => {
    // A block's leaf sample is nearly always `node:fs`, `node:internal/modules`
    // or the collector. A line that names the syscall names nobody, which is
    // the failure this whole instrument exists to end.
    const summary = summariseSampleWindow(profileOf([{ node: 3, samples: 100 }]), 0, 1_000_000);

    expect(summary.app[0]).toEqual({ label: "loadSkillIndex src/skills/sync.ts:42", ms: 1000 });
    expect(summary.other[0]).toEqual({ label: "readFileSync node:fs:441", ms: 1000 });
    expect(summary.otherMs).toBe(1000);
  });

  it("charges a native builtin to the application frame that called it", () => {
    // `all (native)` is node:sqlite reading rows; the code that asked for
    // them is one frame up. Naming the builtin named nobody: on tenant-1a2b3c4e at
    // 0.3.249 a 19 s block read `all (native) 17642ms` and the store method
    // that paged every namespace was left off the line.
    const summary = summariseSampleWindow(profileOf([{ node: 6, samples: 100 }]), 0, 1_000_000);

    expect(summary.app[0]).toEqual({ label: "loadSkillIndex src/skills/sync.ts:42", ms: 1000 });
    expect(summary.other[0]).toEqual({ label: "all (native)", ms: 1000 });
  });

  it("reads only its own window, offset back from the profile's end", () => {
    // 300 samples of one frame, then the block, then 200 more: asked for the
    // second of profile that sits 2s from the end, it must see the block alone.
    const profile = profileOf([
      { node: 4, samples: 300 },
      { node: 3, samples: 100 },
      { node: 4, samples: 200 },
    ]);

    const summary = summariseSampleWindow(profile, 2_000_000, 3_000_000);

    expect(summary.samples).toBe(100);
    expect(summary.coveredMs).toBe(1000);
    expect(summary.app.map((frame) => frame.label)).toEqual(["loadSkillIndex src/skills/sync.ts:42"]);
  });

  it("skips idle rather than bucketing it, and still keeps the window aligned", () => {
    // Idle is not a holder, and over a whole boot window it is the largest
    // bucket by far: the first reading of the whole-window line on this box put
    // 16671ms of idle at the top and the answer below it.
    const profile = profileOf([
      { node: 3, samples: 100 },
      { node: 5, samples: 200 },
    ]);

    const wholeWindow = summariseSampleWindow(profile, 0, Number.MAX_SAFE_INTEGER);
    expect(wholeWindow.app.map((frame) => frame.label)).toEqual(["loadSkillIndex src/skills/sync.ts:42"]);
    expect(wholeWindow.coveredMs).toBe(1000);

    // ...and the idle samples still advance the offset, so a window measured
    // back past them lands on the same samples it would have without them.
    const pastTheIdle = summariseSampleWindow(profile, 2_000_000, 3_000_000);
    expect(pastTheIdle.samples).toBe(100);
  });

  it("survives a profile with no samples at all", () => {
    const empty: CpuProfile = { nodes: [], startTime: 0, endTime: 0, samples: [], timeDeltas: [] };
    const summary = summariseSampleWindow(empty, 0, 1_000_000);

    expect(summary.app).toEqual([]);
    expect(summary.samples).toBe(0);
  });
});

describe("the lines a recorded block gets", () => {
  const block = {
    index: 4,
    endedAtMs: 1_000_000,
    endedAtUptimeS: 68.4,
    lagMs: 1000,
    openSteps: ["skills-sync", "prompt-mode:enforce"],
  };
  // The profile was stopped 2s after the block ended, so the block's window
  // sits 2000-3000ms back from the profile's end.
  const profile = profileOf([
    { node: 4, samples: 300 },
    { node: 3, samples: 100 },
    { node: 4, samples: 200 },
  ]);

  it("names the block, its frames and the boot steps that were open", () => {
    const lines = describeRecordedBlock(profile, block.endedAtMs + 2000, block);

    expect(lines[0]).toBe(
      "[event-loop] boot cpu block #4: blocked 1000ms, ended at +68.4s, " +
        "boot steps open: skills-sync, prompt-mode:enforce -- loadSkillIndex src/skills/sync.ts:42 1000ms",
    );
  });

  it("puts node internals, the VM and the collector on a second line", () => {
    const lines = describeRecordedBlock(profile, block.endedAtMs + 2000, block);

    expect(lines[1]).toBe(
      "[event-loop] boot cpu block #4: 1000ms of it inside node internals, the VM or GC -- readFileSync node:fs:441 1000ms",
    );
  });

  it("does not cry truncation over a sample or two at the edges", () => {
    // The block is measured by the monitor's clock and covered by the sampler's,
    // and they disagree by a sample at each edge. Announcing that as a shortfall
    // on every line would train a reader to ignore the words that matter when a
    // window really is truncated.
    const lines = describeRecordedBlock(profile, block.endedAtMs + 2000, { ...block, lagMs: 1020 });

    expect(lines[0]).not.toContain("only");
  });

  it("says so when the profile does not reach the block's window", () => {
    // A block older than the profile is not a silent zero: the reading has to
    // say it has no samples rather than imply the block cost nothing.
    const lines = describeRecordedBlock(profile, block.endedAtMs + 60_000, block);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no samples: the profile did not cover that window");
  });

  it("omits the open-steps clause when boot had none in flight", () => {
    const lines = describeRecordedBlock(profile, block.endedAtMs + 2000, { ...block, openSteps: [] });

    expect(lines[0]).not.toContain("boot steps open");
  });
});

// ---------------------------------------------------------------------------
// The instrument
// ---------------------------------------------------------------------------

describe("the boot profiler", () => {
  it("is not running until it is armed, and answers nothing when it is not", () => {
    // This IS the cost of the instrument after boot: one null check per tick.
    expect(isBootCpuProfilerRunning()).toBe(false);
    expect(observeBootLoopLag(9073, true)).toBe("");
    expect(() => closeBootCpuWindow("test")).not.toThrow();
  });

  it("arms once, so an in-process reload never starts a second profile (#685)", () => {
    startBootCpuProfiler(log);
    const first = isBootCpuProfilerRunning();
    startBootCpuProfiler(log);
    startBootCpuProfiler(log);

    expect(first).toBe(true);
    expect(isBootCpuProfilerRunning()).toBe(true);
  });

  it("stays down once the window has closed, even if boot re-enters", () => {
    startBootCpuProfiler(log);
    closeBootCpuWindow("test");
    startBootCpuProfiler(log);

    expect(isBootCpuProfilerRunning()).toBe(false);
    expect(observeBootLoopLag(9073, true)).toBe("");
  });

  it("records a block over the threshold and ignores the bursts under it", () => {
    startBootCpuProfiler(log);

    expect(observeBootLoopLag(BOOT_BLOCK_ATTRIBUTION_MS - 1, true)).toBe("");
    const clause = observeBootLoopLag(2456, true);

    expect(clause).toContain("boot cpu block #1");
    expect(recordedBootBlocks()).toHaveLength(1);
    expect(recordedBootBlocks()[0]?.lagMs).toBe(2456);
  });

  it("keeps the worst block when the record overflows, and keeps its number", () => {
    // The record is bounded, and the one block that must survive a pathological
    // boot is the biggest one.
    startBootCpuProfiler(log);
    observeBootLoopLag(9073, true);
    for (let i = 0; i < MAX_RECORDED_BOOT_BLOCKS + 4; i += 1) {
      observeBootLoopLag(1000 + i, true);
    }

    const kept = recordedBootBlocks();
    expect(kept).toHaveLength(MAX_RECORDED_BOOT_BLOCKS);
    expect(kept[0]?.lagMs).toBe(9073);
    expect(kept[0]?.index).toBe(1);
  });

  it("closes the window once the loop has been quiet, and reports what it found", () => {
    startBootCpuProfiler(log);
    playerOneBootLoopAttributionProbeSpin(300);
    observeBootLoopLag(1200, true);

    // The quiet detector reads the wall clock; move it past the quiet window
    // rather than waiting ten seconds for it.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + BOOT_CPU_QUIET_MS + 1);
    observeBootLoopLag(0, false);

    expect(isBootCpuProfilerRunning()).toBe(false);
    expect(warnings[0]).toContain("boot cpu attribution (loop-quiet): 1 block(s)");
  });

  it("discards the profile without a report when nothing blocked", () => {
    // A stop costs five times a discard, and nobody reads a profile that has
    // nothing to explain.
    startBootCpuProfiler(log);
    closeBootCpuWindow("loop-quiet");

    expect(isBootCpuProfilerRunning()).toBe(false);
    expect(warnings).toEqual([]);
  });

  it("holds the boot window's shape: coarse sampling, a bounded window, a threshold of a second", () => {
    expect(BOOT_CPU_SAMPLING_INTERVAL_US).toBe(10_000);
    expect(BOOT_CPU_HARD_CAP_MS).toBe(180_000);
    expect(BOOT_CPU_QUIET_MS).toBe(10_000);
    expect(BOOT_BLOCK_ATTRIBUTION_MS).toBe(1000);
  });

  it("names the function that held the loop, and its file", () => {
    startBootCpuProfiler(log);
    const before = Date.now();
    playerOneBootLoopAttributionProbeSpin(1200);
    observeBootLoopLag(Date.now() - before, true);
    closeBootCpuWindow("test");

    const named = warnings.find((line) => line.startsWith("[event-loop] boot cpu block #1:"));
    expect(named).toBeDefined();
    expect(namesTheProbe(named)).toBe(true);
    expect(named).toContain("src/infra/boot-cpu-profiler.test.ts");
  });

  it("reads a probe frame V8 charged to its calling arrow as the probe, and nothing else (#817)", () => {
    expect(
      namesTheProbe(
        "[event-loop] boot cpu block #1: blocked 1302ms, ended at +3.1s -- (anonymous) src/infra/boot-cpu-profiler.test.ts:534 1251ms",
      ),
    ).toBe(true);
    expect(
      namesTheProbe(
        "[event-loop] boot cpu block #1: blocked 1302ms, ended at +3.1s -- playerOneBootLoopAttributionProbeSpin src/infra/boot-cpu-profiler.test.ts:70 1251ms",
      ),
    ).toBe(true);
    expect(
      namesTheProbe(
        "[event-loop] boot cpu block #1: blocked 1302ms, ended at +3.1s -- (anonymous) src/infra/other.ts:534 1251ms",
      ),
    ).toBe(false);
    expect(
      namesTheProbe("[event-loop] boot cpu block #1: blocked 1302ms, ended at +3.1s -- (garbage collector) 1251ms"),
    ).toBe(false);
    expect(namesTheProbe(undefined)).toBe(false);
  });

  it("reports the whole boot window as well as the blocks in it", () => {
    // "Why did the boot maximum grow 4420 -> 6320 -> 9073 ms" is answered by
    // where the boot spent its time, not by any single block.
    startBootCpuProfiler(log);
    playerOneBootLoopAttributionProbeSpin(1200);
    observeBootLoopLag(1200, true);
    closeBootCpuWindow("test");

    const whole = warnings.find((line) => line.startsWith("[event-loop] boot cpu, whole window"));
    expect(namesTheProbe(whole)).toBe(true);
  });
});

describe("the lag monitor's boot lines", () => {
  it("names the code that held the loop and the boot steps that were open", async () => {
    // End to end on real timers: the monitor's own interval, a real block, the
    // real sampler.
    //
    // The step is an ASYNC one held open across the block, which is the shape
    // of the tenant's 9 s window: five spans open, all of them async, none of
    // them able to say which synchronous slice held the thread.
    startBootCpuProfiler(log);
    startEventLoopMonitor(log);

    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const step = bootTime("boot-cpu-monitor-probe", () => held);

    await new Promise((resolve) => setTimeout(resolve, 250));
    playerOneBootLoopAttributionProbeSpin(1400);
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await step;
    closeBootCpuWindow("test");

    const blocked = warnings.find((line) => line.startsWith("[event-loop] blocked for"));
    expect(blocked).toBeDefined();
    expect(blocked).toContain("boot steps open: boot-cpu-monitor-probe");
    expect(blocked).toContain("boot cpu block #1, named when the boot window closes");

    const named = warnings.find((line) => line.startsWith("[event-loop] boot cpu block #1:"));
    expect(named).toBeDefined();
    expect(namesTheProbe(named)).toBe(true);
    expect(named).toContain("src/infra/boot-cpu-profiler.test.ts");
  });

  it("says nothing extra once the instrument has closed", async () => {
    // The control for the case above, and the proof that the turn-time line is
    // unchanged: same block, no armed profiler, no boot clause of any kind.
    startEventLoopMonitor(log);

    await new Promise((resolve) => setTimeout(resolve, 250));
    playerOneBootLoopAttributionProbeSpin(1400);
    await new Promise((resolve) => setTimeout(resolve, 500));

    const blocked = warnings.find((line) => line.startsWith("[event-loop] blocked for"));
    expect(blocked).toBeDefined();
    expect(blocked).not.toContain("boot cpu");
    expect(blocked).not.toContain("boot steps open");
    expect(warnings.filter((line) => line.includes("boot cpu"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The arming policy and the record it reads
// ---------------------------------------------------------------------------

describe("deciding whether this boot pays for a profile", () => {
  // The inputs the decision has, and the one that says yes. The instance pays
  // for one diagnostic boot per bad boot: a fleet that never blocks never
  // profiles, and a boot that follows a bad one profiles whether or not that
  // bad boot named its own blocks -- it is a different boot, and on the tenant
  // it was the boot after a profiled one that carried the release's worst
  // block with nothing named (0.3.244, abnormality 7).
  function record(over: Partial<BootCpuRecord>): BootCpuRecord {
    return { bootAt: "2026-09-07T09:49:39.000Z", maxBootBlockMs: 0, attributed: false, ...over };
  }

  it("says on the log why the boot it arms is the expensive one", () => {
    // Info rather than warn: nothing is wrong. The point is that the extra
    // seconds this boot costs are attributable to a decision in the log that
    // made them, not read as a regression on the next release.
    startBootCpuProfiler(log);

    expect(isBootCpuProfilerRunning()).toBe(true);
    expect(infos).toEqual([
      "[event-loop] boot cpu profiler armed: the last boot blocked for 9073ms with nothing named",
    ]);
  });

  it("does not arm when there is no record of the last boot", () => {
    expect(shouldArmBootCpuProfiler(null)).toBe(false);
  });

  it("does not arm when the last boot's worst block was under the threshold", () => {
    expect(shouldArmBootCpuProfiler(record({ maxBootBlockMs: BOOT_BLOCK_ARM_THRESHOLD_MS - 1 }))).toBe(false);
  });

  it("arms when the last boot blocked at the threshold with nothing named", () => {
    expect(shouldArmBootCpuProfiler(record({ maxBootBlockMs: BOOT_BLOCK_ARM_THRESHOLD_MS }))).toBe(true);
  });

  it("arms again when that block was already named: the next boot is a different boot", () => {
    // The record's `attributed` is what that boot did; it is not a reason for
    // this boot to go unread. The old rule read it as one, and the 0.3.244
    // boot of tenant-1a2b3c4e, following a profiled boot, left its 8580 ms block
    // unnamed (private-repo/1p/plans/event-loop-regression-210/PLAN.md saw the same latch at
    // 0.3.208 to 0.3.210).
    expect(shouldArmBootCpuProfiler(record({ maxBootBlockMs: 9073, attributed: true }))).toBe(true);
  });

  it("does not arm after a named boot either when its worst block was under the threshold", () => {
    // The control: the flag is not what arms a boot, and neither is a boot
    // that merely ran a profile.
    expect(
      shouldArmBootCpuProfiler(record({ maxBootBlockMs: BOOT_BLOCK_ARM_THRESHOLD_MS - 1, attributed: true })),
    ).toBe(false);
  });

  it("reads an unreadable record as no record, so a torn file cannot arm a boot", () => {
    fs.writeFileSync(recordPath(), "{ this is not json");

    expect(readBootCpuRecord()).toBeNull();

    startBootCpuProfiler(log);

    expect(isBootCpuProfilerRunning()).toBe(false);
  });

  it("arms after a boot whose blocks were named, and says so on the log", () => {
    fs.writeFileSync(
      recordPath(),
      JSON.stringify({ bootAt: "2026-09-16T15:48:43.801Z", maxBootBlockMs: 6834, attributed: true }),
    );
    startBootCpuProfiler(log);

    expect(isBootCpuProfilerRunning()).toBe(true);
    expect(infos).toEqual([
      "[event-loop] boot cpu profiler armed: the last boot blocked for 6834ms and named its own frames; this boot names its own",
    ]);
    expect(observeBootLoopLag(2456, true)).toContain("boot cpu block #1, named when the boot window closes");
  });

  it("does not arm after a quiet boot, and says so on the line", () => {
    fs.writeFileSync(
      recordPath(),
      JSON.stringify({ bootAt: "2026-09-07T09:49:39.000Z", maxBootBlockMs: 1501, attributed: true }),
    );
    startBootCpuProfiler(log);

    // The free half runs in every boot: the block is still numbered and the
    // open steps are still named. Only the frames are missing, and the line
    // says why rather than going quiet.
    const clause = observeBootLoopLag(2456, true);

    expect(isBootCpuProfilerRunning()).toBe(false);
    expect(clause).toContain("boot cpu block #1");
    expect(clause).toContain("boot cpu profiler not armed (last boot max block 1501ms)");
  });
});

describe("the record a boot leaves for the next one", () => {
  it("carries attributed: true after a boot that named its blocks", () => {
    startBootCpuProfiler(log);
    playerOneBootLoopAttributionProbeSpin(1200);
    observeBootLoopLag(2456, true);
    closeBootCpuWindow("test");

    // The proof it really named them, so `attributed` is not a claim about
    // nothing: the frames are in the log beside the record.
    expect(warnings.some((line) => line.startsWith("[event-loop] boot cpu block") && namesTheProbe(line))).toBe(true);
    const written = readBootCpuRecord();
    expect(written?.attributed).toBe(true);
    expect(written?.maxBootBlockMs).toBe(2456);
    expect(Date.parse(written?.bootAt ?? "")).toBeGreaterThan(0);
  });

  it("carries the worst block and attributed: false after an unprofiled boot", () => {
    // The boot that buys the NEXT one a profile. Same window, no session, and
    // the worst block survives even though the record of blocks is bounded.
    fs.rmSync(recordPath(), { force: true });
    startBootCpuProfiler(log);
    observeBootLoopLag(1200, true);
    observeBootLoopLag(4820, true);
    closeBootCpuWindow("test");

    const written = readBootCpuRecord();
    expect(written?.maxBootBlockMs).toBe(4820);
    expect(written?.attributed).toBe(false);
    expect(shouldArmBootCpuProfiler(written)).toBe(true);
  });
});
