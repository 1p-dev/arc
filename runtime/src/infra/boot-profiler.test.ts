// Tests for the boot profiler.
//
// Its job is to be trustworthy about where startup time and memory went, and
// the two rules that make it trustworthy are easy to break by accident:
// first-occurrence-only recording, which is what keeps the report a cold-boot
// picture even though register() fires around six times per process, and
// pass-through wrapping, which is what lets the same helpers sit on runtime hot
// paths afterwards without adding anything.
//
// The report emit is deliberately not exercised: it writes a fixed JSON file
// and starts wind-down timers, and neither belongs in a unit test.

import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  bootRecord,
  bootRun,
  bootStartOffsetMs,
  bootTime,
  bootTimeSync,
  heapSnapshotPath,
  setBootLogger,
} from "./boot-profiler.js";

const lines: string[] = [];
const logger = {
  info: (m: string) => lines.push(m),
  warn: (m: string) => lines.push(`WARN ${m}`),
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

describe("bootStartOffsetMs", () => {
  it("reports the core time before the profiler was first reached", () => {
    const offset = bootStartOffsetMs();
    expect(typeof offset).toBe("number");
    expect(offset).toBeGreaterThanOrEqual(0);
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
