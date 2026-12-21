import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureConsoleSnapshot,
  type ConsoleSnapshot,
  restoreConsoleSnapshot,
} from "./test-helpers/console-snapshot.js";

vi.mock("../infra/tmp-player-one-dir.js", async (importOriginal) => {
  const nodeFs = await import("node:fs");
  const nodeOs = await import("node:os");
  const nodePath = await import("node:path");
  const dir = nodeFs.default.mkdtempSync(nodePath.default.join(nodeOs.default.tmpdir(), "player-one-midnight-roll-"));
  const actual = await importOriginal<typeof import("../infra/tmp-player-one-dir.js")>();
  return {
    ...actual,
    POSIX_PLAYER_ONE_TMP_DIR: dir,
    resolvePreferredPlayerOneTmpDir: () => dir,
  };
});

const { logsHandlers } = await import("../gateway/server-methods/logs.js");
const { logError, logWarn } = await import("../logger.js");
const {
  DEFAULT_LOG_DIR: mockLogDir,
  enableConsoleCapture,
  getChildLogger,
  getLogger,
  getResolvedLoggerSettings,
  resetLogger,
  setLoggerOverride,
} = await import("../logging.js");
const { readRecentLogLines } = await import("./recent-log-lines.js");
const { loggingState } = await import("./state.js");
const { createServiceLogger, createSubsystemLogger } = await import("./subsystem.js");

function logPathForDay(day: string): string {
  return path.join(mockLogDir, `player-one-${day}.log`);
}

function cleanLogDir(): void {
  for (const entry of fs.readdirSync(mockLogDir)) {
    fs.rmSync(path.join(mockLogDir, entry), { recursive: true, force: true });
  }
}

describe("daily rolling file across midnight", () => {
  let consoleSnapshot: ConsoleSnapshot;
  let originalTz: string | undefined;

  beforeEach(() => {
    consoleSnapshot = captureConsoleSnapshot();
    originalTz = process.env.TZ;
    process.env.TZ = "UTC";
    loggingState.consolePatched = false;
    loggingState.forceConsoleToStderr = false;
    loggingState.consoleTimestampPrefix = false;
    loggingState.rawConsole = null;
    resetLogger();
    setLoggerOverride(null);
    cleanLogDir();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreConsoleSnapshot(consoleSnapshot);
    loggingState.consolePatched = false;
    loggingState.forceConsoleToStderr = false;
    loggingState.consoleTimestampPrefix = false;
    loggingState.rawConsole = null;
    if (originalTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTz;
    }
    resetLogger();
    setLoggerOverride(null);
    cleanLogDir();
  });

  afterAll(() => {
    fs.rmSync(mockLogDir, { recursive: true, force: true });
  });

  it("rolls every writer (cached subsystems, service, child, console, bonjour, tools) at midnight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T23:59:50.000Z"));
    console.log = vi.fn();
    console.warn = vi.fn();
    console.error = vi.fn();

    setLoggerOverride({ level: "info", consoleLevel: "silent" });

    const cachedSubsystem = createSubsystemLogger("gateway");
    const cachedService = createServiceLogger({ module: "cron" });
    const cachedChild = getChildLogger({ module: "whatsapp" });
    const cachedRoot = getLogger();
    enableConsoleCapture();

    cachedSubsystem.info("before-midnight-subsystem");
    cachedService.info({ jobId: "j1" }, "before-midnight-service");
    cachedChild.info("before-midnight-child");
    cachedRoot.info("before-midnight-root");
    console.log("before-midnight-console");
    logWarn("bonjour: before-midnight-bonjour");
    logError("tools: before-midnight-tools");

    const day1File = logPathForDay("2026-01-15");
    const day2File = logPathForDay("2026-01-16");
    expect(fs.existsSync(day1File)).toBe(true);
    expect(fs.existsSync(day2File)).toBe(false);

    vi.setSystemTime(new Date("2026-01-16T00:00:05.000Z"));

    cachedSubsystem.info("after-midnight-subsystem");
    cachedService.info({ jobId: "j2" }, "after-midnight-service");
    cachedChild.info("after-midnight-child");
    cachedRoot.info("after-midnight-root");
    console.log("after-midnight-console");
    logWarn("bonjour: after-midnight-bonjour");
    logError("tools: after-midnight-tools");
    getLogger().info("after-midnight-fresh-root");

    const day1Content = fs.readFileSync(day1File, "utf8");
    expect(day1Content).toContain("before-midnight-subsystem");
    expect(day1Content).toContain("before-midnight-service");
    expect(day1Content).toContain("before-midnight-child");
    expect(day1Content).toContain("before-midnight-root");
    expect(day1Content).toContain("before-midnight-console");
    expect(day1Content).toContain("before-midnight-bonjour");
    expect(day1Content).toContain("before-midnight-tools");
    expect(day1Content).not.toContain("after-midnight-");

    expect(fs.existsSync(day2File)).toBe(true);
    const day2Content = fs.readFileSync(day2File, "utf8");
    expect(day2Content).toContain("after-midnight-subsystem");
    expect(day2Content).toContain("after-midnight-service");
    expect(day2Content).toContain("after-midnight-child");
    expect(day2Content).toContain("after-midnight-root");
    expect(day2Content).toContain("after-midnight-console");
    expect(day2Content).toContain("after-midnight-bonjour");
    expect(day2Content).toContain("after-midnight-tools");
    expect(day2Content).toContain("after-midnight-fresh-root");

    expect(getResolvedLoggerSettings().file).toBe(day2File);

    const respond = vi.fn();
    await logsHandlers["logs.tail"]({
      params: {},
      respond,
      context: {} as unknown as Parameters<(typeof logsHandlers)["logs.tail"]>[0]["context"],
      client: null,
      req: { id: "req-roll", type: "req", method: "logs.tail" },
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        file: day2File,
      }),
      undefined,
    );
    const tailPayload = respond.mock.calls[0]?.[1] as { lines: string[] };
    expect(tailPayload.lines.join("\n")).toContain("after-midnight-subsystem");
    expect(tailPayload.lines.join("\n")).toContain("after-midnight-bonjour");

    const recent = await readRecentLogLines({
      sinceMs: Date.parse("2026-01-15T23:59:00.000Z"),
    });
    const combined = recent.lines.map((entry) => entry.line).join("\n");
    expect(combined).toContain("before-midnight-subsystem");
    expect(combined).toContain("after-midnight-subsystem");
    expect(combined).toContain("after-midnight-bonjour");
  });

  it("prunes closed-day rolling files once they exceed 24 hours on a later roll", () => {
    vi.useFakeTimers();
    const day1Write = new Date("2026-01-15T23:59:50.000Z");
    vi.setSystemTime(day1Write);
    setLoggerOverride({ level: "info", consoleLevel: "silent" });

    const subsystem = createSubsystemLogger("gateway");
    subsystem.info("day1-line");

    const day1File = logPathForDay("2026-01-15");
    fs.utimesSync(day1File, day1Write, day1Write);

    const day2Write = new Date("2026-01-16T00:00:05.000Z");
    vi.setSystemTime(day2Write);
    subsystem.info("day2-line");

    const day2File = logPathForDay("2026-01-16");
    expect(fs.existsSync(day1File)).toBe(true);
    expect(fs.existsSync(day2File)).toBe(true);
    fs.utimesSync(day2File, new Date("2026-01-16T12:00:00.000Z"), new Date("2026-01-16T12:00:00.000Z"));

    const day3Write = new Date("2026-01-17T00:00:05.000Z");
    vi.setSystemTime(day3Write);
    subsystem.info("day3-line");

    const day3File = logPathForDay("2026-01-17");
    expect(fs.existsSync(day1File)).toBe(false);
    expect(fs.existsSync(day2File)).toBe(true);
    expect(fs.existsSync(day3File)).toBe(true);
  });

  it("caches the day boundary so same-day writes add no stat/readdir/mkdir syscalls", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
    setLoggerOverride({ level: "info", consoleLevel: "silent" });

    const subsystem = createSubsystemLogger("gateway");
    subsystem.info("warm-up");

    const mkdirSpy = vi.spyOn(fs, "mkdirSync");
    const readdirSpy = vi.spyOn(fs, "readdirSync");
    const statSpy = vi.spyOn(fs, "statSync");

    for (let i = 0; i < 20; i += 1) {
      vi.setSystemTime(new Date(Date.parse("2026-01-15T12:00:01.000Z") + i * 1_000));
      subsystem.info(`same-day-subsystem-${i}`);
      logWarn(`bonjour: same-day-bonjour-${i}`);
    }

    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(statSpy).not.toHaveBeenCalled();

    vi.setSystemTime(new Date("2026-01-16T00:00:01.000Z"));
    subsystem.info("cross-midnight");

    expect(mkdirSpy).toHaveBeenCalledTimes(1);
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    expect(statSpy).toHaveBeenCalled();

    mkdirSpy.mockClear();
    readdirSpy.mockClear();
    statSpy.mockClear();

    for (let i = 0; i < 10; i += 1) {
      vi.setSystemTime(new Date(Date.parse("2026-01-16T00:00:02.000Z") + i * 1_000));
      subsystem.info(`day2-same-day-${i}`);
    }

    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(statSpy).not.toHaveBeenCalled();
  });

  it("keeps writing past the maxFileBytes size cap and starts the new day in a fresh file", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T23:59:00.000Z"));
    vi.spyOn(process.stderr, "write").mockImplementation(
      () => true as unknown as ReturnType<typeof process.stderr.write>,
    );
    setLoggerOverride({ level: "info", consoleLevel: "silent", maxFileBytes: 512 });

    const subsystem = createSubsystemLogger("gateway");
    for (let i = 0; i < 20; i += 1) {
      subsystem.info(`fill-${i}-${"x".repeat(80)}`);
    }
    const day1File = logPathForDay("2026-01-15");
    subsystem.info("kept-on-day1");
    expect(fs.readFileSync(day1File, "utf8")).toContain("kept-on-day1");
    expect(fs.existsSync(path.join(mockLogDir, "player-one-2026-01-15.1.log"))).toBe(true);

    vi.setSystemTime(new Date("2026-01-16T00:00:05.000Z"));
    subsystem.info("resumed-on-day2");

    const day2File = logPathForDay("2026-01-16");
    expect(fs.existsSync(day2File)).toBe(true);
    expect(fs.readFileSync(day2File, "utf8")).toContain("resumed-on-day2");
  });
});
