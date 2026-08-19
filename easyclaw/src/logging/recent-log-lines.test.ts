import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetLogger, setLoggerOverride } from "./logger.js";
import { readRecentLogLines } from "./recent-log-lines.js";

function serializeLogLine(time: string, message: string, subsystem = "plugins"): string {
  return JSON.stringify({
    0: message,
    time,
    _meta: {
      logLevelName: "INFO",
      name: JSON.stringify({ subsystem }),
    },
  });
}

function writeLog(file: string, lines: string[]): void {
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
}

describe("readRecentLogLines", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-recent-logs-"));
  });

  afterEach(() => {
    resetLogger();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("reads matching rolling files across midnight and filters by record time", async () => {
    const previousFile = path.join(tempDir, "openclaw-2026-08-11.log");
    const currentFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const beforeCutoff = serializeLogLine("2026-08-11T23:59:58.000Z", "before cutoff");
    const beforeMidnight = serializeLogLine("2026-08-11T23:59:59.000Z", "before midnight");
    const afterMidnight = serializeLogLine("2026-08-12T00:00:01.000Z", "after midnight", "gateway");
    writeLog(previousFile, [beforeCutoff, "not json", beforeMidnight]);
    writeLog(currentFile, [JSON.stringify({ 0: "missing time" }), afterMidnight]);
    fs.utimesSync(previousFile, new Date(1_000), new Date(1_000));
    fs.utimesSync(currentFile, new Date(2_000), new Date(2_000));
    setLoggerOverride({ level: "info", file: currentFile });

    const result = await readRecentLogLines({
      sinceMs: Date.parse("2026-08-11T23:59:59.000Z"),
    });

    expect(result).toMatchObject({
      available: true,
      candidateFiles: 2,
      filesScanned: 2,
      scanTruncated: false,
      readErrors: 0,
    });
    expect(result.lines).toEqual([
      { time: "2026-08-11T23:59:59.000Z", line: beforeMidnight },
      { time: "2026-08-12T00:00:01.000Z", line: afterMidnight },
    ]);
  });

  it("uses record timestamps when the configured rolling filename has a stale date", async () => {
    const staleActiveFile = path.join(tempDir, "openclaw-2020-01-01.log");
    const otherRollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const otherLine = serializeLogLine("2026-08-12T10:00:00.000Z", "other file");
    const activeLine = serializeLogLine("2026-08-12T10:01:00.000Z", "stale name, active file");
    writeLog(otherRollingFile, [otherLine]);
    writeLog(staleActiveFile, [activeLine]);
    fs.utimesSync(otherRollingFile, new Date(1_000), new Date(1_000));
    fs.utimesSync(staleActiveFile, new Date(2_000), new Date(2_000));
    setLoggerOverride({ level: "info", file: staleActiveFile });

    const result = await readRecentLogLines({
      sinceMs: Date.parse("2026-08-12T09:59:00.000Z"),
    });

    expect(result.candidateFiles).toBe(2);
    expect(result.lines).toEqual([
      { time: "2026-08-12T10:00:00.000Z", line: otherLine },
      { time: "2026-08-12T10:01:00.000Z", line: activeLine },
    ]);
  });

  it("reads only the exact configured custom log path", async () => {
    const customFile = path.join(tempDir, "gateway.log");
    const rollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const customLine = serializeLogLine("2026-08-12T10:00:00.000Z", "custom");
    const rollingLine = serializeLogLine("2026-08-12T10:01:00.000Z", "rolling");
    writeLog(customFile, [customLine]);
    writeLog(rollingFile, [rollingLine]);
    setLoggerOverride({ level: "info", file: customFile });

    const result = await readRecentLogLines({ sinceMs: 0 });

    expect(result.candidateFiles).toBe(1);
    expect(result.filesScanned).toBe(1);
    expect(result.lines).toEqual([{ time: "2026-08-12T10:00:00.000Z", line: customLine }]);
  });

  it("returns only records inside an explicit historical range", async () => {
    const rollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const before = serializeLogLine("2026-08-12T01:59:59.000Z", "before");
    const inside = serializeLogLine("2026-08-12T02:30:00.000Z", "inside");
    const after = serializeLogLine("2026-08-12T03:00:00.000Z", "at exclusive end");
    writeLog(rollingFile, [before, inside, after]);
    setLoggerOverride({ level: "info", file: rollingFile });

    const result = await readRecentLogLines({
      sinceMs: Date.parse("2026-08-12T02:00:00.000Z"),
      untilMs: Date.parse("2026-08-12T03:00:00.000Z"),
    });

    expect(result.scanTruncated).toBe(false);
    expect(result.lines).toEqual([
      { time: "2026-08-12T02:30:00.000Z", line: inside },
    ]);
  });

  it("seeks past newer data before applying the historical scan budget", async () => {
    const rollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const before = serializeLogLine("2026-08-12T01:59:59.000Z", "before");
    const inside = serializeLogLine("2026-08-12T02:30:00.000Z", "inside");
    const newer = Array.from({ length: 6_000 }, (_, index) =>
      serializeLogLine("2026-08-12T04:00:00.000Z", `${index}-${"x".repeat(1_000)}`),
    );
    writeLog(rollingFile, [before, inside, ...newer]);
    setLoggerOverride({ level: "info", file: rollingFile });

    const result = await readRecentLogLines({
      sinceMs: Date.parse("2026-08-12T02:00:00.000Z"),
      untilMs: Date.parse("2026-08-12T03:00:00.000Z"),
      maxBytes: 2_000_000,
    });

    expect(fs.statSync(rollingFile).size).toBeGreaterThan(2_000_000);
    expect(result).toMatchObject({
      scanTruncated: false,
      rangeStartReached: true,
    });
    expect(result.lines).toEqual([
      { time: "2026-08-12T02:30:00.000Z", line: inside },
    ]);
  });

  it("applies the trusted selector before the matching-line limit", async () => {
    const rollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const before = serializeLogLine("2026-08-12T01:59:59.000Z", "before");
    const target = serializeLogLine("2026-08-12T02:00:01.000Z", "target warning");
    const noise = Array.from({ length: 100 }, (_, index) =>
      serializeLogLine("2026-08-12T02:30:00.000Z", `noise ${index}`),
    );
    writeLog(rollingFile, [before, target, ...noise]);
    setLoggerOverride({ level: "info", file: rollingFile });

    const result = await readRecentLogLines({
      sinceMs: Date.parse("2026-08-12T02:00:00.000Z"),
      untilMs: Date.parse("2026-08-12T03:00:00.000Z"),
      maxLines: 1,
      selectLine: (item) => item.line.includes("target warning"),
    });

    expect(result.lines).toEqual([
      { time: "2026-08-12T02:00:01.000Z", line: target },
    ]);
  });

  it("keeps the newest complete records within byte and line bounds", async () => {
    const rollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const oldLine = serializeLogLine("2026-08-12T10:00:00.000Z", "x".repeat(200));
    const middleLine = serializeLogLine("2026-08-12T10:01:00.000Z", "middle");
    const newestLine = serializeLogLine("2026-08-12T10:02:00.000Z", "newest");
    writeLog(rollingFile, [oldLine, middleLine, newestLine]);
    setLoggerOverride({ level: "info", file: rollingFile });

    const maxBytes = Buffer.byteLength(`${middleLine}\n${newestLine}\n`, "utf8") + 1;
    const result = await readRecentLogLines({ sinceMs: 0, maxBytes, maxLines: 1 });

    expect(result.scannedBytes).toBeLessThanOrEqual(maxBytes);
    expect(result.scanTruncated).toBe(true);
    expect(result.lines).toEqual([{ time: "2026-08-12T10:02:00.000Z", line: newestLine }]);
  });

  it("reports an absent configured custom log as unavailable", async () => {
    setLoggerOverride({ level: "info", file: path.join(tempDir, "missing.log") });

    await expect(readRecentLogLines({ sinceMs: 0 })).resolves.toEqual({
      available: false,
      lines: [],
      scannedBytes: 0,
      filesScanned: 0,
      candidateFiles: 0,
      scanTruncated: false,
      readErrors: 0,
      rangeStartReached: false,
    });
  });

  it("collects a record once when the log file begins with a newline", async () => {
    const rollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const only = serializeLogLine("2026-08-12T10:00:00.000Z", "only record");
    // A leading blank line puts a newline at byte 0. The backward scan walks
    // segmentEnd down to 0 and then asks for the newline before it, and a
    // negative byteOffset makes Buffer#lastIndexOf resume from the end of the
    // block instead of reporting that none is left.
    writeLog(rollingFile, ["", only]);
    expect(fs.readFileSync(rollingFile)[0]).toBe(0x0a);
    setLoggerOverride({ level: "info", file: rollingFile });

    const result = await readRecentLogLines({ sinceMs: 0, maxLines: 5 });

    // Before the fix the block was re-descended and this one record was
    // collected once per pass until it filled maxLines, returning five copies.
    expect(result.lines).toEqual([{ time: "2026-08-12T10:00:00.000Z", line: only }]);
  });

  it("terminates the backward scan when a leading newline collects nothing", async () => {
    const rollingFile = path.join(tempDir, "openclaw-2026-08-12.log");
    const only = serializeLogLine("2026-08-12T10:00:00.000Z", "rejected record");
    writeLog(rollingFile, ["", only]);
    setLoggerOverride({ level: "info", file: rollingFile });

    // A rejected record never counts towards maxLines, so nothing bounds the
    // re-descent: this is the shape that spins the event loop indefinitely
    // rather than merely duplicating output. Counting selector calls turns
    // that hang into a failed assertion instead of a hung test run.
    let selectorCalls = 0;
    const result = await readRecentLogLines({
      sinceMs: 0,
      selectLine: () => {
        selectorCalls += 1;
        if (selectorCalls > 50) {
          throw new Error(`backward scan did not terminate after ${selectorCalls} selector calls`);
        }
        return false;
      },
    });

    expect(selectorCalls).toBeLessThanOrEqual(4);
    expect(result.readErrors).toBe(0);
    expect(result.lines).toEqual([]);
  });
});
