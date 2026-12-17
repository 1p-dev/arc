import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeBusiestLoopHolderSinceLastRead } from "../infra/loop-holders.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  dropIndex,
  getMessageOffsetIndexCacheStatsForTests,
  getSessionTranscriptStats,
  readHistoryPage,
  readHistoryPageAsync,
  recordSessionTranscriptMutation,
} from "./chat-history-index.js";

let tmpDir: string;
let transcriptPath: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "offset-index-async-"));
  dbPath = nodePath.join(tmpDir, "test.db");
  setPlayerOneDbPathForTests(dbPath);
  // Open and migrate the isolated DB ahead of the lag probe, matching a live
  // gateway whose 1p.db is already open before serving history reads.
  getPlayerOneDb();
  transcriptPath = nodePath.join(tmpDir, "transcript.jsonl");
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function writeLargeTranscript(filePath: string, messageCount: number, payloadBytesPerMessage: number): number {
  const pad = "x".repeat(payloadBytesPerMessage);
  const fd = nodeFs.openSync(filePath, "w");
  try {
    const headerLine = `${JSON.stringify({
      type: "session",
      version: 3,
      id: "large-session",
      timestamp: "2026-12-09T05:00:00.000Z",
      playerOneSessionVersion: 1,
    })}\n`;
    nodeFs.writeSync(fd, headerLine);

    const chunkLines: string[] = [];
    let chunkBytes = 0;
    const flush = () => {
      if (chunkLines.length === 0) {
        return;
      }
      nodeFs.writeSync(fd, chunkLines.join(""));
      chunkLines.length = 0;
      chunkBytes = 0;
    };

    for (let i = 1; i <= messageCount; i += 1) {
      const role = i % 2 === 1 ? "user" : "assistant";
      const line = `${JSON.stringify({
        id: `m-${i}`,
        parentId: i === 1 ? null : `m-${i - 1}`,
        type: "message",
        message: {
          role,
          content: [{ type: "text", text: `msg-${i}:${pad}` }],
          timestamp: new Date(1_765_256_400_000 + i * 1_000).toISOString(),
          ...(role === "assistant" ? { usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 } } : {}),
        },
      })}\n`;
      chunkLines.push(line);
      chunkBytes += line.length;
      if (chunkBytes >= 1024 * 1024) {
        flush();
      }
    }
    flush();
  } finally {
    nodeFs.closeSync(fd);
  }
  return nodeFs.statSync(filePath).size;
}

/**
 * Measures event-loop cooperation during an async index operation without
 * relying on wall-clock interval gaps (which include OS descheduling under
 * runner-host load):
 * - `yields`: exact `setImmediate` yields scheduled by the operation.
 * - `ticks`: 10 ms timer callbacks that actually ran interleaved with it.
 * - `maxSliceCpuMs`: worst thread CPU time (user + system) burned between two
 *   timer ticks (or before completion); immune to host CPU contention, while
 *   catching any unchunked synchronous scan/hash/SQLite regression.
 * - `maxSliceEluMs`: worst active event-loop utilization delta between ticks
 *   (ignores idle poll time, catches synchronous sleeps/blocking waits).
 */
type CooperationMeasurement<T> = {
  result: T;
  maxSliceCpuMs: number;
  totalCpuMs: number;
  maxSliceEluMs: number;
  ticks: number;
  yields: number;
};

async function measureEventLoopCooperation<T>(work: () => Promise<T>): Promise<CooperationMeasurement<T>> {
  const immediateSpy = vi.spyOn(globalThis, "setImmediate");

  let lastCpu = process.threadCpuUsage();
  let lastElu = performance.eventLoopUtilization();
  let maxSliceCpuMs = 0;
  let totalCpuMs = 0;
  let maxSliceEluMs = 0;
  let ticks = 0;

  const sample = () => {
    const cpu = process.threadCpuUsage();
    const cpuMs = (cpu.user - lastCpu.user + (cpu.system - lastCpu.system)) / 1_000;
    lastCpu = cpu;
    totalCpuMs += cpuMs;
    if (cpuMs > maxSliceCpuMs) {
      maxSliceCpuMs = cpuMs;
    }

    const elu = performance.eventLoopUtilization();
    const eluMs = performance.eventLoopUtilization(elu, lastElu).active;
    lastElu = elu;
    if (eluMs > maxSliceEluMs) {
      maxSliceEluMs = eluMs;
    }
  };

  const interval = setInterval(() => {
    sample();
    ticks += 1;
  }, 10);

  try {
    const result = await work();
    sample();
    return { result, maxSliceCpuMs, totalCpuMs, maxSliceEluMs, ticks, yields: immediateSpy.mock.calls.length };
  } finally {
    clearInterval(interval);
    immediateSpy.mockRestore();
  }
}

/** Thread CPU time (user + system, ms) consumed by a synchronous call. */
function measureSyncCpuMs<T>(work: () => T): { result: T; cpuMs: number } {
  const before = process.threadCpuUsage();
  const result = work();
  const after = process.threadCpuUsage();
  return { result, cpuMs: (after.user - before.user + (after.system - before.system)) / 1_000 };
}

// Per-slice thread-CPU ceiling: each yielded slice targets ~12 ms / 500 rows,
// whereas an unchunked 100+ MB rebuild or prefix hash burns hundreds to >1,000 ms
// of CPU in one event-loop turn. Thread CPU ignores OS descheduling under load.
const MAX_SLICE_CPU_MS = 200;
// Generous event-loop active-time backstop: catches multi-second synchronous
// waits (such as a blocking SQLite lock/sleep) that thread CPU does not count,
// while leaving headroom for runner-host CFS throttling mid-slice.
const MAX_SLICE_ELU_BACKSTOP_MS = 2_000;

describe("chat-history-index non-blocking async rebuild and prefix proof (T-1209)", () => {
  it("rebuilds a 100+ MB transcript and proves its cold-restart prefix without holding the event loop >200 ms, matching sync page output identically", async () => {
    // ~50,000 messages x ~2.1 KB each ≈ 115 MB (matching mai's 45k-54k row sessions).
    const messageCount = 50_000;
    const fileSize = writeLargeTranscript(transcriptPath, messageCount, 2_100);
    expect(fileSize).toBeGreaterThan(100 * 1024 * 1024);

    const asyncSession = "sess-100mb-async";
    const syncSession = "sess-100mb-sync";

    // 1. Cold async rebuild on 100+ MB transcript: yields across bounded slices
    //    with no single turn burning >= 200 ms of thread CPU.
    takeBusiestLoopHolderSinceLastRead();
    const coldRun = await measureEventLoopCooperation(() =>
      readHistoryPageAsync(asyncSession, transcriptPath, { limit: 50 }),
    );
    const coldHolder = takeBusiestLoopHolderSinceLastRead();

    // 50,000 rows in 500-row batches yields at least twice per batch (~200 yields).
    expect(coldRun.yields).toBeGreaterThanOrEqual(50);
    expect(coldRun.ticks).toBeGreaterThan(1);
    expect(coldRun.maxSliceCpuMs).toBeLessThan(MAX_SLICE_CPU_MS);
    expect(coldRun.maxSliceEluMs).toBeLessThan(MAX_SLICE_ELU_BACKSTOP_MS);
    expect(coldRun.result.totalCount).toBe(messageCount);
    expect(coldRun.result.messages).toHaveLength(50);
    expect(coldHolder?.name).toBe("chat-history-index:build-full-slice");

    // 2. Compare against sync `readHistoryPage`: identical page output and stats,
    //    sync buildFull attributes its hold via recordLoopHolder, and each async
    //    slice burns only a fraction of the synchronous rebuild's CPU cost.
    takeBusiestLoopHolderSinceLastRead();
    const { result: syncPage, cpuMs: syncCpuMs } = measureSyncCpuMs(() =>
      readHistoryPage(syncSession, transcriptPath, { limit: 50 }),
    );
    const syncHolder = takeBusiestLoopHolderSinceLastRead();
    expect(syncHolder?.name).toBe("chat-history-index:build-full");
    expect(coldRun.maxSliceCpuMs).toBeLessThan(Math.max(syncCpuMs / 3, 25));
    expect(coldRun.result.messages).toEqual(syncPage.messages);
    expect(coldRun.result.totalCount).toBe(syncPage.totalCount);
    expect(coldRun.result.latestSeq).toBe(syncPage.latestSeq);
    expect(coldRun.result.oldestSeq).toBe(syncPage.oldestSeq);
    expect(coldRun.result.hasMore).toBe(syncPage.hasMore);
    expect(coldRun.result.throughSeq).toBe(syncPage.throughSeq);
    expect(coldRun.result.rev).toBe(syncPage.rev);
    expect(coldRun.result.playerOneSessionVersion).toBe(syncPage.playerOneSessionVersion);

    const asyncBeforePage = await readHistoryPageAsync(asyncSession, transcriptPath, {
      limit: 20,
      before: coldRun.result.oldestSeq ?? undefined,
    });
    const syncBeforePage = readHistoryPage(syncSession, transcriptPath, {
      limit: 20,
      before: syncPage.oldestSeq ?? undefined,
    });
    expect(asyncBeforePage.messages).toEqual(syncBeforePage.messages);
    expect(asyncBeforePage.oldestSeq).toBe(syncBeforePage.oldestSeq);
    expect(asyncBeforePage.hasMore).toBe(syncBeforePage.hasMore);

    const asyncStats = await getSessionTranscriptStats({ sessionId: asyncSession, transcriptPath });
    const syncStats = await getSessionTranscriptStats({ sessionId: syncSession, transcriptPath });
    expect(asyncStats).toEqual(syncStats);

    // 3. Cold-restart appendExtendAsync prefix proof on the same 100+ MB file:
    //    simulate a gateway restart by advancing the mutation epoch so in-memory
    //    hash states are cleared while persisted SQLite rows and lineage remain.
    const initialLineage = coldRun.result.lineage;
    expect(initialLineage).toBeTruthy();
    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: nodePath.join(tmpDir, "other-session.jsonl"),
      epoch: `restart-epoch-${Date.now()}`,
      generation: 1,
      reason: "rewrite",
    });

    const appendedLine = `${JSON.stringify({
      id: `m-${messageCount + 1}`,
      parentId: `m-${messageCount}`,
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "post-restart-appended-message" }],
        timestamp: "2026-12-09T06:00:00.000Z",
      },
    })}\n`;
    nodeFs.appendFileSync(transcriptPath, appendedLine, "utf8");

    const prefixBytesBefore = getMessageOffsetIndexCacheStatsForTests().fallbackPrefixBytesHashed;
    takeBusiestLoopHolderSinceLastRead();
    const extendRun = await measureEventLoopCooperation(() =>
      readHistoryPageAsync(asyncSession, transcriptPath, { limit: 5 }),
    );
    const prefixBytesAfter = getMessageOffsetIndexCacheStatsForTests().fallbackPrefixBytesHashed;

    expect(extendRun.result.lineage).toBe(initialLineage);
    expect(extendRun.result.totalCount).toBe(messageCount + 1);
    expect(prefixBytesAfter - prefixBytesBefore).toBeLessThanOrEqual(64 * 1024);
    expect(extendRun.maxSliceCpuMs).toBeLessThan(MAX_SLICE_CPU_MS);
    expect(extendRun.maxSliceEluMs).toBeLessThan(MAX_SLICE_ELU_BACKSTOP_MS);

    // 4. Rebuilding over an existing 50,001-row index (chunked DELETE + INSERT)
    //    yields across delete and insert batches and stays under the CPU slice cap.
    dropIndex(syncSession);
    const staleRebuildSession = asyncSession;
    // Rewrite last byte so prefix proof fails and forces buildFullAsync over
    // the existing 50,001 rows in chat_history_offsets.
    const fh = nodeFs.openSync(transcriptPath, "r+");
    try {
      nodeFs.writeSync(fh, Buffer.from(" "), 0, 1, fileSize - 2);
    } finally {
      nodeFs.closeSync(fh);
    }
    const rebuildOverExisting = await measureEventLoopCooperation(() =>
      readHistoryPageAsync(staleRebuildSession, transcriptPath, { limit: 10 }),
    );
    expect(rebuildOverExisting.result.lineage).not.toBe(initialLineage);
    expect(rebuildOverExisting.yields).toBeGreaterThanOrEqual(50);
    expect(rebuildOverExisting.maxSliceCpuMs).toBeLessThan(MAX_SLICE_CPU_MS);
    expect(rebuildOverExisting.maxSliceEluMs).toBeLessThan(MAX_SLICE_ELU_BACKSTOP_MS);
    expect(rebuildOverExisting.ticks).toBeGreaterThan(1);
  }, 60_000);

  it("coalesces concurrent async reads for the same session without SQLite transaction collisions", async () => {
    const messageCount = 3_000;
    writeLargeTranscript(transcriptPath, messageCount, 4_000);
    const sessionId = "sess-concurrent-async";

    const [pageA, pageB, stats] = await Promise.all([
      readHistoryPageAsync(sessionId, transcriptPath, { limit: 25 }),
      readHistoryPageAsync(sessionId, transcriptPath, { limit: 10 }),
      getSessionTranscriptStats({ sessionId, transcriptPath }),
    ]);

    expect(pageA.totalCount).toBe(messageCount);
    expect(pageA.messages).toHaveLength(25);
    expect(pageB.totalCount).toBe(messageCount);
    expect(pageB.messages).toHaveLength(10);
    expect(pageB.lineage).toBe(pageA.lineage);
    expect(stats.itemCount).toBe(messageCount);
    expect(stats.messageCount).toBe(messageCount);
  }, 30_000);

  it("catches up same-inode growth during a 64+ MB cold-restart prefix proof without re-hashing the prefix (P2)", async () => {
    // ~30,000 messages x ~2.1 KB ≈ 69 MB.
    const messageCount = 30_000;
    const initialFileSize = writeLargeTranscript(transcriptPath, messageCount, 2_100);
    expect(initialFileSize).toBeGreaterThan(60 * 1024 * 1024);

    const sessionId = "sess-64mb-busy-restart";
    const initial = await readHistoryPageAsync(sessionId, transcriptPath, { limit: 10 });
    const initialLineage = initial.lineage;
    expect(initialLineage).toBeTruthy();
    expect(initial.totalCount).toBe(messageCount);

    // Downgrade the persisted header to a legacy 64-hex SHA-256 prefixDigest so
    // this test exercises the yielding full-prefix proof and mid-proof catch-up
    // path, then verifies the header upgrades to sample-v1 on commit.
    const legacyDigest = createHash("sha256").update(nodeFs.readFileSync(transcriptPath)).digest("hex");
    getPlayerOneDb()
      .prepare(`UPDATE chat_history_index SET prefixDigest = ? WHERE sessionId = ?`)
      .run(legacyDigest, sessionId);

    // Simulate a gateway restart: clear in-memory hash states while keeping
    // persisted SQLite rows and lineage.
    recordSessionTranscriptMutation({
      kind: "invalidate",
      path: nodePath.join(tmpDir, "other-session-p2.jsonl"),
      epoch: `restart-p2-${Date.now()}`,
      generation: 1,
      reason: "rewrite",
    });

    let nextIndex = messageCount + 1;
    const appendOne = () => {
      const idx = nextIndex;
      nextIndex += 1;
      nodeFs.appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          id: `m-${idx}`,
          parentId: `m-${idx - 1}`,
          type: "message",
          message: {
            role: idx % 2 === 1 ? "user" : "assistant",
            content: [{ type: "text", text: `busy-append-${idx}` }],
            timestamp: new Date(1_765_260_000_000 + idx * 1_000).toISOString(),
          },
        })}\n`,
        "utf8",
      );
    };

    // Initial post-restart line that triggers appendExtendAsync's cold prefix proof.
    appendOne();

    const prefixBytesBefore = getMessageOffsetIndexCacheStatsForTests().fallbackPrefixBytesHashed;
    let appendedDuringProof = 0;
    const appender = setInterval(() => {
      // Append strictly mid-prefix-proof (bounded to 3 appends, like the
      // buildFullAsync catch-up test below) so post-commit appends cannot race
      // readHistoryPageWithHeader under load and trigger a second prefix proof.
      const hashed = getMessageOffsetIndexCacheStatsForTests().fallbackPrefixBytesHashed - prefixBytesBefore;
      if (appendedDuringProof >= 3 || hashed === 0 || hashed >= initialFileSize) {
        if (appendedDuringProof >= 3 || hashed >= initialFileSize) {
          clearInterval(appender);
        }
        return;
      }
      appendOne();
      appendedDuringProof += 1;
    }, 5);

    let extendRun: CooperationMeasurement<Awaited<ReturnType<typeof readHistoryPageAsync>>>;
    try {
      extendRun = await measureEventLoopCooperation(() =>
        readHistoryPageAsync(sessionId, transcriptPath, { limit: 10 }),
      );
    } finally {
      clearInterval(appender);
    }
    const prefixBytesAfter = getMessageOffsetIndexCacheStatsForTests().fallbackPrefixBytesHashed;

    expect(appendedDuringProof).toBeGreaterThanOrEqual(1);
    expect(extendRun.result.lineage).toBe(initialLineage);
    expect(extendRun.result.totalCount).toBeGreaterThan(messageCount + 1);
    expect(prefixBytesAfter - prefixBytesBefore).toBe(initialFileSize);
    expect(extendRun.maxSliceCpuMs).toBeLessThan(MAX_SLICE_CPU_MS);
    expect(extendRun.maxSliceEluMs).toBeLessThan(MAX_SLICE_ELU_BACKSTOP_MS);
    const upgradedHeader = getPlayerOneDb()
      .prepare(`SELECT prefixDigest FROM chat_history_index WHERE sessionId = ?`)
      .get(sessionId) as { prefixDigest: string };
    expect(upgradedHeader.prefixDigest).toMatch(/^sample-v1:[0-9a-f]{64}:[0-9a-f]{64}$/u);
  }, 60_000);

  it("catches up cleanly when an active chat appends while buildFullAsync is yielding", async () => {
    const messageCount = 20_000;
    writeLargeTranscript(transcriptPath, messageCount, 2_100);
    const sessionId = "sess-active-append-async";
    const db = getPlayerOneDb();
    const countOffsets = db.prepare(`SELECT COUNT(*) AS count FROM chat_history_offsets WHERE sessionId = ?`);

    let appended = 0;
    const appendTimer = setInterval(() => {
      if (appended >= 3) {
        return;
      }
      // Wait until buildFullAsync has already opened the file, removed the
      // header, and flushed at least one offset batch so the append lands
      // strictly mid-rebuild regardless of host speed.
      const row = countOffsets.get(sessionId) as { count?: number } | undefined;
      if (!row?.count) {
        return;
      }
      appended += 1;
      const idx = messageCount + appended;
      nodeFs.appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          id: `m-${idx}`,
          parentId: `m-${idx - 1}`,
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: `appended-mid-rebuild-${appended}` }],
            timestamp: new Date(1_765_260_000_000 + idx * 1_000).toISOString(),
          },
        })}\n`,
        "utf8",
      );
    }, 5);

    try {
      const page = await readHistoryPageAsync(sessionId, transcriptPath, { limit: 5 });
      expect(appended).toBeGreaterThanOrEqual(1);
      expect(page.totalCount).toBeGreaterThan(messageCount);
    } finally {
      clearInterval(appendTimer);
    }

    const latest = await readHistoryPageAsync(sessionId, transcriptPath, { limit: 5 });
    expect(latest.totalCount).toBe(messageCount + appended);
    const lastMessage = latest.messages.at(-1) as { content?: Array<{ text?: string }> } | undefined;
    expect(lastMessage?.content?.[0]?.text).toBe(`appended-mid-rebuild-${appended}`);
  }, 30_000);

  it("preserves entry_remap aliases emitted while buildFullAsync has temporarily removed the header", async () => {
    const messageCount = 20_000;
    writeLargeTranscript(transcriptPath, messageCount, 2_100);
    const sessionId = "sess-remap-during-rebuild";
    const db = getPlayerOneDb();
    const hasHeader = db.prepare(`SELECT 1 AS present FROM chat_history_index WHERE sessionId = ?`);
    const countOffsets = db.prepare(`SELECT COUNT(*) AS count FROM chat_history_offsets WHERE sessionId = ?`);

    let remapped = false;
    let sawMissingHeader = false;
    const remapTimer = setInterval(() => {
      if (remapped) {
        return;
      }
      // Fire strictly mid-rebuild: after buildFullAsync has flushed at least
      // one batch of offset rows while chat_history_index is still absent.
      const headerRow = hasHeader.get(sessionId);
      const offsetRow = countOffsets.get(sessionId) as { count?: number } | undefined;
      if (headerRow || !offsetRow?.count) {
        return;
      }
      sawMissingHeader = true;
      remapped = true;
      clearInterval(remapTimer);
      recordSessionTranscriptMutation({
        kind: "entry_remap",
        path: transcriptPath,
        epoch: `remap-epoch-${Date.now()}`,
        generation: 1,
        remaps: [{ oldEntryId: "m-20", newEntryId: "m-20b" }],
      });
    }, 5);

    try {
      const page = await readHistoryPageAsync(sessionId, transcriptPath, { limit: 5 });
      expect(page.totalCount).toBe(messageCount);
    } finally {
      clearInterval(remapTimer);
    }

    expect(remapped).toBe(true);
    expect(sawMissingHeader).toBe(true);
    const alias = db
      .prepare(`SELECT newEntryId FROM entry_aliases WHERE sessionId = ? AND oldEntryId = ?`)
      .get(sessionId, "m-20") as { newEntryId?: string } | undefined;
    expect(alias?.newEntryId).toBe("m-20b");
  }, 30_000);
});
