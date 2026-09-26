import { afterEach, describe, expect, it, vi } from "vitest";

// The tracer reads EASY_BOOT_MARKS once at module load, so each case imports
// a fresh copy of the module under the environment it wants to test.
async function loadTracer(env: string | undefined) {
  vi.resetModules();
  if (env === undefined) {
    delete process.env.EASY_BOOT_MARKS;
  } else {
    process.env.EASY_BOOT_MARKS = env;
  }
  return await import("./core-boot-trace.js");
}

describe("core boot marks", () => {
  const saved = process.env.EASY_BOOT_MARKS;
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.EASY_BOOT_MARKS;
    } else {
      process.env.EASY_BOOT_MARKS = saved;
    }
    vi.restoreAllMocks();
  });

  it("prints nothing by default: the marks are an instrument, not a log every boot carries", async () => {
    const { coreBootMark, isCoreBootTraceEnabled } = await loadTracer(undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    coreBootMark("config-loaded");
    expect(isCoreBootTraceEnabled()).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it("records the mark on every boot, switch or no switch, for the boot timing summary", async () => {
    const { coreBootMark } = await loadTracer(undefined);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { coreBootMarks } = await import("../infra/core-boot-marks.js");
    coreBootMark("recorded-without-the-switch");
    expect(coreBootMarks().map((mark) => mark.phase)).toContain("recorded-without-the-switch");
  });

  it("prints the mark with its delta when EASY_BOOT_MARKS is on", async () => {
    const { coreBootMark, isCoreBootTraceEnabled } = await loadTracer("1");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    coreBootMark("config-loaded");
    coreBootMark("before-plugins");
    expect(isCoreBootTraceEnabled()).toBe(true);
    expect(log).toHaveBeenCalledTimes(2);
    expect(String(log.mock.calls[0][0])).toMatch(/^\[core-boot\] \+\d+ms config-loaded rss=\d+M/);
    expect(String(log.mock.calls[1][0])).toMatch(/^\[core-boot\] \+\d+ms before-plugins \(\+\d+ms\) rss=/);
  });

  it("treats only the truthy spellings as on", async () => {
    expect((await loadTracer("0")).isCoreBootTraceEnabled()).toBe(false);
    expect((await loadTracer("false")).isCoreBootTraceEnabled()).toBe(false);
    expect((await loadTracer("true")).isCoreBootTraceEnabled()).toBe(true);
    expect((await loadTracer(" on ")).isCoreBootTraceEnabled()).toBe(true);
  });
});
