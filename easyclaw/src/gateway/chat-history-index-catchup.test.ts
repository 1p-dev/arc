import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { onSessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import {
  getSessionLocatorCatchupStats,
  prioritizeSessionLocator,
  readHistoryPage,
  resetSessionLocatorCatchupRuntimeForTests,
  runSessionLocatorBackgroundSliceForTests,
  runSessionLocatorCatchupSliceForTests,
  setSessionLocatorForegroundReadForTests,
} from "./chat-history-index.js";
import {
  COMPACTION_REPORT_CUSTOM_TYPE,
  COMPACTION_REPORT_REPAIR_CHUNK_BYTES,
  getCompactionReport,
  resetCompactionReportsStoreForTest,
} from "./compaction-reports-store.js";

let tempDir: string;
let originalStateDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "locator-catchup-"));
  originalStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = tempDir;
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
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = originalStateDir;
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

function seedLegacyLocator(params: {
  sessionId: string;
  sessionKey: string;
  count: number;
  lastTextAt: string;
}): string {
  const transcriptPath = path.join(tempDir, `${params.sessionId}.jsonl`);
  const lines = Array.from({ length: params.count }, (_, index) =>
    JSON.stringify(transcriptEntry(index + 1)),
  );
  fs.writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");

  const now = "2026-08-02T10:00:00.000Z";
  getEasyDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(params.sessionKey, params.sessionId, params.lastTextAt, now, now);
  readHistoryPage(params.sessionId, transcriptPath, {
    limit: 1,
    sessionKey: params.sessionKey,
  });
  getEasyDb()
    .prepare(`UPDATE chat_history_index SET schemaVersion = 6 WHERE sessionId = ?`)
    .run(params.sessionId);
  getEasyDb()
    .prepare(`UPDATE chat_history_offsets SET entryId = NULL, turnNo = NULL WHERE sessionId = ?`)
    .run(params.sessionId);
  getEasyDb()
    .prepare(`DELETE FROM session_locator_state WHERE sessionKey = ?`)
    .run(params.sessionKey);
  return transcriptPath;
}

function locatorState(sessionKey: string): {
  state: string;
  cursorSeq: number;
  attempts: number;
  lastError: string | null;
} {
  return getEasyDb()
    .prepare(
      `SELECT state, cursorSeq, attempts, lastError
         FROM session_locator_state WHERE sessionKey = ?`,
    )
    .get(sessionKey) as {
    state: string;
    cursorSeq: number;
    attempts: number;
    lastError: string | null;
  };
}

function reportEntry(operationId: string): Record<string, unknown> {
  return {
    type: "custom",
    id: `report-${operationId}`,
    parentId: `compaction-${operationId}`,
    timestamp: "2026-08-02T10:30:00.000Z",
    customType: COMPACTION_REPORT_CUSTOM_TYPE,
    data: {
      operationId,
      compactionEntryId: `compaction-${operationId}`,
      coveredRange: {
        firstEntryId: "entry-1",
        lastEntryId: "entry-2",
        firstTurnNo: 1,
        lastTurnNo: 1,
        fromTs: 1_000,
        toTs: 2_000,
      },
      report: "Recovered from the authoritative cold transcript.",
    },
  };
}

function seedColdReportSession(params: {
  sessionId: string;
  sessionKey: string;
  operationId: string;
  largeRow?: boolean;
}): string {
  const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const transcriptPath = path.join(sessionsDir, `${params.sessionId}.jsonl`);
  const entries: unknown[] = [
    {
      type: "session",
      version: 3,
      id: params.sessionId,
      timestamp: "2026-08-02T10:00:00.000Z",
      cwd: tempDir,
    },
    ...(params.largeRow
      ? [
          {
            type: "custom",
            id: "large-unrelated-entry",
            customType: "openclaw.unrelated",
            data: { text: "x".repeat(COMPACTION_REPORT_REPAIR_CHUNK_BYTES * 2) },
          },
        ]
      : []),
    reportEntry(params.operationId),
  ];
  fs.writeFileSync(
    transcriptPath,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    "utf8",
  );
  const now = "2026-08-02T10:00:00.000Z";
  getEasyDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?)`,
    )
    .run(params.sessionKey, params.sessionId, now, now, now);
  return transcriptPath;
}

describe("session locator background catch-up", () => {
  it("repairs a cold unopened report index in bounded slices and resumes after restart", () => {
    const sessionId = "cold-report-session";
    const sessionKey = "agent:main:cold-report-session";
    const operationId = "cold-report-operation";
    seedColdReportSession({ sessionId, sessionKey, operationId, largeRow: true });
    const emitted = vi.fn();
    const unsubscribe = onSessionTranscriptMutation(emitted);

    try {
      runSessionLocatorBackgroundSliceForTests();
      const firstState = getEasyDb()
        .prepare(
          `SELECT reportState, reportCursorBytes
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(sessionKey) as { reportState: string; reportCursorBytes: number };
      expect(firstState.reportState).toBe("indexing");
      expect(firstState.reportCursorBytes).toBeGreaterThan(0);
      expect(getSessionLocatorCatchupStats().reportBytes).toBeLessThanOrEqual(
        COMPACTION_REPORT_REPAIR_CHUNK_BYTES,
      );

      // Only durable SQLite state survives this process-local reset.
      resetCompactionReportsStoreForTest();
      resetSessionLocatorCatchupRuntimeForTests();
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const beforeBytes = getSessionLocatorCatchupStats().reportBytes;
        runSessionLocatorBackgroundSliceForTests();
        const afterBytes = getSessionLocatorCatchupStats().reportBytes;
        expect(afterBytes - beforeBytes).toBeLessThanOrEqual(COMPACTION_REPORT_REPAIR_CHUNK_BYTES);
        const state = getEasyDb()
          .prepare("SELECT reportState FROM session_locator_state WHERE sessionKey = ?")
          .get(sessionKey) as { reportState: string };
        if (state.reportState === "ready") break;
      }

      expect(
        getEasyDb()
          .prepare("SELECT reportState FROM session_locator_state WHERE sessionKey = ?")
          .get(sessionKey),
      ).toEqual({ reportState: "ready" });
      expect(getCompactionReport(sessionKey, operationId)?.reportEntryId).toBe(
        `report-${operationId}`,
      );
      expect(
        getEasyDb()
          .prepare("SELECT COUNT(*) AS count FROM chat_history_index WHERE sessionId = ?")
          .get(sessionId),
      ).toEqual({ count: 0 });
      expect(emitted).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("advances the durable fleet sweep past a missing cold transcript", () => {
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES ('agent:main:a-missing', 'missing-session', 'main', ?, ?, ?)`,
      )
      .run(now, now, now);
    const validKey = "agent:main:b-valid";
    seedColdReportSession({
      sessionId: "valid-session",
      sessionKey: validKey,
      operationId: "valid-operation",
    });

    runSessionLocatorBackgroundSliceForTests();
    expect(
      getEasyDb()
        .prepare("SELECT reportState FROM session_locator_state WHERE sessionKey = ?")
        .get("agent:main:a-missing"),
    ).toEqual({ reportState: "failed" });
    runSessionLocatorBackgroundSliceForTests();
    expect(getCompactionReport(validKey, "valid-operation")?.reportEntryId).toBe(
      "report-valid-operation",
    );
  });

  it("resumes from its durable cursor after process-local state is reset", () => {
    const sessionId = "restart-session";
    const sessionKey = "agent:main:restart-session";
    seedLegacyLocator({
      sessionId,
      sessionKey,
      count: 40,
      lastTextAt: "2026-08-02T09:00:00.000Z",
    });
    const emitted = vi.fn();
    const unsubscribe = onSessionTranscriptMutation(emitted);

    try {
      prioritizeSessionLocator(sessionKey, "watched");
      expect(runSessionLocatorCatchupSliceForTests()).toEqual({
        status: "indexing",
        sessionKey,
        cursorSeq: 16,
        rows: 16,
      });
      expect(locatorState(sessionKey)).toMatchObject({ state: "indexing", cursorSeq: 16 });

      // A resumed slice must never touch the completed prefix again.
      getEasyDb()
        .prepare(
          `UPDATE chat_history_offsets SET byteStart = -1
            WHERE sessionId = ? AND seq <= 16`,
        )
        .run(sessionId);
      resetSessionLocatorCatchupRuntimeForTests();

      expect(runSessionLocatorCatchupSliceForTests()).toEqual({
        status: "indexing",
        sessionKey,
        cursorSeq: 32,
        rows: 16,
      });
      expect(runSessionLocatorCatchupSliceForTests()).toEqual({
        status: "ready",
        sessionKey,
        cursorSeq: 40,
        rows: 8,
      });

      expect(locatorState(sessionKey)).toEqual({
        state: "ready",
        cursorSeq: 40,
        attempts: 0,
        lastError: null,
      });
      expect(
        getEasyDb()
          .prepare(`SELECT schemaVersion FROM chat_history_index WHERE sessionId = ?`)
          .get(sessionId),
      ).toEqual({ schemaVersion: 7 });
      expect(
        getEasyDb()
          .prepare(
            `SELECT entryId, turnNo FROM chat_history_offsets
              WHERE sessionId = ? AND seq = 33`,
          )
          .get(sessionId),
      ).toEqual({ entryId: "entry-33", turnNo: 17 });
      expect(getSessionLocatorCatchupStats()).toMatchObject({ slices: 2, rows: 24, ready: 1 });
      expect(emitted).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("skips a session while a foreground history read is in flight", () => {
    const sessionId = "foreground-session";
    const sessionKey = "agent:main:foreground-session";
    seedLegacyLocator({
      sessionId,
      sessionKey,
      count: 20,
      lastTextAt: "2026-08-02T09:00:00.000Z",
    });
    prioritizeSessionLocator(sessionKey, "surface");
    setSessionLocatorForegroundReadForTests(sessionId, true);

    expect(runSessionLocatorCatchupSliceForTests()).toEqual({
      status: "skipped_foreground",
      sessionKey,
    });
    expect(locatorState(sessionKey)).toMatchObject({ state: "unindexed", cursorSeq: 0 });

    setSessionLocatorForegroundReadForTests(sessionId, false);
    expect(runSessionLocatorCatchupSliceForTests()).toMatchObject({
      status: "indexing",
      sessionKey,
      cursorSeq: 16,
    });
  });

  it("processes watched sessions before a more recent cold session", () => {
    const watchedKey = "agent:main:watched-session";
    seedLegacyLocator({
      sessionId: "watched-session",
      sessionKey: watchedKey,
      count: 20,
      lastTextAt: "2026-08-01T09:00:00.000Z",
    });
    seedLegacyLocator({
      sessionId: "recent-session",
      sessionKey: "agent:main:recent-session",
      count: 20,
      lastTextAt: "2026-08-02T09:00:00.000Z",
    });

    prioritizeSessionLocator(watchedKey, "watched");
    expect(runSessionLocatorCatchupSliceForTests()).toMatchObject({
      status: "indexing",
      sessionKey: watchedKey,
    });
  });

  it("marks a changed transcript stale and lets the next foreground read rebuild it", () => {
    const sessionId = "stale-session";
    const sessionKey = "agent:main:stale-session";
    const transcriptPath = seedLegacyLocator({
      sessionId,
      sessionKey,
      count: 20,
      lastTextAt: "2026-08-02T09:00:00.000Z",
    });
    fs.appendFileSync(transcriptPath, `${JSON.stringify(transcriptEntry(21))}\n`, "utf8");

    prioritizeSessionLocator(sessionKey, "resolver");
    expect(runSessionLocatorCatchupSliceForTests()).toEqual({ status: "stale", sessionKey });
    expect(locatorState(sessionKey)).toMatchObject({ state: "stale", cursorSeq: 0 });

    const page = readHistoryPage(sessionId, transcriptPath, { limit: 1, sessionKey });
    expect(page.totalCount).toBe(21);
    expect(locatorState(sessionKey)).toMatchObject({ state: "ready", cursorSeq: 21 });
  });
});
