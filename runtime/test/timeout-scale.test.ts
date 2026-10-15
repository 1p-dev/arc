import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTestTimeoutScale, scaleTestTimeout, TEST_TIMEOUT_SCALE_ENV } from "./helpers/timeout-scale.ts";

/**
 * The per-lane test timeout multiplier (old tracker #692).
 *
 * The dial is read by runtime/vitest.config.ts, which every scoped config
 * spreads, and by the timing probe's own budget. That makes it the sort of
 * thing nobody notices is wrong: a value silently ignored restores exactly the
 * timeouts it was added to remove, and the run then reports them as test
 * failures with nothing anywhere saying the dial did not apply.
 *
 * So the two directions that matter are pinned: unset is the local budget
 * UNCHANGED, and a value that cannot mean what it says is REFUSED rather than
 * quietly falling back to 1.
 */
const scaleOf = (value: string | undefined) =>
  resolveTestTimeoutScale(value === undefined ? {} : { [TEST_TIMEOUT_SCALE_ENV]: value });

describe("test timeout scale", () => {
  it("is 1 unless the environment sets it, so local budgets never move", () => {
    expect(scaleOf(undefined)).toBe(1);
    expect(scaleOf("")).toBe(1);
    expect(scaleOf("   ")).toBe(1);
    expect(scaleTestTimeout(120_000, {})).toBe(120_000);
  });

  it("widens a budget by the value the workflow sets", () => {
    expect(scaleOf("3")).toBe(3);
    expect(scaleTestTimeout(120_000, { [TEST_TIMEOUT_SCALE_ENV]: "3" })).toBe(360_000);
    // The probe's own budget, which is the case the number was measured for:
    // 60s locally, 180s on a runner that reads 60s healthy.
    expect(scaleTestTimeout(60_000, { [TEST_TIMEOUT_SCALE_ENV]: "3" })).toBe(180_000);
    // Fractional values are honoured and land on whole milliseconds.
    expect(scaleTestTimeout(60_000, { [TEST_TIMEOUT_SCALE_ENV]: "2.5" })).toBe(150_000);
    expect(scaleTestTimeout(1001, { [TEST_TIMEOUT_SCALE_ENV]: "1.5" })).toBe(1502);
  });

  it("refuses a value that is not a number, instead of falling back to 1", () => {
    // A silent fallback is the failure this whole change is about, pointed the
    // other way: the timeouts come back and the log says nothing.
    expect(() => scaleOf("three")).toThrow(/must be a number/);
    expect(() => scaleOf("3x")).toThrow(/must be a number/);
  });

  it("refuses a scale below 1: it may widen a budget, never tighten one", () => {
    // Tightening from the environment would invent reds that no code caused.
    expect(() => scaleOf("0")).toThrow(/at least 1/);
    expect(() => scaleOf("0.5")).toThrow(/at least 1/);
    expect(() => scaleOf("-2")).toThrow(/at least 1/);
  });

  it("refuses a scale so large that nothing could ever fail", () => {
    // `30` for `3` would push the 120s test timeout past an hour and the
    // timing probe's budget past the 183s regression it exists to catch.
    expect(() => scaleOf("30")).toThrow(/at most 10/);
    expect(scaleOf("10")).toBe(10);
  });
});

/**
 * The wiring, not the arithmetic. A helper that scales correctly and a config
 * that never calls it would leave the workflow setting a variable nothing
 * reads, and CI would go on failing on the clock with a green dial beside it.
 * So this reads the config the lanes actually load, twice.
 */
describe("runtime/vitest.config.ts reads the dial", () => {
  const loadConfig = async (): Promise<{ test: { testTimeout: number; hookTimeout: number } }> => {
    vi.resetModules();
    const loaded = (await import("../vitest.config.ts")) as {
      default: { test: { testTimeout: number; hookTimeout: number } };
    };
    return loaded.default;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is the unchanged 120s budget when nothing sets the dial", async () => {
    vi.stubEnv(TEST_TIMEOUT_SCALE_ENV, "");
    const config = await loadConfig();
    expect(config.test.testTimeout).toBe(120_000);
  });

  it("widens testTimeout and hookTimeout together when CI sets it", async () => {
    vi.stubEnv(TEST_TIMEOUT_SCALE_ENV, "3");
    const config = await loadConfig();
    expect(config.test.testTimeout).toBe(360_000);
    // Windows carries a longer hook budget (180s against 120s) and scales by
    // the same factor, so the expectation names both rather than one literal.
    expect(config.test.hookTimeout).toBe(process.platform === "win32" ? 540_000 : 360_000);
  });
});
