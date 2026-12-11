import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSessionManagerOffLoop } from "../sessions/session-manager-open.js";
import {
  getTranscriptPreCompactionMetadata,
  isTailLoadedSessionManager,
  resetTranscriptPreCompactionMetadataForTests,
} from "../sessions/session-manager-tail.js";
import {
  getSessionTranscriptSeqForEntry,
  getSessionTranscriptSeqSeedCacheStatsForTest,
  installSessionTranscriptSeqTracker,
  planTailTranscriptAppend,
  resetSessionTranscriptSeqSeedCacheForTest,
} from "../sessions/transcript-seq.js";
import {
  refreshAndPersistSessionFileRepairWatermark,
  repairSessionFileIfNeeded,
  resetSessionFileRepairWatermarkForTests,
  warmTranscriptSeedFromWatermarkOrScan,
  type RepairScanStats,
} from "./session-file-repair.js";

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

  it("uses an incremental watermark to scan only newly appended bytes on warm turns", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const lines = [JSON.stringify(header)];
    let parentId: string | null = null;
    for (let i = 1; i <= 2500; i += 1) {
      const id = `m-${i}`;
      lines.push(
        JSON.stringify({
          type: "message",
          id,
          parentId,
          timestamp: new Date(i * 1000).toISOString(),
          message: { role: i % 2 === 0 ? "assistant" : "user", content: "x".repeat(800) },
        }),
      );
      parentId = id;
    }
    await fs.writeFile(file, `${lines.join("\n")}\n`, "utf-8");
    const initialSize = (await fs.stat(file)).size;
    expect(initialSize).toBeGreaterThan(2 * 1024 * 1024);

    // Cold scan establishes the watermark.
    expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });

    const measureBytesRead = async (fn: () => Promise<unknown>): Promise<number> => {
      let total = 0;
      const realOpen = fs.open.bind(fs);
      const spy = vi.spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
        const handle = await realOpen(...args);
        if (path.resolve(String(args[0])) !== path.resolve(file)) {
          return handle;
        }
        const realRead = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
        handle.read = (async (...readArgs: unknown[]) => {
          const out = await realRead(...readArgs);
          total += out.bytesRead;
          return out;
        }) as typeof handle.read;
        return handle;
      }) as typeof fs.open);
      try {
        await fn();
      } finally {
        spy.mockRestore();
      }
      return total;
    };

    // Unchanged file reads 0 bytes.
    const unchangedBytes = await measureBytesRead(async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
    });
    expect(unchangedBytes).toBe(0);

    // Appended valid entry reads only the newly appended slice (plus optional 1-byte newline check).
    const appendedLine = `${JSON.stringify({
      type: "message",
      id: "m-2501",
      parentId,
      timestamp: new Date(2501 * 1000).toISOString(),
      message: { role: "user", content: "follow-up" },
    })}\n`;
    await fs.appendFile(file, appendedLine, "utf-8");
    const appendedBytes = await measureBytesRead(async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
    });
    expect(appendedBytes).toBeGreaterThan(0);
    expect(appendedBytes).toBeLessThan(4096);

    // Malformed line appended after a warm watermark triggers full repair and keeps prior entries intact.
    await fs.appendFile(file, '{"type":"message","broken"\n', "utf-8");
    const repaired = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(repaired.repaired).toBe(true);
    expect(repaired.droppedLines).toBe(1);
    expect((await fs.readFile(file, "utf-8")).trim().split("\n")).toHaveLength(2502);
  });

  it("falls back to full scan when file shrinks, inode changes, or prior file lacked trailing newline", async () => {
    const { dir, file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const valid = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`;
    await fs.writeFile(file, valid, "utf-8");
    expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });

    // Replaced inode (same or larger size) with a malformed line must be caught.
    const replacement = path.join(dir, "replacement.jsonl");
    await fs.writeFile(replacement, `${valid}{"broken"\n`, "utf-8");
    await fs.rename(replacement, file);
    const replacedResult = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(replacedResult.repaired).toBe(true);
    expect(replacedResult.droppedLines).toBe(1);

    // Truncated file with malformed tail must be caught.
    await fs.writeFile(file, `${JSON.stringify(header)}\n{"broken"`, "utf-8");
    const shrunkResult = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(shrunkResult.repaired).toBe(true);
    expect(shrunkResult.droppedLines).toBe(1);

    // File without trailing newline that later gets corrupted on the same line must be caught.
    const noNlFile = path.join(dir, "no-nl.jsonl");
    await fs.writeFile(noNlFile, `${JSON.stringify(header)}\n${JSON.stringify(message)}`, "utf-8");
    expect(await repairSessionFileIfNeeded({ sessionFile: noNlFile })).toEqual({ repaired: false, droppedLines: 0 });
    await fs.appendFile(noNlFile, "TRAILING_GARBAGE\n", "utf-8");
    const noNlResult = await repairSessionFileIfNeeded({ sessionFile: noNlFile });
    expect(noNlResult.repaired).toBe(true);
    expect(noNlResult.droppedLines).toBe(1);
  });

  it("seeds the transcript-seq cache off-loop so the next append does zero sync full-file scans", async () => {
    resetSessionTranscriptSeqSeedCacheForTest();
    const { file } = await createTempSessionPath();
    const header = {
      type: "session",
      version: 3,
      id: "00000000-0000-4000-8000-000000000001",
      timestamp: new Date(0).toISOString(),
      cwd: path.dirname(file),
    };
    const entries = [
      {
        type: "message",
        id: "00000001",
        parentId: null,
        timestamp: new Date(1000).toISOString(),
        message: { role: "user", content: "hi" },
      },
      {
        type: "custom",
        id: "00000002",
        parentId: "00000001",
        timestamp: new Date(2000).toISOString(),
        customType: "player-one.bookkeeping",
        data: {},
      },
      {
        type: "message",
        id: "00000003",
        parentId: "00000002",
        timestamp: new Date(3000).toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
      },
    ];
    await fs.writeFile(file, `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");

    expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(0);

    const manager = SessionManager.open(file);
    installSessionTranscriptSeqTracker(manager);
    const nextId = manager.appendMessage({ role: "user", content: "next", timestamp: 4000 });
    expect(getSessionTranscriptSeqForEntry(manager, nextId)).toBe(3);
    expect(getSessionTranscriptSeqSeedCacheStatsForTest().fullScans).toBe(0);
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

describe("persisted repair watermark across restarts", () => {
  async function createPersistedWatermarkFixture(): Promise<{
    stateDir: string;
    file: string;
    fileSize: number;
    seqEntries: number;
  }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-persisted-wm-"));
    tempDirs.push(dir);
    const stateDir = path.join(dir, "state");
    await fs.mkdir(stateDir, { recursive: true });
    const file = path.join(dir, "session.jsonl");
    const lines: string[] = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "persisted-wm-session",
        timestamp: "2026-12-06T00:00:00.000Z",
        cwd: dir,
      }),
    ];
    let parentId: string | null = null;
    let seqEntries = 0;
    for (let i = 1; i <= 360; i += 1) {
      const id = i.toString(16).padStart(8, "0");
      lines.push(
        JSON.stringify({
          type: "message",
          id,
          parentId,
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          message: {
            role: i % 2 === 1 ? "user" : "assistant",
            content:
              i % 2 === 1
                ? `user ${i} ${"x".repeat(850)}`
                : [{ type: "text", text: `assistant ${i} ${"y".repeat(850)}` }],
            timestamp: 1_700_000_000_000 + i * 1000,
          },
        }),
      );
      parentId = id;
      seqEntries += 1;
    }
    const firstKeptId = (359).toString(16).padStart(8, "0");
    lines.push(
      JSON.stringify({
        type: "compaction",
        id: "c0000001",
        parentId,
        timestamp: "2026-12-06T00:10:00.000Z",
        summary: "compaction summary",
        firstKeptEntryId: firstKeptId,
        tokensBefore: 90_000,
      }),
    );
    seqEntries += 1;
    lines.push(
      JSON.stringify({
        type: "message",
        id: "a0000001",
        parentId: "c0000001",
        timestamp: "2026-12-06T00:11:00.000Z",
        message: { role: "user", content: "after compaction", timestamp: 1_700_001_000_000 },
      }),
    );
    seqEntries += 1;
    lines.push(
      JSON.stringify({
        type: "message",
        id: "a0000002",
        parentId: "a0000001",
        timestamp: "2026-12-06T00:11:05.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "ready" }],
          timestamp: 1_700_001_005_000,
        },
      }),
    );
    seqEntries += 1;
    await fs.writeFile(file, `${lines.join("\n")}\n`, "utf-8");
    const fileSize = (await fs.stat(file)).size;
    expect(fileSize).toBeGreaterThan(300 * 1024);
    return { stateDir, file, fileSize, seqEntries };
  }

  async function withIsolatedStateDir<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      return await fn();
    } finally {
      if (prev === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prev;
      }
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();
    }
  }

  async function measureBytesRead(file: string, fn: () => Promise<unknown>): Promise<number> {
    let total = 0;
    const realOpen = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) !== path.resolve(file)) {
        return handle;
      }
      const realRead = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
      handle.read = (async (...readArgs: unknown[]) => {
        const out = await realRead(...readArgs);
        total += out.bytesRead;
        return out;
      }) as typeof handle.read;
      return handle;
    }) as typeof fs.open);
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
    return total;
  }

  it("rehydrates watermark, pre-compaction metadata, and seq seed across a restart by reading only head/tail samples", async () => {
    const { stateDir, file, seqEntries } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      // Cold scan persists the watermark to disk.
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });

      // Simulate process restart: wipe all in-memory caches while leaving the disk cache intact.
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const restartBytesRead = await measureBytesRead(file, async () => {
        expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      });
      // Must verify only 4 KB head + 4 KB tail (<= 16 KB), NOT full > 300 KB file.
      expect(restartBytesRead).toBeGreaterThan(0);
      expect(restartBytesRead).toBeLessThanOrEqual(16 * 1024);

      const stat = await fs.stat(file, { bigint: true });
      const meta = getTranscriptPreCompactionMetadata(file, {
        size: Number(stat.size),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
        birthtimeNs: stat.birthtimeNs.toString(),
        dev: stat.dev.toString(),
        ino: stat.ino.toString(),
      });
      expect(meta?.hasCompaction).toBe(true);
      expect(planTailTranscriptAppend(file)?.rawSeq).toBe(seqEntries);

      const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
      expect(opened.path).toBe("tail");
      expect(isTailLoadedSessionManager(opened.manager)).toBe(true);
    });
  });

  it("rejects persisted watermark and runs full repair when size changes (external append of malformed line)", async () => {
    const { stateDir, file } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      await fs.appendFile(file, '{"type":"message","corrupt"\n', "utf-8");
      const result = await repairSessionFileIfNeeded({ sessionFile: file });
      expect(result.repaired).toBe(true);
      expect(result.droppedLines).toBe(1);
    });
  });

  it("rejects persisted watermark and runs full repair when mtime changes (same-size in-place external edit)", async () => {
    const { stateDir, file } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      // Corrupt one middle JSON line's opening in-place (exact same file size, updated mtime/ctime).
      const beforeStat = await fs.stat(file);
      const raw = Buffer.from(await fs.readFile(file));
      const midLineStart = raw.indexOf('\n{"type":"message"', Math.floor(raw.length / 2)) + 1;
      expect(midLineStart).toBeGreaterThan(0);
      const handle = await fs.open(file, "r+");
      try {
        await handle.write(Buffer.from("{{BROKEN", "utf-8"), 0, 8, midLineStart);
      } finally {
        await handle.close();
      }
      // Guarantee mtime advances even on coarse filesystems.
      const bumped = new Date(beforeStat.mtimeMs + 5000);
      await fs.utimes(file, bumped, bumped);
      expect((await fs.stat(file)).size).toBe(beforeStat.size);

      const result = await repairSessionFileIfNeeded({ sessionFile: file });
      expect(result.repaired).toBe(true);
      expect(result.droppedLines).toBe(1);
    });
  });

  it("rejects persisted watermark and runs full repair when inode changes (atomic replace with same size and preserved mtime)", async () => {
    const { stateDir, file } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const beforeStat = await fs.stat(file);
      const raw = Buffer.from(await fs.readFile(file));
      // Corrupt one middle JSON line's opening keeping the exact byte length.
      const midLineStart = raw.indexOf('\n{"type":"message"', Math.floor(raw.length / 2)) + 1;
      expect(midLineStart).toBeGreaterThan(0);
      raw.write("{{BROKEN", midLineStart, "utf-8");
      const replacement = `${file}.external-replace`;
      await fs.writeFile(replacement, raw);
      await fs.utimes(replacement, beforeStat.atime, beforeStat.mtime);
      await fs.rename(replacement, file);

      const afterStat = await fs.stat(file);
      expect(afterStat.size).toBe(beforeStat.size);
      expect(afterStat.ino).not.toBe(beforeStat.ino);

      const result = await repairSessionFileIfNeeded({ sessionFile: file });
      expect(result.repaired).toBe(true);
      expect(result.droppedLines).toBe(1);
    });
  });

  it("rejects persisted watermark and runs full repair when tail is corrupted in-place with restored mtime", async () => {
    const { stateDir, file } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const beforeStat = await fs.stat(file);
      const raw = Buffer.from(await fs.readFile(file));
      const lastLineStart = raw.lastIndexOf('\n{"type":"message"') + 1;
      expect(lastLineStart).toBeGreaterThan(0);
      const handle = await fs.open(file, "r+");
      try {
        // Corrupt the final JSON line's opening in-place (same size, same inode).
        await handle.write(Buffer.from("{{BROKEN", "utf-8"), 0, 8, lastLineStart);
      } finally {
        await handle.close();
      }
      // Restore original mtime to test ctime + tail SHA-256 protection.
      await fs.utimes(file, beforeStat.atime, beforeStat.mtime);

      const result = await repairSessionFileIfNeeded({ sessionFile: file });
      expect(result.repaired).toBe(true);
      expect(result.droppedLines).toBe(1);
    });
  });

  it("refreshes and persists watermark incrementally at turn teardown so restart verifies updated file in <= 16 KB", async () => {
    const { stateDir, file, seqEntries } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });

      // Simulate turn appending two messages, then clean turn teardown refresh.
      const appended = [
        JSON.stringify({
          type: "message",
          id: "b0000001",
          parentId: "a0000002",
          timestamp: "2026-12-06T00:12:00.000Z",
          message: { role: "user", content: "turn follow-up", timestamp: 1_700_002_000_000 },
        }),
        JSON.stringify({
          type: "message",
          id: "b0000002",
          parentId: "b0000001",
          timestamp: "2026-12-06T00:12:05.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 1_700_002_005_000 },
        }),
      ];
      await fs.appendFile(file, `${appended.join("\n")}\n`, "utf-8");
      await refreshAndPersistSessionFileRepairWatermark(file);

      // Simulate restart.
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const restartBytes = await measureBytesRead(file, async () => {
        expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      });
      expect(restartBytes).toBeGreaterThan(0);
      expect(restartBytes).toBeLessThanOrEqual(16 * 1024);
      expect(planTailTranscriptAppend(file)?.rawSeq).toBe(seqEntries + 2);
    });
  });

  it("recovers cleanly when the persisted watermark file on disk is corrupt JSON", async () => {
    const { stateDir, file } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      const cacheDir = path.join(stateDir, "cache", "transcript-repair-watermarks");
      const cacheFiles = await fs.readdir(cacheDir);
      expect(cacheFiles.length).toBeGreaterThan(0);
      await fs.writeFile(path.join(cacheDir, cacheFiles[0]), "{not valid json", "utf-8");

      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
    });
  });

  it("rejects persisted watermarks from an older seq or pre-compaction semantics version and re-scans", async () => {
    const { stateDir, file, fileSize, seqEntries } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      const cacheDir = path.join(stateDir, "cache", "transcript-repair-watermarks");
      const cacheFiles = await fs.readdir(cacheDir);
      expect(cacheFiles.length).toBe(1);
      const cachePath = path.join(cacheDir, cacheFiles[0]);

      // Simulate a persisted watermark from an older roll with a stale seqSemanticsVersion and wrong rawSeq.
      const stored = JSON.parse(await fs.readFile(cachePath, "utf-8")) as Record<string, unknown>;
      stored.seqSemanticsVersion = 0;
      stored.rawSeq = 999_999;
      await fs.writeFile(cachePath, JSON.stringify(stored), "utf-8");

      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const rescanBytes = await measureBytesRead(file, async () => {
        expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      });
      // Must re-scan the entire file rather than trusting the stale-version cached rawSeq.
      expect(rescanBytes).toBeGreaterThanOrEqual(fileSize);
      expect(planTailTranscriptAppend(file)?.rawSeq).toBe(seqEntries);

      // Same check for stale preCompactionSemanticsVersion.
      const stored2 = JSON.parse(await fs.readFile(cachePath, "utf-8")) as Record<string, unknown>;
      stored2.preCompactionSemanticsVersion = 0;
      await fs.writeFile(cachePath, JSON.stringify(stored2), "utf-8");

      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const rescanBytes2 = await measureBytesRead(file, async () => {
        expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      });
      expect(rescanBytes2).toBeGreaterThanOrEqual(fileSize);
    });
  });

  it("rejects persisted watermark on headSha256 or tailSha256 mismatch even when all stat fields match", async () => {
    const { stateDir, file, fileSize } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      const cacheDir = path.join(stateDir, "cache", "transcript-repair-watermarks");
      const cacheFiles = await fs.readdir(cacheDir);
      const cachePath = path.join(cacheDir, cacheFiles[0]);

      // Alter headSha256 only while the transcript file's stat on disk stays 100% unchanged.
      const storedHead = JSON.parse(await fs.readFile(cachePath, "utf-8")) as Record<string, unknown>;
      storedHead.headSha256 = "0".repeat(64);
      await fs.writeFile(cachePath, JSON.stringify(storedHead), "utf-8");

      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const headRescan = await measureBytesRead(file, async () => {
        expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      });
      expect(headRescan).toBeGreaterThanOrEqual(fileSize);

      // Alter tailSha256 only while the transcript file's stat on disk stays 100% unchanged.
      const storedTail = JSON.parse(await fs.readFile(cachePath, "utf-8")) as Record<string, unknown>;
      storedTail.tailSha256 = "f".repeat(64);
      await fs.writeFile(cachePath, JSON.stringify(storedTail), "utf-8");

      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const tailRescan = await measureBytesRead(file, async () => {
        expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      });
      expect(tailRescan).toBeGreaterThanOrEqual(fileSize);
    });
  });

  it("hydrates persisted watermark incrementally across restart after a ~400 B tail append instead of full-scanning", async () => {
    const { stateDir, file, fileSize, seqEntries } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      // Cold scan persists the watermark to disk.
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });

      // Simulate restart: wipe all in-memory caches while keeping the disk watermark.
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      // Simulate a ~400 B valid tail append arriving after turn teardown and before Turn 1 after restart.
      const appendedLine = `${JSON.stringify({
        type: "message",
        id: "b0000400",
        parentId: "a0000002",
        timestamp: "2026-12-06T00:12:30.000Z",
        message: {
          role: "user",
          content: `post-teardown tail append ${"z".repeat(180)}`,
          timestamp: 1_700_002_100_000,
        },
      })}\n`;
      const appendedBytes = Buffer.byteLength(appendedLine, "utf-8");
      expect(appendedBytes).toBeGreaterThanOrEqual(350);
      expect(appendedBytes).toBeLessThanOrEqual(450);
      await fs.appendFile(file, appendedLine, "utf-8");

      const scans: RepairScanStats[] = [];
      const restartBytesRead = await measureBytesRead(file, async () => {
        expect(
          await repairSessionFileIfNeeded({
            sessionFile: file,
            onScan: (stats) => scans.push(stats),
          }),
        ).toEqual({ repaired: false, droppedLines: 0 });
      });
      // Must verify only head/boundary-tail samples + appended delta + re-persist samples (<= 24 KB),
      // NOT full-scan the > 300 KB transcript.
      expect(restartBytesRead).toBeGreaterThan(0);
      expect(restartBytesRead).toBeLessThanOrEqual(24 * 1024);
      expect(restartBytesRead).toBeLessThan(fileSize);
      expect(scans).toHaveLength(1);
      expect(scans[0]).toMatchObject({ mode: "incremental", bytesScanned: appendedBytes });
      expect(planTailTranscriptAppend(file)?.rawSeq).toBe(seqEntries + 1);

      const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
      expect(opened.path).toBe("tail");
      expect(isTailLoadedSessionManager(opened.manager)).toBe(true);

      // A second restart with no further appends must hit the newly re-persisted watermark in <= 16 KB.
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const secondScans: RepairScanStats[] = [];
      const secondRestartBytesRead = await measureBytesRead(file, async () => {
        expect(
          await repairSessionFileIfNeeded({
            sessionFile: file,
            onScan: (stats) => secondScans.push(stats),
          }),
        ).toEqual({ repaired: false, droppedLines: 0 });
      });
      expect(secondRestartBytesRead).toBeGreaterThan(0);
      expect(secondRestartBytesRead).toBeLessThanOrEqual(16 * 1024);
      expect(secondScans).toHaveLength(1);
      expect(secondScans[0]).toMatchObject({ mode: "hit", bytesScanned: 8192 });
      expect(planTailTranscriptAppend(file)?.rawSeq).toBe(seqEntries + 1);

      // In-memory exact hit reports mode="hit" with bytesScanned=0.
      const memScans: RepairScanStats[] = [];
      expect(
        await repairSessionFileIfNeeded({
          sessionFile: file,
          onScan: (stats) => memScans.push(stats),
        }),
      ).toEqual({ repaired: false, droppedLines: 0 });
      expect(memScans).toHaveLength(1);
      expect(memScans[0]).toMatchObject({ mode: "hit", bytesScanned: 0 });
    });
  });

  it("warmTranscriptSeedFromWatermarkOrScan also hydrates incrementally across restart after a ~400 B tail append", async () => {
    const { stateDir, file, fileSize, seqEntries } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const appendedLine = `${JSON.stringify({
        type: "message",
        id: "b0000401",
        parentId: "a0000002",
        timestamp: "2026-12-06T00:12:35.000Z",
        message: {
          role: "user",
          content: `warm append ${"w".repeat(200)}`,
          timestamp: 1_700_002_200_000,
        },
      })}\n`;
      await fs.appendFile(file, appendedLine, "utf-8");

      const warmBytesRead = await measureBytesRead(file, async () => {
        expect(await warmTranscriptSeedFromWatermarkOrScan(file)).toBe(true);
      });
      expect(warmBytesRead).toBeGreaterThan(0);
      expect(warmBytesRead).toBeLessThanOrEqual(24 * 1024);
      expect(warmBytesRead).toBeLessThan(fileSize);
      expect(planTailTranscriptAppend(file)?.rawSeq).toBe(seqEntries + 1);
    });
  });

  it("rejects persisted watermark and forces full scan when file is truncated after watermark", async () => {
    const { stateDir, file, fileSize } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const truncatedSize = Math.floor(fileSize / 2);
      await fs.truncate(file, truncatedSize);

      let result: Awaited<ReturnType<typeof repairSessionFileIfNeeded>> | undefined;
      const bytesRead = await measureBytesRead(file, async () => {
        result = await repairSessionFileIfNeeded({ sessionFile: file });
      });
      expect(bytesRead).toBeGreaterThanOrEqual(truncatedSize);
      expect(result?.repaired).toBe(true);
      expect(result?.droppedLines).toBe(1);
    });
  });

  it("rejects persisted watermark and forces full scan when head is edited before boundary alongside a tail append", async () => {
    const { stateDir, file, fileSize } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      // Corrupt the first message line (within the head 4 KB sample) preserving byte length, then append 400 B.
      const raw = Buffer.from(await fs.readFile(file));
      const firstMsgStart = raw.indexOf('\n{"type":"message"') + 1;
      expect(firstMsgStart).toBeGreaterThan(0);
      expect(firstMsgStart).toBeLessThan(4096 - 16);
      const handle = await fs.open(file, "r+");
      try {
        await handle.write(Buffer.from("{{BROKEN", "utf-8"), 0, 8, firstMsgStart);
      } finally {
        await handle.close();
      }
      await fs.appendFile(
        file,
        `${JSON.stringify({
          type: "message",
          id: "b0000402",
          parentId: "a0000002",
          timestamp: "2026-12-06T00:12:40.000Z",
          message: { role: "user", content: `append ${"x".repeat(200)}`, timestamp: 1_700_002_300_000 },
        })}\n`,
        "utf-8",
      );

      let result: Awaited<ReturnType<typeof repairSessionFileIfNeeded>> | undefined;
      const bytesRead = await measureBytesRead(file, async () => {
        result = await repairSessionFileIfNeeded({ sessionFile: file });
      });
      expect(bytesRead).toBeGreaterThanOrEqual(fileSize);
      expect(result?.repaired).toBe(true);
      expect(result?.droppedLines).toBe(1);
    });
  });

  it("rejects persisted watermark and forces full scan when boundary tail is edited before boundary alongside a tail append", async () => {
    const { stateDir, file, fileSize } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      // Corrupt the last line right before verifiedBytes (within the 4 KB boundary tail), then append 400 B.
      const raw = Buffer.from(await fs.readFile(file));
      const lastLineStart = raw.lastIndexOf('\n{"type":"message"') + 1;
      expect(lastLineStart).toBeGreaterThan(fileSize - 4096);
      const handle = await fs.open(file, "r+");
      try {
        await handle.write(Buffer.from("{{BROKEN", "utf-8"), 0, 8, lastLineStart);
      } finally {
        await handle.close();
      }
      await fs.appendFile(
        file,
        `${JSON.stringify({
          type: "message",
          id: "b0000403",
          parentId: "a0000002",
          timestamp: "2026-12-06T00:12:45.000Z",
          message: { role: "user", content: `append ${"y".repeat(200)}`, timestamp: 1_700_002_400_000 },
        })}\n`,
        "utf-8",
      );

      let result: Awaited<ReturnType<typeof repairSessionFileIfNeeded>> | undefined;
      const bytesRead = await measureBytesRead(file, async () => {
        result = await repairSessionFileIfNeeded({ sessionFile: file });
      });
      expect(bytesRead).toBeGreaterThanOrEqual(fileSize);
      expect(result?.repaired).toBe(true);
      expect(result?.droppedLines).toBe(1);
    });
  });

  it("rejects persisted watermark and forces full scan on atomic rewrite-in-place with larger size (inode change + append)", async () => {
    const { stateDir, file, fileSize } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      const beforeStat = await fs.stat(file);
      const raw = Buffer.from(await fs.readFile(file));
      const midLineStart = raw.indexOf('\n{"type":"message"', Math.floor(raw.length / 2)) + 1;
      expect(midLineStart).toBeGreaterThan(0);
      raw.write("{{BROKEN", midLineStart, "utf-8");
      const appended = Buffer.from(
        `${JSON.stringify({
          type: "message",
          id: "b0000404",
          parentId: "a0000002",
          timestamp: "2026-12-06T00:12:50.000Z",
          message: { role: "user", content: `rewritten + append ${"q".repeat(180)}`, timestamp: 1_700_002_500_000 },
        })}\n`,
        "utf-8",
      );
      const replacement = `${file}.external-rewrite`;
      await fs.writeFile(replacement, Buffer.concat([raw, appended]));
      await fs.rename(replacement, file);
      expect((await fs.stat(file)).ino).not.toBe(beforeStat.ino);

      let result: Awaited<ReturnType<typeof repairSessionFileIfNeeded>> | undefined;
      const bytesRead = await measureBytesRead(file, async () => {
        result = await repairSessionFileIfNeeded({ sessionFile: file });
      });
      expect(bytesRead).toBeGreaterThanOrEqual(fileSize);
      expect(result?.repaired).toBe(true);
      expect(result?.droppedLines).toBe(1);
    });
  });

  it("rejects persisted watermark and forces full scan when persisted watermark had no trailing newline and bytes are appended", async () => {
    const { stateDir, file } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      // Strip the trailing newline BEFORE the initial scan so the persisted watermark records endsWithNewline=false.
      const raw = await fs.readFile(file, "utf-8");
      expect(raw.endsWith("\n")).toBe(true);
      await fs.writeFile(file, raw.slice(0, -1), "utf-8");
      const trimmedSize = (await fs.stat(file)).size;

      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      // Appending a JSONL line without a prior newline fuses two JSON objects into one corrupt line.
      await fs.appendFile(
        file,
        `${JSON.stringify({
          type: "message",
          id: "b0000405",
          parentId: "a0000002",
          timestamp: "2026-12-06T00:12:55.000Z",
          message: { role: "user", content: `fused ${"f".repeat(180)}`, timestamp: 1_700_002_600_000 },
        })}\n`,
        "utf-8",
      );

      let result: Awaited<ReturnType<typeof repairSessionFileIfNeeded>> | undefined;
      const bytesRead = await measureBytesRead(file, async () => {
        result = await repairSessionFileIfNeeded({ sessionFile: file });
      });
      expect(bytesRead).toBeGreaterThanOrEqual(trimmedSize);
      expect(result?.repaired).toBe(true);
      expect(result?.droppedLines).toBe(1);
    });
  });

  it("falls back to full scan when a non-linear branched entry is appended after persisted watermark", async () => {
    const { stateDir, file, fileSize, seqEntries } = await createPersistedWatermarkFixture();
    await withIsolatedStateDir(stateDir, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
      resetSessionFileRepairWatermarkForTests();
      resetTranscriptPreCompactionMetadataForTests();
      resetSessionTranscriptSeqSeedCacheForTest();

      // Branch off an earlier ancestor (`a0000001`) rather than the current leaf (`a0000002`).
      await fs.appendFile(
        file,
        `${JSON.stringify({
          type: "message",
          id: "b0000406",
          parentId: "a0000001",
          timestamp: "2026-12-06T00:13:00.000Z",
          message: { role: "user", content: "branched message", timestamp: 1_700_002_700_000 },
        })}\n`,
        "utf-8",
      );

      const scans: RepairScanStats[] = [];
      const bytesRead = await measureBytesRead(file, async () => {
        expect(
          await repairSessionFileIfNeeded({
            sessionFile: file,
            onScan: (stats) => scans.push(stats),
          }),
        ).toEqual({ repaired: false, droppedLines: 0 });
      });
      expect(bytesRead).toBeGreaterThanOrEqual(fileSize);
      expect(scans).toHaveLength(1);
      expect(scans[0]?.mode).toBe("full");
      expect(scans[0]?.bytesScanned).toBeGreaterThanOrEqual(fileSize);
      expect(planTailTranscriptAppend(file)?.rawSeq).toBe(seqEntries + 1);
    });
  });
});
