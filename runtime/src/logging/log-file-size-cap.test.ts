import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLogger, getResolvedLoggerSettings, resetLogger, setLoggerOverride } from "../logging.js";

const DEFAULT_MAX_FILE_BYTES = 500 * 1024 * 1024;

describe("log file size cap", () => {
  let logPath = "";
  let partPath = "";

  beforeEach(() => {
    logPath = path.join(os.tmpdir(), `player-one-log-cap-${crypto.randomUUID()}.log`);
    partPath = logPath.replace(/\.log$/, ".1.log");
    resetLogger();
    setLoggerOverride(null);
  });

  afterEach(() => {
    resetLogger();
    setLoggerOverride(null);
    vi.restoreAllMocks();
    try {
      fs.rmSync(logPath, { force: true });
      fs.rmSync(partPath, { force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  it("defaults maxFileBytes to 500 MB when unset", () => {
    setLoggerOverride({ level: "info", file: logPath });
    expect(getResolvedLoggerSettings().maxFileBytes).toBe(DEFAULT_MAX_FILE_BYTES);
  });

  it("uses configured maxFileBytes", () => {
    setLoggerOverride({ level: "info", file: logPath, maxFileBytes: 2048 });
    expect(getResolvedLoggerSettings().maxFileBytes).toBe(2048);
  });

  it("keeps the newest lines after the cap is reached, within twice the cap on disk", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(
      () => true as unknown as ReturnType<typeof process.stderr.write>, // preserve stream contract in test spy
    );
    setLoggerOverride({ level: "info", file: logPath, maxFileBytes: 1024 });
    const logger = getLogger();

    for (let i = 0; i < 200; i++) {
      logger.error(`network-failure-${i}-${"x".repeat(80)}`);
    }
    for (let i = 0; i < 20; i++) {
      logger.error(`post-cap-${i}-${"y".repeat(80)}`);
    }

    const current = fs.readFileSync(logPath, "utf8");
    expect(current).toContain("post-cap-19-");
    expect(current).toContain("log file size cap reached");
    // One oversized line may follow the warning line in a fresh file.
    expect(fs.statSync(logPath).size).toBeLessThanOrEqual(1024 + 512);
    expect(fs.statSync(partPath).size).toBeLessThanOrEqual(1024 + 512);
    const suppressed = stderrSpy.mock.calls
      .map(([firstArg]) => String(firstArg))
      .filter((line) => line.includes("suppressing writes"));
    expect(suppressed).toHaveLength(0);
  });
});
