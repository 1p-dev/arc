import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logsHandlers } from "../gateway/server-methods/logs.js";
import { getLogger, resetLogger, setLoggerOverride } from "../logging.js";
import { previousLogPartPath } from "./log-file-parts.js";
import { readRecentLogLines } from "./recent-log-lines.js";

type TailPayload = {
  file: string;
  cursor: number;
  size: number;
  lines: string[];
  truncated: boolean;
  reset: boolean;
};

const MAX_FILE_BYTES = 4096;

async function tail(params: { cursor?: number; maxBytes?: number }): Promise<TailPayload> {
  const respond = vi.fn();
  await logsHandlers["logs.tail"]({
    params,
    respond,
    context: {} as unknown as Parameters<(typeof logsHandlers)["logs.tail"]>[0]["context"],
    client: null,
    req: { id: "req-tail", type: "req", method: "logs.tail" },
    isWebchatConnect: () => false,
  });
  const call = respond.mock.calls[0] as [boolean, TailPayload | undefined, unknown] | undefined;
  expect(call?.[0]).toBe(true);
  if (!call?.[1]) {
    throw new Error("logs.tail returned no payload");
  }
  return call[1];
}

function messagesOf(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const match = /"(?:0|message)":"([^"]*)"/.exec(line);
    if (match?.[1]) {
      out.push(match[1]);
    }
  }
  return out;
}

describe("log file reaching maxFileBytes mid-day", () => {
  let dir = "";
  let logFile = "";
  let partFile = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-log-rotation-"));
    // A dated name, so readers use the same sibling discovery as the default rolling log.
    logFile = path.join(dir, "player-one-2026-12-21.log");
    partFile = path.join(dir, "player-one-2026-12-21.1.log");
    resetLogger();
  });

  afterEach(() => {
    resetLogger();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("names the part beside the file", () => {
    expect(previousLogPartPath(logFile)).toBe(partFile);
    expect(previousLogPartPath("/var/log/arc")).toBe("/var/log/arc.1");
    expect(previousLogPartPath("/var/log/arc.jsonl")).toBe("/var/log/arc.1.jsonl");
  });

  it("keeps writing past the cap, moving earlier lines to the .1 part", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile, maxFileBytes: MAX_FILE_BYTES });
    const logger = getLogger();
    for (let i = 0; i < 60; i += 1) {
      logger.info(`line-${i}-${"x".repeat(80)}`);
    }

    expect(fs.existsSync(partFile)).toBe(true);
    const current = fs.readFileSync(logFile, "utf8");
    const part = fs.readFileSync(partFile, "utf8");
    // The newest line is written, not dropped.
    expect(current).toContain("line-59-");
    expect(current).toContain(`earlier lines moved to ${partFile}`);
    // Disk bound: each file stays within the cap.
    expect(Buffer.byteLength(current)).toBeLessThanOrEqual(MAX_FILE_BYTES);
    expect(Buffer.byteLength(part)).toBeLessThanOrEqual(MAX_FILE_BYTES);
    // Only one part is kept, so the earliest lines go once the file fills twice.
    expect(fs.readdirSync(dir).toSorted()).toEqual([path.basename(partFile), path.basename(logFile)]);
    expect(part + current).not.toContain("line-0-");
    // Lines from the part then the file read in order, with no gap.
    const numbers = messagesOf((part + current).split("\n"))
      .map((message) => /^line-(\d+)-/.exec(message)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number);
    expect(numbers.at(-1)).toBe(59);
    expect(numbers).toEqual(Array.from({ length: numbers.length }, (_, index) => (numbers[0] ?? 0) + index));
    expect(stderrSpy.mock.calls.map(([first]) => String(first)).join("")).not.toContain("suppressing writes");
  });

  it("carries on after a restart that finds the day's file already full", () => {
    fs.writeFileSync(logFile, `${JSON.stringify({ message: "before-restart" })}\n`.repeat(200));
    expect(fs.statSync(logFile).size).toBeGreaterThan(MAX_FILE_BYTES);
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile, maxFileBytes: MAX_FILE_BYTES });
    getLogger().info("after-restart");

    expect(fs.readFileSync(partFile, "utf8")).toContain("before-restart");
    const current = fs.readFileSync(logFile, "utf8");
    expect(current).toContain("after-restart");
    expect(current).not.toContain("before-restart");
  });

  it("does not move a file another process has already moved aside", () => {
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile, maxFileBytes: MAX_FILE_BYTES });
    const logger = getLogger();
    // About 300 bytes a line: ten lines stay under the cap.
    for (let i = 0; i < 10; i += 1) {
      logger.info(`mine-${i}-${"x".repeat(80)}`);
    }
    // Another process rotated: the part holds the full file, a fresh file is small.
    fs.renameSync(logFile, partFile);
    fs.writeFileSync(logFile, `${JSON.stringify({ message: "other-process" })}\n`);
    expect(fs.readFileSync(partFile, "utf8")).toContain("mine-9-");
    for (let i = 10; i < 20; i += 1) {
      logger.info(`mine-${i}-${"x".repeat(80)}`);
    }

    expect(fs.readFileSync(partFile, "utf8")).toContain("mine-0-");
    const current = fs.readFileSync(logFile, "utf8");
    expect(current).toContain("other-process");
    expect(current).toContain("mine-19-");
  });

  it("drops lines with one warning only when the file cannot be moved aside", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // A non-empty directory where the part goes makes the rename fail.
    fs.mkdirSync(partFile);
    fs.writeFileSync(path.join(partFile, "keep"), "x");
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile, maxFileBytes: MAX_FILE_BYTES });
    const logger = getLogger();
    for (let i = 0; i < 80; i += 1) {
      logger.info(`line-${i}-${"x".repeat(80)}`);
    }

    expect(fs.statSync(logFile).size).toBeLessThanOrEqual(MAX_FILE_BYTES + 512);
    const warnings = stderrSpy.mock.calls
      .map(([first]) => String(first))
      .filter((line) => line.includes("could not be moved aside"));
    expect(warnings).toHaveLength(1);
  });

  it("prunes a day's .1 part with its file once it is over 24 hours old", () => {
    const oldFile = path.join(dir, "player-one-2026-12-19.log");
    const oldPart = path.join(dir, "player-one-2026-12-19.1.log");
    for (const file of [oldFile, oldPart]) {
      fs.writeFileSync(file, "{}\n");
      fs.utimesSync(file, new Date(0), new Date(0));
    }
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile, maxFileBytes: MAX_FILE_BYTES });
    getLogger().info("prune-trigger");

    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(oldPart)).toBe(false);
  });

  it("lets logs_query read lines from before and after the cap, in order", async () => {
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile, maxFileBytes: MAX_FILE_BYTES });
    const logger = getLogger();
    const sinceMs = Date.now() - 60_000;
    for (let i = 0; i < 60; i += 1) {
      logger.info(`query-${i}-${"x".repeat(80)}`);
    }

    const recent = await readRecentLogLines({ sinceMs });
    const messages = messagesOf(recent.lines.map((entry) => entry.line)).filter((message) =>
      message.startsWith("query-"),
    );
    const onDisk = messagesOf(
      `${fs.readFileSync(partFile, "utf8")}${fs.readFileSync(logFile, "utf8")}`.split("\n"),
    ).filter((message) => message.startsWith("query-"));
    // The operator is told: the cap warning is among the lines logs_query returns.
    const capWarnings = recent.lines.filter(
      (entry) => entry.line.includes('"level":"warn"') && entry.line.includes("log file size cap reached"),
    );
    expect(capWarnings.length).toBeGreaterThan(0);
    expect(recent.filesScanned).toBe(2);
    expect(messages).toEqual(onDisk);
    expect(messages.at(-1)).toMatch(/^query-59-/);
  });

  it("hands an open logs.tail the rest of the moved file, then the new one", async () => {
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: logFile, maxFileBytes: MAX_FILE_BYTES });
    const logger = getLogger();
    let next = 0;
    const writeUntil = (done: () => boolean) => {
      while (!done()) {
        logger.info(`tail-${next}-${"x".repeat(80)}`);
        next += 1;
      }
    };

    // An open tail polls often, so its cursor is near the end of the file
    // when the cap is reached: stop about two lines short of it.
    writeUntil(() => fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_FILE_BYTES - 700);
    const first = await tail({});
    expect(first.file).toBe(logFile);
    // Fill the file and move it aside while the tail is open.
    writeUntil(() => fs.existsSync(partFile));
    const afterMove = next + 2;
    writeUntil(() => next >= afterMove);
    expect(fs.readFileSync(logFile, "utf8")).toContain(`tail-${next - 1}-`);

    const second = await tail({ cursor: first.cursor });
    expect(second.reset).toBe(false);
    expect(second.cursor).toBe(fs.statSync(logFile).size);
    const seen = messagesOf([...first.lines, ...second.lines]).filter((message) => message.startsWith("tail-"));
    expect(seen.map((message) => message.split("-").slice(0, 2).join("-"))).toEqual(
      Array.from({ length: next }, (_, index) => `tail-${index}`),
    );

    // An ordinary follow-up read goes on from the new file.
    logger.info("tail-after");
    const third = await tail({ cursor: second.cursor });
    expect(messagesOf(third.lines)).toEqual(["tail-after"]);
  });
});
