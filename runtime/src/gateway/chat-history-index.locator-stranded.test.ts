import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import {
  readHistoryPage,
  resetSessionLocatorCatchupRuntimeForTests,
  runSessionLocatorCatchupSliceForTests,
} from "./chat-history-index.js";
import { resetCompactionReportsStoreForTest } from "./compaction-reports-store.js";

/**
 * #684. Both locator pickers filtered on `hi.schemaVersion = SCHEMA_VERSION - 1`,
 * the one-time v6 -> v7 promotion. A read-only census of easy.db on mai and on
 * tenant 1a2b3c4e (2026-09-04) found every `chat_history_index` row already at
 * v7 on both, so the predicate selects nothing and never will again.
 *
 * Widening the predicate is not on its own the fix for the issue's count: the
 * same census showed 1046 of mai's 1050 stuck rows name a session that has no
 * `session_index` row, so no version predicate can select them. That half is
 * pinned next door. What this file pins is that a picker never strands a row
 * the worker could have terminated, whatever version it meets.
 */

let tempDir: string;
let originalStateDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "locator-stranded-"));
  originalStateDir = process.env.EASY_STATE_DIR;
  process.env.EASY_STATE_DIR = tempDir;
  setEasyDbPathForTests(path.join(tempDir, "easy.db"));
  resetSessionLocatorCatchupRuntimeForTests();
  resetCompactionReportsStoreForTest();
});

afterEach(() => {
  resetSessionLocatorCatchupRuntimeForTests();
  resetCompactionReportsStoreForTest();
  closeEasyDb();
  setEasyDbPathForTests(null);
  if (originalStateDir === undefined) {
    delete process.env.EASY_STATE_DIR;
  } else {
    process.env.EASY_STATE_DIR = originalStateDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function transcriptEntry(index: number): Record<string, unknown> {
  const role = index % 2 === 1 ? "user" : "assistant";
  return {
    id: `entry-${index}`,
    parentId: index === 1 ? null : `entry-${index - 1}`,
    type: "message",
    timestamp: new Date(Date.UTC(2026, 7, 2, 10, 0, index)).toISOString(),
    message: {
      role,
      content: [{ type: "text", text: `message ${index}` }],
      ...(role === "user" ? { openclawTurn: Math.ceil(index / 2) } : {}),
    },
  };
}

/**
 * Seed one indexed session and leave its history index at `schemaVersion`, with
 * its locator row at `state`. The index is always BUILT at the current schema,
 * then demoted, so the offsets match what a real install of that vintage holds:
 * a v7 build carries entryId/turnNo, an older one does not.
 */
function seedSessionAtSchema(params: {
  sessionId: string;
  sessionKey: string;
  count: number;
  schemaVersion: number;
  state: string;
}): void {
  const transcriptPath = path.join(tempDir, `${params.sessionId}.jsonl`);
  const lines = Array.from({ length: params.count }, (_, index) => JSON.stringify(transcriptEntry(index + 1)));
  fs.writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");

  const now = "2026-08-02T10:00:00.000Z";
  getEasyDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(params.sessionKey, params.sessionId, "2026-08-02T09:00:00.000Z", now, now);
  readHistoryPage(params.sessionId, transcriptPath, { limit: 1, sessionKey: params.sessionKey });

  if (params.schemaVersion !== 7) {
    getEasyDb()
      .prepare(`UPDATE chat_history_index SET schemaVersion = ? WHERE sessionId = ?`)
      .run(params.schemaVersion, params.sessionId);
    getEasyDb()
      .prepare(`UPDATE chat_history_offsets SET entryId = NULL, turnNo = NULL WHERE sessionId = ?`)
      .run(params.sessionId);
  }

  getEasyDb().prepare(`DELETE FROM session_locator_state WHERE sessionKey = ?`).run(params.sessionKey);
  getEasyDb()
    .prepare(
      `INSERT INTO session_locator_state (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
       VALUES (?, ?, 0, ?, 0, NULL)`,
    )
    .run(params.sessionKey, params.state, now);
  // The in-process hint queues bypass the pickers entirely, and seeding runs a
  // foreground read. Clearing them is what keeps these cases about the pickers.
  resetSessionLocatorCatchupRuntimeForTests();
}

function locatorRow(sessionKey: string): { state: string | null; cursorSeq: number } | undefined {
  return getEasyDb()
    .prepare(`SELECT state, cursorSeq FROM session_locator_state WHERE sessionKey = ?`)
    .get(sessionKey) as { state: string | null; cursorSeq: number } | undefined;
}

describe("locator pickers reach every schema version the worker can terminate", () => {
  it("picks a v7 session whose locator row is stuck unindexed, once", () => {
    // The census shape: a current index, a row the resolver or a watch left at
    // 'unindexed', and no foreground read since. At the parent commit both
    // pickers filter on v6, so this session is unreachable for ever.
    seedSessionAtSchema({
      sessionId: "v7-session",
      sessionKey: "agent:main:aa:v7-session",
      count: 12,
      schemaVersion: 7,
      state: "unindexed",
    });

    expect(runSessionLocatorCatchupSliceForTests()).toEqual({
      status: "ready",
      sessionKey: "agent:main:aa:v7-session",
      cursorSeq: 12,
      rows: 0,
    });
    expect(locatorRow("agent:main:aa:v7-session")).toEqual({ state: "ready", cursorSeq: 12 });

    // ...and never again. A picker that kept returning it would hold the worker
    // at the base cadence for ever, which is what #679 removed.
    expect(runSessionLocatorCatchupSliceForTests()).toEqual({ status: "idle" });
  });

  it("still promotes a v6 session, offsets and header together", () => {
    // The control: widening the predicate must not cost the promotion it was
    // written for. This case passes at the parent commit too.
    seedSessionAtSchema({
      sessionId: "v6-session",
      sessionKey: "agent:main:aa:v6-session",
      count: 12,
      schemaVersion: 6,
      state: "unindexed",
    });

    expect(runSessionLocatorCatchupSliceForTests()).toEqual({
      status: "ready",
      sessionKey: "agent:main:aa:v6-session",
      cursorSeq: 12,
      rows: 12,
    });
    expect(
      getEasyDb().prepare(`SELECT schemaVersion FROM chat_history_index WHERE sessionId = ?`).get("v6-session"),
    ).toEqual({ schemaVersion: 7 });
    expect(
      getEasyDb()
        .prepare(`SELECT entryId, turnNo FROM chat_history_offsets WHERE sessionId = ? AND seq = 11`)
        .get("v6-session"),
    ).toEqual({ entryId: "entry-11", turnNo: 6 });
    expect(runSessionLocatorCatchupSliceForTests()).toEqual({ status: "idle" });
  });

  it("terminates a session older than the promotion window as stale", () => {
    // Below SCHEMA_VERSION - 1 the worker cannot walk the offsets, so it hands
    // the session to the foreground rebuild. Stranding it, which is what the
    // parent predicate does, leaves it unreachable by every lane instead.
    seedSessionAtSchema({
      sessionId: "v5-session",
      sessionKey: "agent:main:aa:v5-session",
      count: 12,
      schemaVersion: 5,
      state: "unindexed",
    });

    expect(runSessionLocatorCatchupSliceForTests()).toEqual({
      status: "stale",
      sessionKey: "agent:main:aa:v5-session",
    });
    expect(locatorRow("agent:main:aa:v5-session")).toEqual({ state: "stale", cursorSeq: 0 });
    expect(runSessionLocatorCatchupSliceForTests()).toEqual({ status: "idle" });
  });

  it("leaves a cold v7 session alone", () => {
    // The cold picker is deliberately NOT widened to the current version. It
    // selects sessions with no locator row at all, and on every install that is
    // nearly the whole catalogue: enqueuing them would start a sweep on every
    // tenant to write rows that say nothing.
    seedSessionAtSchema({
      sessionId: "cold-session",
      sessionKey: "agent:main:aa:cold-session",
      count: 12,
      schemaVersion: 7,
      state: "unindexed",
    });
    getEasyDb().prepare(`DELETE FROM session_locator_state WHERE sessionKey = ?`).run("agent:main:aa:cold-session");

    expect(runSessionLocatorCatchupSliceForTests()).toEqual({ status: "idle" });
    expect(locatorRow("agent:main:aa:cold-session")).toBeUndefined();
  });
});
