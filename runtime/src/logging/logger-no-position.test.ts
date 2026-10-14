import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLogger, resetLogger, setLoggerOverride } from "../logging.js";
import { createSubsystemLogger } from "./subsystem.js";

/**
 * The file logger does not capture a caller position (#824).
 *
 * tslog chooses to capture one from its default pretty template even for a
 * `hidden` logger that never renders it, so every line built an `Error` and
 * parsed its stack: 79-95 us of a line's 95 us on the dev box. The position
 * named nothing (a subsystem logger's is always its own `logToFile` call), and
 * on a starved tenant the boot's logging bursts were seconds long. The record
 * keeps everything a reader uses: name, level and date (`parse-log-line.ts`).
 */
describe("file log records", () => {
  let logPath = "";

  beforeEach(() => {
    logPath = path.join(os.tmpdir(), `player-one-log-position-${crypto.randomUUID()}.log`);
    resetLogger();
    setLoggerOverride({ level: "info", file: logPath });
  });

  afterEach(() => {
    resetLogger();
    setLoggerOverride(null);
    fs.rmSync(logPath, { force: true });
  });

  function lastRecord(): Record<string, unknown> {
    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
    return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
  }

  it("carry no caller position, and read no stack to get one", () => {
    const logger = getLogger();
    // Warm the logger first, so the counted call is one line and nothing else.
    logger.info("warm");
    // tslog builds its position from `new Error()`; count the Errors built.
    let stacksBuilt = 0;
    const OriginalError = globalThis.Error;
    const probe = new Proxy(OriginalError, {
      construct(target, args) {
        stacksBuilt += 1;
        return Reflect.construct(target, args);
      },
    });
    globalThis.Error = probe;
    try {
      logger.info("no-position");
    } finally {
      globalThis.Error = OriginalError;
    }

    const meta = lastRecord()._meta as Record<string, unknown>;
    expect(meta.path).toBeUndefined();
    expect(stacksBuilt).toBe(0);
    // What the log readers use is still there.
    expect(meta.logLevelName).toBe("INFO");
    expect(typeof meta.date).toBe("string");
  });

  it("from a subsystem logger keep the subsystem in the record's name", () => {
    createSubsystemLogger("position-probe").info("subsystem line");
    const meta = lastRecord()._meta as Record<string, unknown>;
    expect(meta.path).toBeUndefined();
    expect(String(meta.name)).toContain("position-probe");
  });
});
