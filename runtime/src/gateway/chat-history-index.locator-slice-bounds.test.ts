import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetPeriodicTasksForTest, takePeriodicTasksSinceLastRead } from "../infra/periodic-tasks.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  LOCATOR_CATCHUP_SLICE_MAX_BYTES,
  prioritizeSessionLocator,
  readHistoryPage,
  resetSessionLocatorCatchupRuntimeForTests,
  runSessionLocatorCatchupSliceForTests,
  SESSION_LOCATOR_CATCHUP_TASK,
  startSessionLocatorCatchupWorker,
  stopSessionLocatorCatchupWorker,
} from "./chat-history-index.js";
import { resetCompactionReportsStoreForTest } from "./compaction-reports-store.js";

/**
 * The locator catch-up runs on its own backing-off timer chain (1 s to 60 s),
 * which the fixed-interval maintenance scheduler does not fit. Two things keep
 * it from holding the gateway's loop unnoticed: every slice runs through the
 * periodic-task seam, so the event-loop monitor names it when a slice blocks,
 * and every slice is bounded in transcript bytes as well as rows. Sixteen rows
 * bound the count; one line can hold a whole tool result or an inline image,
 * and each row is read and parsed synchronously.
 */

let tempDir: string;
let originalStateDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "locator-slice-bounds-"));
  originalStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  resetSessionLocatorCatchupRuntimeForTests();
  resetCompactionReportsStoreForTest();
  __resetPeriodicTasksForTest();
});

afterEach(() => {
  stopSessionLocatorCatchupWorker();
  vi.useRealTimers();
  resetSessionLocatorCatchupRuntimeForTests();
  resetCompactionReportsStoreForTest();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (originalStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = originalStateDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function transcriptEntry(index: number, textBytes: number): Record<string, unknown> {
  const role = index % 2 === 1 ? "user" : "assistant";
  return {
    id: `entry-${index}`,
    parentId: index === 1 ? null : `entry-${index - 1}`,
    type: "message",
    timestamp: new Date(Date.UTC(2026, 9, 18, 10, 0, index)).toISOString(),
    message: {
      role,
      content: [{ type: "text", text: `message ${index} ${"x".repeat(textBytes)}` }],
      ...(role === "user" ? { playerOneTurn: Math.ceil(index / 2) } : {}),
    },
  };
}

/** A session indexed by an older build: schema 6, no entry ids or turn numbers on its offsets. */
function seedLegacyLocator(sessionId: string, sessionKey: string, textBytes: number[]): void {
  const transcriptPath = path.join(tempDir, `${sessionId}.jsonl`);
  const lines = textBytes.map((bytes, index) => JSON.stringify(transcriptEntry(index + 1, bytes)));
  fs.writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");
  const now = "2026-10-18T10:00:00.000Z";
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, "2026-10-18T09:00:00.000Z", now, now);
  readHistoryPage(sessionId, transcriptPath, { limit: 1, sessionKey });
  getPlayerOneDb().prepare(`UPDATE chat_history_index SET schemaVersion = 6 WHERE sessionId = ?`).run(sessionId);
  getPlayerOneDb()
    .prepare(`UPDATE chat_history_offsets SET entryId = NULL, turnNo = NULL WHERE sessionId = ?`)
    .run(sessionId);
  getPlayerOneDb().prepare(`DELETE FROM session_locator_state WHERE sessionKey = ?`).run(sessionKey);
}

function offsetBytes(sessionId: string, throughSeq: number): number {
  const row = getPlayerOneDb()
    .prepare(`SELECT COALESCE(SUM(byteLen), 0) AS bytes FROM chat_history_offsets WHERE sessionId = ? AND seq <= ?`)
    .get(sessionId, throughSeq) as { bytes: number };
  return row.bytes;
}

describe("session locator catch-up slices", () => {
  it("runs each slice as a named periodic task, so a blocked loop names it", () => {
    vi.useFakeTimers();
    startSessionLocatorCatchupWorker();

    vi.advanceTimersToNextTimer();

    expect(takePeriodicTasksSinceLastRead()).toContain(SESSION_LOCATOR_CATCHUP_TASK);
  });

  it("reads no more than the byte budget in one slice, however few rows that is", () => {
    const sessionId = "large-lines";
    const sessionKey = "agent:main:large-lines";
    // Sixteen 300 KB lines: the row cap alone would read 4.8 MB in one go.
    seedLegacyLocator(
      sessionId,
      sessionKey,
      Array.from({ length: 20 }, () => 300_000),
    );
    prioritizeSessionLocator(sessionKey, "watched");

    const first = runSessionLocatorCatchupSliceForTests();

    expect(first).toMatchObject({ status: "indexing", sessionKey, rows: 3, cursorSeq: 3 });
    expect(offsetBytes(sessionId, 3)).toBeLessThanOrEqual(LOCATOR_CATCHUP_SLICE_MAX_BYTES);
    expect(offsetBytes(sessionId, 4)).toBeGreaterThan(LOCATOR_CATCHUP_SLICE_MAX_BYTES);
    // The walk resumes where the budget stopped it and still finishes.
    let last = first;
    for (let slice = 0; slice < 10 && last.status === "indexing"; slice += 1) {
      last = runSessionLocatorCatchupSliceForTests();
    }
    expect(last).toMatchObject({ status: "ready", sessionKey, cursorSeq: 20 });
  });

  it("still reads a single line larger than the budget, alone, so the walk always moves", () => {
    const sessionId = "huge-line";
    const sessionKey = "agent:main:huge-line";
    seedLegacyLocator(sessionId, sessionKey, [LOCATOR_CATCHUP_SLICE_MAX_BYTES * 2, 10, 10]);
    prioritizeSessionLocator(sessionKey, "watched");

    expect(runSessionLocatorCatchupSliceForTests()).toMatchObject({ status: "indexing", rows: 1, cursorSeq: 1 });
    expect(runSessionLocatorCatchupSliceForTests()).toMatchObject({ status: "ready", rows: 2, cursorSeq: 3 });
  });
});
