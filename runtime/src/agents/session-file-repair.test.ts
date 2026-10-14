import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repairSessionFileIfNeeded } from "./session-file-repair.js";

function buildSessionHeaderAndMessage() {
  const header = {
    type: "session",
    version: 7,
    id: "session-1",
    timestamp: new Date().toISOString(),
    cwd: "/tmp",
  };
  const message = {
    type: "message",
    id: "msg-1",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "hello" },
  };
  return { header, message };
}

const tempDirs: string[] = [];

async function createTempSessionPath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-repair-"));
  tempDirs.push(dir);
  return { dir, file: path.join(dir, "session.jsonl") };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("repairSessionFileIfNeeded", () => {
  it("rewrites session files that contain malformed lines", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();

    const content = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n{"type":"message"`;
    await fs.writeFile(file, content, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(result.repaired).toBe(true);
    expect(result.droppedLines).toBe(1);
    expect(result.backupPath).toBeTruthy();

    const repaired = await fs.readFile(file, "utf-8");
    expect(repaired.trim().split("\n")).toHaveLength(2);

    if (result.backupPath) {
      const backup = await fs.readFile(result.backupPath, "utf-8");
      expect(backup).toBe(content);
    }
  });

  it("does not drop CRLF-terminated JSONL lines", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const content = `${JSON.stringify(header)}\r\n${JSON.stringify(message)}\r\n`;
    await fs.writeFile(file, content, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(result.repaired).toBe(false);
    expect(result.droppedLines).toBe(0);
  });

  it("warns and skips repair when the session header is invalid", async () => {
    const { file } = await createTempSessionPath();
    const badHeader = {
      type: "message",
      id: "msg-1",
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "hello" },
    };
    const content = `${JSON.stringify(badHeader)}\n{"type":"message"`;
    await fs.writeFile(file, content, "utf-8");

    const warn = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, warn });

    expect(result.repaired).toBe(false);
    expect(result.reason).toBe("invalid session header");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("invalid session header");
  });

  it("returns a detailed reason when read errors are not ENOENT", async () => {
    const { dir } = await createTempSessionPath();
    const warn = vi.fn();

    const result = await repairSessionFileIfNeeded({ sessionFile: dir, warn });

    expect(result.repaired).toBe(false);
    expect(result.reason).toContain("failed to read session file");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

/**
 * The 0.3.197 block, at the tenant's shape.
 *
 * This scan runs on every turn and every compaction, immediately before the
 * session is opened, and it used to be `readFile` + `split` + a `JSON.parse` per
 * line: one macrotask, linear in the transcript. On a 96 MB transcript with a
 * warm page cache that is 336 ms of read, 370 ms of split and 848 ms of parse,
 * and a single event-loop block of 1221 ms -- larger than pi's own loader on the
 * same file, and paid before it. It is the bigger half of
 * `blocked for 12848ms ... session:agent:main:main (1 task(s), 12948ms)`.
 *
 * The measure is production's (`infra/event-loop-monitor.ts`): a `setInterval`
 * cannot fire while the loop is blocked, so the gap between its ticks beyond the
 * interval IS the block. The bound is a RATIO against a control taken on the same
 * box moments later, for the reason `gateway/system-entry-append-block.test.ts`
 * records: an absolute millisecond bound on a shared box states how quiet the
 * machine is rather than what the code does.
 */
describe("repairSessionFileIfNeeded on a large transcript", () => {
  const MB = 1024 * 1024;
  /** Big enough that the old shape is plainly over the monitor's 200 ms threshold. */
  const TRANSCRIPT_BYTES = 48 * MB;
  /** The old shape must really block, or the ratio below would mean nothing. */
  const CONTROL_FLOOR_MS = 50;
  /** How many times better than the shape it replaced the scan must be. */
  const STREAM_MARGIN = 4;

  function startLoopLagProbe(checkMs = 10): { worst: () => number; ticks: () => number; stop: () => void } {
    let worst = 0;
    let ticks = 0;
    let last = Date.now();
    const handle = setInterval(() => {
      const now = Date.now();
      const lag = now - last - checkMs;
      last = now;
      ticks += 1;
      if (lag > worst) {
        worst = lag;
      }
    }, checkMs);
    return { worst: () => worst, ticks: () => ticks, stop: () => clearInterval(handle) };
  }

  function idle(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** fd 1 is not buffered; vitest prints a file's console only when it fails. */
  function report(line: string): void {
    fsSync.writeSync(1, `${line}\n`);
  }

  function writeLargeTranscript(file: string, targetBytes: number): number {
    const handle = fsSync.openSync(file, "w");
    try {
      const header = `${JSON.stringify({
        type: "session",
        version: 3,
        id: "00000000-0000-4000-8000-000000000000",
        timestamp: new Date(0).toISOString(),
        cwd: path.dirname(file),
      })}\n`;
      fsSync.writeSync(handle, header);
      let written = Buffer.byteLength(header);
      let parentId: string | null = null;
      let count = 0;
      let block = "";
      while (written < targetBytes) {
        count += 1;
        const id = count.toString(16).padStart(8, "0");
        const line = `${JSON.stringify({
          type: "message",
          id,
          parentId,
          timestamp: new Date(count * 1000).toISOString(),
          message: { role: count % 2 === 0 ? "assistant" : "user", content: [{ type: "text", text: "x".repeat(880) }] },
        })}\n`;
        parentId = id;
        block += line;
        written += Buffer.byteLength(line);
        if (block.length > 4 * MB) {
          fsSync.writeSync(handle, block);
          block = "";
        }
      }
      if (block) {
        fsSync.writeSync(handle, block);
      }
    } finally {
      fsSync.closeSync(handle);
    }
    return fsSync.statSync(file).size;
  }

  it("scans without holding the loop, and the shape it replaced does", async () => {
    // tmpfs when the box has it: 48 MB off a disk dominates the measurement.
    const base = fsSync.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
    const dir = await fs.mkdtemp(path.join(base, "player-one-session-repair-block-"));
    tempDirs.push(dir);
    const file = path.join(dir, "session.jsonl");
    const bytes = writeLargeTranscript(file, TRANSCRIPT_BYTES);

    const warn = vi.fn();
    const armProbe = startLoopLagProbe();
    await idle(60);
    const result = await repairSessionFileIfNeeded({ sessionFile: file, warn });
    await idle(60);
    armProbe.stop();

    // THE CONTROL: exactly what this function used to do, on the same file, on
    // the same box moments later. Without it "no long block" is also what a
    // machine with nothing on it reports.
    const controlProbe = startLoopLagProbe();
    await idle(60);
    const content = await fs.readFile(file, "utf-8");
    let controlEntries = 0;
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      try {
        JSON.parse(line);
        controlEntries += 1;
      } catch {
        // counted the same way the old scan counted
      }
    }
    await idle(60);
    controlProbe.stop();

    report(
      `[repair-scan] fixture=${bytes}B entries=${controlEntries} ` +
        `streamed worst=${armProbe.worst()}ms ticks=${armProbe.ticks()} ` +
        `control worst=${controlProbe.worst()}ms ticks=${controlProbe.ticks()}`,
    );

    // The scan reached its verdict: a clean file needs no repair and no warning.
    expect(result).toEqual({ repaired: false, droppedLines: 0 });
    expect(warn).not.toHaveBeenCalled();
    expect(controlProbe.worst(), `the shape this replaced must actually block (${bytes}B)`).toBeGreaterThan(
      CONTROL_FLOOR_MS,
    );
    expect(
      armProbe.worst() * STREAM_MARGIN,
      `streamed ${armProbe.worst()}ms against a control of ${controlProbe.worst()}ms`,
    ).toBeLessThan(controlProbe.worst());
  }, 120_000);
});
