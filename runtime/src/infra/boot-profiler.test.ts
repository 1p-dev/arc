// Tests for the boot profiler.
//
// Its job is to be trustworthy about where startup time and memory went, and
// the two rules that make it trustworthy are easy to break by accident:
// first-occurrence-only recording, which is what keeps the report a cold-boot
// picture even though register() fires around six times per process, and
// pass-through wrapping, which is what lets the same helpers sit on runtime hot
// paths afterwards without adding anything.
//
// The report emit is exercised in one place only -- the wind-down cases at the
// bottom, which point the report at a scratch file first, because the real one
// is the single file a live gateway rewrites on every boot.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOOT_STEPS_WAIT_CAP_MS,
  bootEmitNow,
  bootRecord,
  bootRun,
  bootStartOffsetMs,
  bootTime,
  bootTimeLate,
  bootTimeSync,
  bootTimingReportPath,
  formatPluginWindowCpu,
  heapSnapshotPath,
  openBootStepNames,
  openBootWorkNames,
  setBootLogger,
  setBootTimingReportPathForTests,
  waitForBootStepsToClose,
  type BootSpan,
  type BootStepsWait,
} from "./boot-profiler.js";
import { recordCoreBootMark } from "./core-boot-marks.js";

const lines: string[] = [];
/** Every call the profiler made, before a multi-line record is split into `lines`. */
const records: string[] = [];
const logger = {
  info: (m: string) => {
    records.push(m);
    lines.push(...m.split("\n"));
  },
  warn: (m: string) => {
    records.push(`WARN ${m}`);
    lines.push(`WARN ${m}`);
  },
};

// Span names are recorded once per PROCESS, so every case needs its own.
let seq = 0;
const spanName = (label: string) => `test-${label}-${(seq += 1)}`;

const started = (name: string) => lines.filter((l) => l.startsWith(`[boot] start name=${name} `));
const done = (name: string) => lines.filter((l) => l.startsWith(`[boot] done name=${name} `));

beforeEach(() => {
  setBootLogger(logger);
  lines.length = 0;
});

describe("timing a step", () => {
  it("returns what the step returned", async () => {
    expect(bootTimeSync(spanName("sync-value"), () => 42)).toBe(42);
    await expect(bootTime(spanName("async-value"), async () => "ok")).resolves.toBe("ok");
  });

  it("logs a start line before the step and a done line after", () => {
    const name = spanName("lines");
    bootTimeSync(name, () => undefined);
    expect(started(name)).toHaveLength(1);
    expect(done(name)).toHaveLength(1);
  });

  it("reports wall, cpu, both memory deltas and the resulting rss", () => {
    // heapDelta earns its place next to rssDelta: a span that grows RSS but not
    // heapUsed is doing native or transient-reservation work rather than
    // retaining live JS, and that distinction is the whole point of the report.
    const name = spanName("fields");
    bootTimeSync(name, () => undefined);
    const line = done(name)[0];
    expect(line).toMatch(/wall=\d+ms/);
    expect(line).toMatch(/cpu=\d+ms/);
    expect(line).toMatch(/rssΔ=[+-][\d.]+MB/);
    expect(line).toMatch(/heapΔ=[+-][\d.]+MB/);
    expect(line).toMatch(/rss=[\d.]+MB/);
    expect(line).not.toContain("status=fail");
  });

  it("re-throws the step's error and marks the span failed", () => {
    const name = spanName("throws");
    expect(() =>
      bootTimeSync(name, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(done(name)[0]).toContain("status=fail");
  });

  it("re-throws from an async step too", async () => {
    const name = spanName("async-throws");
    await expect(
      bootTime(name, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(done(name)[0]).toContain("status=fail");
  });
});

describe("first-occurrence recording", () => {
  it("logs a repeat of the same span name neither at start nor at done", () => {
    // register() fires around six times per process. Without this the report
    // would show the same subsystem six times and the cold-boot picture would
    // be gone.
    const name = spanName("repeat");
    bootTimeSync(name, () => undefined);
    bootTimeSync(name, () => undefined);
    bootTimeSync(name, () => undefined);
    expect(started(name)).toHaveLength(1);
    expect(done(name)).toHaveLength(1);
  });

  it("still runs the step on every call", () => {
    const name = spanName("repeat-runs");
    let calls = 0;
    const run = () => bootTimeSync(name, () => (calls += 1));
    run();
    run();
    expect(calls).toBe(2);
  });

  it("keeps different names apart", () => {
    const a = spanName("distinct-a");
    const b = spanName("distinct-b");
    bootTimeSync(a, () => undefined);
    bootTimeSync(b, () => undefined);
    expect(done(a)).toHaveLength(1);
    expect(done(b)).toHaveLength(1);
  });
});

describe("bootRecord", () => {
  it("accepts a pre-measured span and logs it like a timed one", () => {
    const name = spanName("recorded");
    bootRecord({ name, wallMs: 1234 });
    expect(done(name)[0]).toContain("wall=1234ms");
  });

  it("defaults the fields the caller did not measure", () => {
    const name = spanName("recorded-defaults");
    bootRecord({ name, wallMs: 10 });
    const line = done(name)[0];
    expect(line).toContain("cpu=0ms");
    expect(line).toContain("rssΔ=+0MB");
    expect(line).toContain("heapΔ=+0MB");
    expect(line).toMatch(/rss=[\d.]+MB/);
  });

  it("carries a failed status through", () => {
    const name = spanName("recorded-fail");
    bootRecord({ name, wallMs: 5, status: "fail", error: "warmup timed out" });
    expect(done(name)[0]).toContain("status=fail");
  });

  it("does not log a name a timed span already recorded", () => {
    const name = spanName("recorded-dup");
    bootTimeSync(name, () => undefined);
    lines.length = 0;
    bootRecord({ name, wallMs: 99 });
    expect(done(name)).toEqual([]);
  });
});

describe("bootRun", () => {
  it("returns the task's value and records it", async () => {
    const name = spanName("gated");
    await expect(bootRun(name, async () => "done")).resolves.toBe("done");
    expect(done(name)).toHaveLength(1);
  });

  it("bounds how many tasks run at once", async () => {
    // Twelve heavy boot tasks fired at once inflated every wall time three to
    // five times over through mutual contention; the bound is why the numbers
    // in the report mean anything.
    const previous = process.env.EASY_BOOT_CONCURRENCY;
    process.env.EASY_BOOT_CONCURRENCY = "1";
    try {
      let live = 0;
      let peak = 0;
      const task = async () => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 5));
        live -= 1;
      };
      await Promise.all([
        bootRun(spanName("gated-a"), task),
        bootRun(spanName("gated-b"), task),
        bootRun(spanName("gated-c"), task),
      ]);
      expect(peak).toBe(1);
    } finally {
      if (previous === undefined) {
        delete process.env.EASY_BOOT_CONCURRENCY;
      } else {
        process.env.EASY_BOOT_CONCURRENCY = previous;
      }
    }
  });

  it("runs everything at once when the bound is disabled", async () => {
    const previous = process.env.EASY_BOOT_CONCURRENCY;
    process.env.EASY_BOOT_CONCURRENCY = "0";
    try {
      let live = 0;
      let peak = 0;
      const task = async () => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 5));
        live -= 1;
      };
      await Promise.all([
        bootRun(spanName("unbounded-a"), task),
        bootRun(spanName("unbounded-b"), task),
        bootRun(spanName("unbounded-c"), task),
      ]);
      expect(peak).toBe(3);
    } finally {
      if (previous === undefined) {
        delete process.env.EASY_BOOT_CONCURRENCY;
      } else {
        process.env.EASY_BOOT_CONCURRENCY = previous;
      }
    }
  });
});

describe("the logger", () => {
  it("ignores a sink with neither info nor warn, rather than going silent", () => {
    const name = spanName("bad-sink");
    setBootLogger({} as never);
    bootTimeSync(name, () => undefined);
    expect(done(name)).toHaveLength(1);
  });
});

/**
 * A profiler state of the case's own, and a scratch report file, for a case
 * that reads a printed summary.
 *
 * The summary table prints at most five times per state (MAX_TABLE_PRINTS),
 * and the state lives on globalThis. Every earlier emit spends a print: the
 * ones before in this file, a settle emit a span scheduled three seconds
 * earlier, and in a runner that shares a worker between files, any other
 * file's. When the prints were spent the emit wrote `[boot] report updated`
 * instead and the case read an empty summary (runtime-unit, 2026-09-28).
 */
function useFreshProfilerState(): void {
  let saved: unknown;
  let dir: string;
  beforeEach(() => {
    const g = globalThis as Record<string, unknown>;
    saved = g.__easyBootProfiler;
    delete g.__easyBootProfiler;
    dir = mkdtempSync(path.join(os.tmpdir(), "boot-profiler-summary-"));
    setBootTimingReportPathForTests(path.join(dir, "boot-timing.json"));
    setBootLogger(logger);
  });
  afterEach(() => {
    const g = globalThis as Record<string, unknown>;
    if (saved === undefined) {
      delete g.__easyBootProfiler;
    } else {
      g.__easyBootProfiler = saved;
    }
    setBootTimingReportPathForTests(path.join(os.tmpdir(), "easy-boot-timing.json"));
    rmSync(dir, { recursive: true, force: true });
  });
}

/**
 * The 0.3.201 shakedown's N11 read the boot summary's `cpu` and `rssΔ` columns
 * as each step's own cost, and they are not: they are `process.cpuUsage()` and
 * RSS deltas taken over a span's wall window, which only attributes to the step
 * while boot runs its steps one at a time. That boot ran 33 spans from +20081
 * to +35848 with `lastEnd=+48838` and `cpuTotal=85434ms` -- more CPU than the
 * window holds, because overlapping process-wide deltas were summed -- and the
 * table invited the reading that `model-routing-check` had spent 31,950 ms of
 * CPU and 318 MB of RSS, when what it does on a converged instance is walk the
 * config, find no edits and skip the write.
 *
 * So the summary must say which rows overlapped and that on those rows the wall
 * is the only number that belongs to the step.
 */
describe("the summary tells overlapping spans from sequential ones", () => {
  useFreshProfilerState();

  it("marks every overlapping row and prints the caveat once", () => {
    const first = spanName("overlap-a");
    const second = spanName("overlap-b");
    const alone = spanName("overlap-c");
    // Two windows that intersect, and one that starts after both have ended.
    // Offsets far past process uptime, so the spans earlier cases in this file
    // left behind (recorded at real offsets) cannot overlap these.
    bootRecord({ name: first, startOffsetMs: 8_000_000, wallMs: 500, cpuMs: 900 });
    bootRecord({ name: second, startOffsetMs: 8_000_200, wallMs: 500, cpuMs: 900 });
    bootRecord({ name: alone, startOffsetMs: 9_000_000, wallMs: 100, cpuMs: 10 });

    lines.length = 0;
    bootEmitNow("overlap-test");

    const note = lines.filter((l) => l.startsWith("[boot] NOTE "));
    expect(note).toHaveLength(1);
    expect(note[0]).toContain("spans overlapped in time (marked ~)");
    expect(note[0]).toContain("Wall is the only per-span number");

    const rowFor = (name: string) => lines.filter((l) => l.includes(` ${name} `) || l.includes(`  ${name}`));
    // Three views of the same table, so each span appears three times.
    expect(rowFor(first).every((l) => l.endsWith(" ~"))).toBe(true);
    expect(rowFor(second).every((l) => l.endsWith(" ~"))).toBe(true);
    expect(rowFor(alone).length).toBeGreaterThan(0);
    expect(rowFor(alone).some((l) => l.endsWith(" ~"))).toBe(false);
  });

  it("prints the whole summary as one log record, header and all three views", () => {
    // One record, not one per row (#824): the summary is three sorted copies of
    // every span, printed at ready and again on each settle, and a call per row
    // paid the logger's per-line cost ~150 times in one synchronous loop.
    const name = spanName("one-record");
    bootRecord({ name, startOffsetMs: 11_000_000, wallMs: 100 });

    records.length = 0;
    lines.length = 0;
    bootEmitNow("one-record-test");

    const summaries = records.filter((r) => r.startsWith("[boot] ===== boot timing summary (reason=one-record-test)"));
    expect(summaries).toHaveLength(1);
    const summary = summaries[0] ?? "";
    for (const view of [
      "[boot] -- by wall time --",
      "[boot] -- by RSS delta (memory) --",
      "[boot] -- by CPU time --",
    ]) {
      expect(summary).toContain(`\n${view}\n`);
    }
    // Three views of the same table, so the span is in the one record three times.
    expect(summary.split("\n").filter((row) => row.includes(` ${name} `))).toHaveLength(3);
    // ...and nothing else from the summary went out as a record of its own.
    expect(records.filter((r) => r.startsWith("[boot] -- ") || r.startsWith("  "))).toEqual([]);
  });

  it("says nothing when every span ran on its own", () => {
    // The control. A boot that really did run one step at a time has honest
    // cpu and rssΔ columns, and must not be told otherwise.
    const one = spanName("serial-a");
    const two = spanName("serial-b");
    bootRecord({ name: one, startOffsetMs: 10_000_000, wallMs: 100 });
    bootRecord({ name: two, startOffsetMs: 10_000_100, wallMs: 100 });

    lines.length = 0;
    bootEmitNow("serial-test");

    // Only these two spans are in this assertion's own rows; earlier cases in
    // this file leave their spans behind, so the NOTE itself may fire for them.
    const rowFor = (name: string) => lines.filter((l) => l.includes(name));
    expect(rowFor(one).length).toBeGreaterThan(0);
    expect(rowFor(one).some((l) => l.endsWith(" ~"))).toBe(false);
    expect(rowFor(two).some((l) => l.endsWith(" ~"))).toBe(false);
  });
});

/**
 * The `[core-boot]` marks ride in the summary (restoring them after they went
 * silent in 0.3.253). They print as lines only with EASY_BOOT_MARKS=1, and
 * nothing else carried them, so no boot said where the window between process
 * start and the first plugin went: ~11 s unattributed on ai.host.example.com at
 * 0.3.258. They are recorded on every boot and the summary prints them as ONE
 * line, which keeps the one-record summary of #824.
 */
describe("the summary carries the core boot marks", () => {
  useFreshProfilerState();

  it("prints every mark with its time and delta in the summary record, and writes them to the JSON", () => {
    recordCoreBootMark("marks-test-entry");
    recordCoreBootMark("marks-test-cli-entry");
    bootRecord({ name: spanName("with-marks"), startOffsetMs: 12_000_000, wallMs: 10 });

    records.length = 0;
    bootEmitNow("marks-test");

    const summary = records.find((r) => r.startsWith("[boot] ===== boot timing summary (reason=marks-test)")) ?? "";
    const markLines = summary
      .split("\n")
      .filter((line) => line.startsWith("[boot] core marks (ms since process start): "));
    expect(markLines).toHaveLength(1);
    expect(markLines[0]).toMatch(/marks-test-entry \+\d+/);
    expect(markLines[0]).toMatch(/marks-test-cli-entry \+\d+ \(\+\d+\)/);

    const report = JSON.parse(readFileSync(bootTimingReportPath(), "utf-8")) as { coreMarks?: { phase: string }[] };
    expect(report.coreMarks?.map((mark) => mark.phase)).toEqual(
      expect.arrayContaining(["marks-test-entry", "marks-test-cli-entry"]),
    );
  });
});

describe("the summary says how busy the process was since the plugin loaded", () => {
  // Span cpu cannot say it: spans overlap and each reads the whole process.
  // Since #878 time to ready is the back half's wall, and whether that wall is
  // work or waiting decides what can shorten it.
  useFreshProfilerState();

  it("prints the process CPU against the wall since the anchor on the header line", () => {
    bootRecord({ name: spanName("with-cpu"), startOffsetMs: 12_000_000, wallMs: 10 });

    records.length = 0;
    bootEmitNow("cpu-test");

    const header = (
      records.find((r) => r.startsWith("[boot] ===== boot timing summary (reason=cpu-test)")) ?? ""
    ).split("\n")[0];
    expect(header).toMatch(/ pluginWindowCpu=\d+ms\/\d+ms$/);
  });

  it("measures from the anchor, and names nothing for a state built without one", () => {
    const cpuNow = () => {
      const usage = process.cpuUsage();
      return usage.user + usage.system;
    };
    const anchorCpuMicros = cpuNow();
    const anchorOffsetMs = process.uptime() * 1000;
    // Burn CPU until the process has used 30 ms of it, whatever the wall.
    while (cpuNow() - anchorCpuMicros < 30_000) {
      Math.sqrt(Math.random());
    }
    const figure = formatPluginWindowCpu({ anchorOffsetMs, anchorCpuMicros }) ?? "";
    const [, cpu, wall] = /^pluginWindowCpu=(\d+)ms\/(\d+)ms$/.exec(figure) ?? [];
    expect(Number(cpu)).toBeGreaterThanOrEqual(30);
    expect(Number(wall)).toBeGreaterThan(0);
    expect(formatPluginWindowCpu({ anchorOffsetMs })).toBeNull();
  });
});

describe("bootStartOffsetMs", () => {
  it("reports the core time before the profiler was first reached", () => {
    const offset = bootStartOffsetMs();
    expect(typeof offset).toBe("number");
    expect(offset).toBeGreaterThanOrEqual(0);
  });
});

describe("the steps that are open right now", () => {
  // `spans` records a step when it FINISHES, and only the first time. The lag
  // monitor asks a different question, in the middle of the boot: which steps
  // are in flight? Five were open across the tenant's 9 s block at 0.3.204, and
  // the log could not say so.

  it("names an async step from the moment it starts until it settles", async () => {
    const name = spanName("open-async");
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const step = bootTime(name, () => held);
    expect(openBootStepNames()).toContain(name);

    release();
    await step;
    expect(openBootStepNames()).not.toContain(name);
  });

  it("names a synchronous step only while its body runs", () => {
    const name = spanName("open-sync");
    let insideTheStep: string[] = [];

    bootTimeSync(name, () => {
      insideTheStep = openBootStepNames();
    });

    expect(insideTheStep).toContain(name);
    expect(openBootStepNames()).not.toContain(name);
  });

  it("closes a step that threw", async () => {
    // Otherwise one failed boot step leaves a name in every later block line.
    const name = spanName("open-throws");
    await expect(
      bootTime(name, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(openBootStepNames()).not.toContain(name);
  });

  it("counts a name that is in flight twice, so a reload's second pass does not close the first", async () => {
    const name = spanName("open-twice");
    let releaseFirst = (): void => {};
    let releaseSecond = (): void => {};
    const first = bootTime(name, () => new Promise<void>((resolve) => (releaseFirst = resolve)));
    const second = bootTime(name, () => new Promise<void>((resolve) => (releaseSecond = resolve)));

    releaseFirst();
    await first;
    expect(openBootStepNames()).toContain(name);

    releaseSecond();
    await second;
    expect(openBootStepNames()).not.toContain(name);
  });
});

describe("readiness waits for the boot steps to close (#878)", () => {
  // The gateway wrote its readiness marker when the model catalogue loaded,
  // and on ai.host.example.com at 0.3.258 the boot's own steps ran on for 27 s after
  // that, with the loop blocked for 200 to 1700 ms at a time. Kubernetes
  // routed on the marker and both WebSocket connects in that window timed out
  // at 10 s. The warm-up now waits here before it writes the marker.

  /** A boot step the case opens and closes by hand. */
  function openStep(label: string, wrap: typeof bootTime = bootTime) {
    const name = spanName(label);
    let close = (): void => {};
    const step = wrap(name, () => new Promise<void>((resolve) => (close = resolve)));
    return {
      name,
      close: async () => {
        close();
        await step;
      },
    };
  }

  function track(wait: Promise<BootStepsWait>): { result: () => BootStepsWait | undefined } {
    let result: BootStepsWait | undefined;
    void wait.then((value) => (result = value));
    return { result: () => result };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns at once, and waits for nothing, when no boot step is open", async () => {
    await expect(waitForBootStepsToClose()).resolves.toEqual({
      openAtStart: [],
      stillOpen: [],
      waitedMs: 0,
      capped: false,
    });
  });

  it("holds while a boot step is open and returns once it has closed", async () => {
    const step = openStep("wait-open");
    const wait = track(waitForBootStepsToClose());

    await vi.advanceTimersByTimeAsync(20_000);
    expect(wait.result()).toBeUndefined();

    await step.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(wait.result()).toMatchObject({ openAtStart: [step.name], stillOpen: [], capped: false });
    expect(wait.result()?.waitedMs).toBeLessThan(21_000);
  });

  it("is bounded: a step that never closes costs the cap and is named, not the life of the process", async () => {
    expect(BOOT_STEPS_WAIT_CAP_MS).toBe(60_000);
    const stuck = openStep("wait-stuck");
    const wait = track(waitForBootStepsToClose());

    await vi.advanceTimersByTimeAsync(BOOT_STEPS_WAIT_CAP_MS - 250);
    expect(wait.result()).toBeUndefined();

    await vi.advanceTimersByTimeAsync(250);
    expect(wait.result()).toMatchObject({ stillOpen: [stuck.name], capped: true, waitedMs: BOOT_STEPS_WAIT_CAP_MS });

    await stuck.close();
  });

  it("does not end the wait in the gap between one step closing and the next starting", async () => {
    // prompt-mode:enforce closed at 38.868 and core-agents:provision opened
    // at 38.870; one empty poll between them is not the end of the boot.
    const first = openStep("wait-chain-first");
    const wait = track(waitForBootStepsToClose());

    await first.close();
    await vi.advanceTimersByTimeAsync(250);
    const second = openStep("wait-chain-second");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wait.result()).toBeUndefined();

    await second.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(wait.result()).toMatchObject({ openAtStart: [first.name], stillOpen: [], capped: false });
  });

  it("does not wait for a late step, which runs after boot on purpose, but the lag monitor still names it", async () => {
    const late = openStep("wait-late", bootTimeLate);

    await expect(waitForBootStepsToClose()).resolves.toMatchObject({ openAtStart: [], waitedMs: 0 });
    expect(openBootWorkNames()).not.toContain(late.name);
    expect(openBootStepNames()).toContain(late.name);

    await late.close();
  });
});

describe("heapSnapshotPath", () => {
  it("resolves through the OS temp directory rather than a literal", () => {
    expect(heapSnapshotPath(1600)).toBe(path.join(os.tmpdir(), "heap-peak-1600MB.heapsnapshot"));
  });

  it("rounds the reading, so the name is a file name and not a float", () => {
    expect(path.basename(heapSnapshotPath(1523.7))).toBe("heap-peak-1524MB.heapsnapshot");
  });
});

describe("after boot winds down", () => {
  // The profiler stops 30s after gateway-warmup reports ready. Everything the
  // runtime does from then on runs through the same wrappers, so stopping is
  // what keeps them free -- and it is also what made a delayed boot step
  // invisible. On ai.host.example.com 0.3.187 the `[boot] start` lines stopped at
  // 16:17:54, the report was last written at 16:18:01, and the
  // fold-heal:source-availability sweep ran at 16:18:11: it marked six rows in
  // the database with no start line, no done line and no span in the JSON.
  let dir: string;

  const report = (): { spans: BootSpan[] } => JSON.parse(readFileSync(bootTimingReportPath(), "utf-8"));

  beforeAll(() => {
    // Its own profiler state, so stopping it cannot leak into a sibling file
    // sharing this worker, and its own report file.
    delete (globalThis as Record<string, unknown>).__easyBootProfiler;
    dir = mkdtempSync(path.join(os.tmpdir(), "boot-profiler-"));
    setBootTimingReportPathForTests(path.join(dir, "boot-timing.json"));
    setBootLogger(logger);
    // One span, then the wind-down the hard stop performs.
    bootTimeSync(spanName("before-stop"), () => undefined);
    bootEmitNow("hard-stop");
  });

  afterAll(() => {
    delete (globalThis as Record<string, unknown>).__easyBootProfiler;
    setBootTimingReportPathForTests(path.join(os.tmpdir(), "easy-boot-timing.json"));
    rmSync(dir, { recursive: true, force: true });
  });

  it("records nothing for a plain bootTime, which is what keeps hot paths free", async () => {
    const name = spanName("passthrough");
    await expect(bootTime(name, async () => "ran")).resolves.toBe("ran");
    expect(started(name)).toEqual([]);
    expect(done(name)).toEqual([]);
    expect(report().spans.some((span) => span.name === name)).toBe(false);
  });

  it("records a late step: both log lines, and the span in the timing JSON", async () => {
    const name = spanName("late");
    await expect(bootTimeLate(name, async () => "ran")).resolves.toBe("ran");
    expect(started(name)).toHaveLength(1);
    expect(done(name)).toHaveLength(1);
    const span = report().spans.find((candidate) => candidate.name === name);
    expect(span).toBeDefined();
    expect(span?.status).toBe("ok");
    expect(span?.wallMs).toBeGreaterThanOrEqual(0);
  });

  it("keeps the spans recorded before the wind-down", () => {
    // The late write rewrites the whole report, so a bug that built it from
    // the late span alone would erase the cold-boot picture it was added to.
    expect(report().spans.length).toBeGreaterThan(1);
  });

  it("re-throws a late step's error and marks the span failed", async () => {
    const name = spanName("late-throws");
    await expect(
      bootTimeLate(name, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(done(name)[0]).toContain("status=fail");
    expect(report().spans.find((span) => span.name === name)?.status).toBe("fail");
  });

  it("still records a late step only once", async () => {
    const name = spanName("late-repeat");
    await bootTimeLate(name, async () => undefined);
    lines.length = 0;
    await bootTimeLate(name, async () => undefined);
    expect(done(name)).toEqual([]);
    expect(report().spans.filter((span) => span.name === name)).toHaveLength(1);
  });
});
