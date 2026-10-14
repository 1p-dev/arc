import { afterEach, describe, expect, it, vi } from "vitest";

// The tracer reads PLAYER_ONE_BOOT_MARKS once at module load, so each case imports
// a fresh copy of the module under the environment it wants to test.
async function loadTracer(env: string | undefined) {
  vi.resetModules();
  if (env === undefined) {
    delete process.env.PLAYER_ONE_BOOT_MARKS;
  } else {
    process.env.PLAYER_ONE_BOOT_MARKS = env;
  }
  return await import("./core-boot-trace.js");
}

describe("core boot marks", () => {
  const saved = process.env.PLAYER_ONE_BOOT_MARKS;
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.PLAYER_ONE_BOOT_MARKS;
    } else {
      process.env.PLAYER_ONE_BOOT_MARKS = saved;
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

  it("prints the mark with its delta when PLAYER_ONE_BOOT_MARKS is on", async () => {
    const { coreBootMark, isCoreBootTraceEnabled } = await loadTracer("1");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    coreBootMark("config-loaded");
    coreBootMark("before-plugins");
    expect(isCoreBootTraceEnabled()).toBe(true);
    expect(log).toHaveBeenCalledTimes(2);
    expect(String(log.mock.calls[0][0])).toMatch(/^\[core-boot\] \+\d+ms config-loaded rss=\d+M/);
    expect(String(log.mock.calls[1][0])).toMatch(/^\[core-boot\] \+\d+ms before-plugins \(\+\d+ms\) rss=/);
  });

  it("prints the pre-main and core windows as one [core-boot] line each, once, without the switch", async () => {
    // The ~13 s at the start of a tenant boot in which nothing logs, accounted
    // for by the first line the boot writes after it, on every boot.
    const { coreBootMark, printCoreBootWindow } = await loadTracer(undefined);
    // A process of its own: no marks and no windows printed yet.
    const store = globalThis as Record<PropertyKey, unknown>;
    delete store[Symbol.for("player-one.infra.core-boot-marks")];
    delete store[Symbol.for("player-one.infra.core-boot-marks.windows-printed")];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    coreBootMark("window-test-subcli");
    coreBootMark("cli-entry");
    printCoreBootWindow("cli-entry");
    coreBootMark("window-test-config");
    coreBootMark("before-plugins");
    printCoreBootWindow("before-plugins");
    // An in-process restart runs the server's marks again: no second line.
    coreBootMark("before-plugins");
    printCoreBootWindow("before-plugins");

    const printed = log.mock.calls.map((call) => String(call[0]));
    expect(printed).toHaveLength(2);
    expect(printed[0]).toMatch(/^\[core-boot\] pre-main 0 -> \+\d+ms \(\d+ms, nothing logs in it\): /);
    expect(printed[0]).toMatch(/: window-test-subcli \+\d+, cli-entry \+\d+ \(\+\d+\); rss=\d+M heapUsed=\d+M$/);
    expect(printed[1]).toMatch(/^\[core-boot\] core \+\d+ -> \+\d+ms \(\d+ms\): window-test-config \+\d+ \(\+\d+\), /);
    expect(printed[1]).not.toContain("cli-entry");
  });

  it("formats a window from its marks: the start mark excluded, deltas from it, the end's memory", async () => {
    const { formatCoreBootWindow } = await import("../infra/core-boot-marks.js");
    const mark = (phase: string, ms: number, rssMb = 100, heapUsedMb = 50) => ({ phase, ms, rssMb, heapUsedMb });
    const records = [
      mark("entry", 338),
      mark("cli-subcli(gateway)", 12_410),
      mark("cli-entry", 13_085, 412, 198),
      mark("config-loaded", 13_206),
      mark("before-plugins", 21_705, 648, 301),
    ];
    expect(formatCoreBootWindow(records, "pre-main", null, "cli-entry", "nothing logs in it")).toBe(
      "[core-boot] pre-main 0 -> +13085ms (13085ms, nothing logs in it): " +
        "entry +338, cli-subcli(gateway) +12410 (+12072), cli-entry +13085 (+675); rss=412M heapUsed=198M",
    );
    expect(formatCoreBootWindow(records, "core", "cli-entry", "before-plugins")).toBe(
      "[core-boot] core +13085 -> +21705ms (8620ms): " +
        "config-loaded +13206 (+121), before-plugins +21705 (+8499); rss=648M heapUsed=301M",
    );
    // Not closed yet, or opened by a mark that never came: nothing to print.
    expect(formatCoreBootWindow(records, "late", "before-plugins", "ready")).toBeNull();
    expect(formatCoreBootWindow(records, "odd", "missing", "before-plugins")).toBeNull();
  });

  it("treats only the truthy spellings as on", async () => {
    expect((await loadTracer("0")).isCoreBootTraceEnabled()).toBe(false);
    expect((await loadTracer("false")).isCoreBootTraceEnabled()).toBe(false);
    expect((await loadTracer("true")).isCoreBootTraceEnabled()).toBe(true);
    expect((await loadTracer(" on ")).isCoreBootTraceEnabled()).toBe(true);
  });
});
