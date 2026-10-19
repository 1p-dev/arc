import { afterEach, describe, expect, it, vi } from "vitest";
import { createSearchBudget, type SearchLineMatcher } from "./pi-tools.search-match.js";
import {
  createRegexLineMatcher,
  MAX_CONCURRENT_REGEX_SEARCHES,
  WORKER_RESOURCE_LIMITS,
} from "./pi-tools.search-regex.js";

/**
 * The regex path of `sandbox_search`, in memory: how many workers it starts,
 * that none outlives its search, how many may run at once across the process,
 * and the limits each runs under. Every live worker is counted through the
 * constructor, so a worker left behind shows as a number, not as a hunch.
 */

const workers = vi.hoisted(() => ({ live: 0, started: 0, options: [] as unknown[] }));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class CountedWorker extends actual.Worker {
    constructor(filename: string | URL, options?: import("node:worker_threads").WorkerOptions) {
      super(filename, options);
      workers.started += 1;
      workers.live += 1;
      workers.options.push(options);
      this.once("exit", () => {
        workers.live -= 1;
      });
    }
  }
  return { ...actual, Worker: CountedWorker };
});

/** The pattern the sandbox audit froze the gateway with (2026-10-19), and a line it never finishes. */
const BACKTRACKING_PATTERN = String.raw`(\w+\s?)*$`;
const HOSTILE_LINE = `${"the customer asked about refunds and delivery ".repeat(80)}.`;

const opened: SearchLineMatcher[] = [];

/** A regex matcher on a real clock, closed after the test whatever it asserts. */
function openMatcher(source: string, timeoutMs = 5_000) {
  const compiled = createRegexLineMatcher(source, createSearchBudget({ timeoutMs, now: Date.now }));
  if (compiled.ok) {
    opened.push(compiled.matcher);
  }
  return compiled;
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((matcher) => matcher.close()));
  workers.started = 0;
  workers.options.length = 0;
});

describe("sandbox_search's regex matcher", () => {
  it("runs a search in one worker, reused across files, and ends it on close", async () => {
    const compiled = openMatcher("error code \\d+");
    if (!compiled.ok) {
      throw new Error(`expected a matcher, got ${compiled.reason}`);
    }

    expect(await compiled.matcher.match(["notes.txt", "error code 42", "ok"], 10)).toEqual({
      indices: [1],
      stopped: false,
    });
    expect(await compiled.matcher.match(["log.txt", "ERROR CODE 7"], 10)).toEqual({ indices: [1], stopped: false });
    expect(workers.started).toBe(1);
    expect(workers.live).toBe(1);

    await compiled.matcher.close();
    expect(workers.live).toBe(0);
  });

  it("ends the worker at the deadline, before the search is even closed", async () => {
    const compiled = openMatcher(BACKTRACKING_PATTERN, 200);
    if (!compiled.ok) {
      throw new Error(`expected a matcher, got ${compiled.reason}`);
    }
    const startedAt = performance.now();

    expect(await compiled.matcher.match([HOSTILE_LINE], 10)).toEqual({ indices: [], stopped: true });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(workers.live).toBe(0);

    // A spent search does not start another worker.
    expect(await compiled.matcher.match(["anything"], 10)).toEqual({ indices: [], stopped: true });
    expect(workers.started).toBe(1);
  });

  it(`lets at most ${MAX_CONCURRENT_REGEX_SEARCHES} searches hold a worker at once, and a closed one frees its place`, async () => {
    const holders = Array.from({ length: MAX_CONCURRENT_REGEX_SEARCHES }, () => openMatcher("held"));
    expect(holders.every((holder) => holder.ok)).toBe(true);

    expect(openMatcher("one too many")).toEqual({ ok: false, reason: "busy" });

    const [first] = holders;
    if (!first?.ok) {
      throw new Error("expected the first holder to be open");
    }
    await first.matcher.close();
    await first.matcher.close();
    expect(openMatcher("after a close").ok).toBe(true);
    expect(openMatcher("one too many again")).toEqual({ ok: false, reason: "busy" });
  });

  it("refuses a malformed pattern without taking a place", () => {
    expect(openMatcher("(unclosed")).toEqual({ ok: false, reason: "invalid" });
    const holders = Array.from({ length: MAX_CONCURRENT_REGEX_SEARCHES }, () => openMatcher("held"));
    expect(holders.every((holder) => holder.ok)).toBe(true);
  });

  it("starts each worker under a small heap and stack", async () => {
    const compiled = openMatcher("x");
    if (!compiled.ok) {
      throw new Error(`expected a matcher, got ${compiled.reason}`);
    }
    await compiled.matcher.match(["x"], 1);

    const [options] = workers.options as Array<{ resourceLimits?: Record<string, number> }>;
    expect(options?.resourceLimits).toEqual(WORKER_RESOURCE_LIMITS);
    expect(options?.resourceLimits?.maxOldGenerationSizeMb).toBeLessThanOrEqual(64);
    expect(options?.resourceLimits?.maxYoungGenerationSizeMb).toBeLessThanOrEqual(16);
    expect(options?.resourceLimits?.stackSizeMb).toBeLessThanOrEqual(8);
  });
});
