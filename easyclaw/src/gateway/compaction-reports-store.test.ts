import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveDefaultSessionStorePath, resolveStorePath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import {
  invalidateSessionTranscriptMutation,
  onSessionTranscriptMutation,
} from "../sessions/transcript-mutations.js";
import {
  COMPACTION_REPORT_CUSTOM_TYPE,
  COMPACTION_REPORT_DEDUPE_TAIL_BYTES,
  COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES,
  COMPACTION_REPORT_MAX_REPORT_UTF8_BYTES,
  COMPACTION_REPORT_REPAIR_CHUNK_BYTES,
  findCompactionReportInTranscriptTail,
  getCompactionReport,
  getCoveredRangeForEntry,
  listCompactionReportsPage,
  listSessionCompactionReports,
  normalizeCompactionReportData,
  prioritizeSessionCompactionReportRepair,
  repairSessionReports,
  resetCompactionReportsStoreForTest,
  runSessionCompactionReportRepairSliceForTests,
  trackSessionCompactionReportTranscript,
  upsertCompactionReport,
  type CompactionReportRecord,
} from "./compaction-reports-store.js";

const SESSION_KEY = "agent:main:report-store";

let tempDir = "";
let easyDbPath = "";
let originalStateDir: string | undefined;

function reportRecord(overrides: Partial<CompactionReportRecord> = {}): CompactionReportRecord {
  return {
    sessionKey: SESSION_KEY,
    operationId: "operation-1",
    reportEntryId: "report-entry-1",
    compactionEntryId: "compaction-entry-1",
    coveredRange: {
      firstEntryId: "first-entry-1",
      lastEntryId: "last-entry-1",
      firstTurnNo: 1,
      lastTurnNo: 4,
      fromTs: 1_000,
      toTs: 4_000,
    },
    report: "Covered turns one through four.",
    createdAt: "2026-08-02T10:00:00.000Z",
    ...overrides,
  };
}

function reportEntry(record: CompactionReportRecord): Record<string, unknown> {
  return {
    type: "custom",
    id: record.reportEntryId,
    parentId: record.compactionEntryId,
    timestamp: record.createdAt,
    customType: COMPACTION_REPORT_CUSTOM_TYPE,
    data: {
      operationId: record.operationId,
      compactionEntryId: record.compactionEntryId,
      coveredRange: record.coveredRange,
      report: record.report,
    },
  };
}

function writeTranscript(file: string, entries: unknown[]): void {
  const header = {
    type: "session",
    version: 3,
    id: "report-store-session",
    timestamp: "2026-08-02T09:00:00.000Z",
    cwd: tempDir,
  };
  fs.writeFileSync(
    file,
    `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
}

beforeEach(() => {
  clearRuntimeConfigSnapshot();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-compaction-reports-store-"));
  easyDbPath = path.join(tempDir, "easy.db");
  originalStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = tempDir;
  setSessionsDbPathForTests(path.join(tempDir, "sessions.db"));
  setEasyDbPathForTests(easyDbPath);
  getEasyDb();
  resetCompactionReportsStoreForTest();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetCompactionReportsStoreForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeEasyDb();
  setEasyDbPathForTests(null);
  if (originalStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = originalStateDir;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("compaction reports store", () => {
  it("writes, lists, paginates, and resolves exact or timestamp-backed coverage", () => {
    const first = reportRecord();
    const second = reportRecord({
      sessionKey: "agent:main:another-session",
      operationId: "operation-2",
      reportEntryId: "report-entry-2",
      compactionEntryId: "compaction-entry-2",
      createdAt: "2026-08-02T11:00:00.000Z",
    });
    const third = reportRecord({
      operationId: "operation-3",
      reportEntryId: "report-entry-3",
      compactionEntryId: "compaction-entry-3",
      coveredRange: {
        firstEntryId: "first-entry-3",
        lastEntryId: "last-entry-3",
        fromTs: 7_000,
        toTs: 8_000,
      },
      createdAt: "2026-08-02T12:00:00.000Z",
    });
    upsertCompactionReport(first);
    upsertCompactionReport(second);
    upsertCompactionReport(third);

    expect(getCompactionReport(SESSION_KEY, first.operationId)).toEqual(first);
    expect(listSessionCompactionReports(SESSION_KEY).map((item) => item.operationId)).toEqual([
      "operation-3",
      "operation-1",
    ]);

    expect(getCoveredRangeForEntry(SESSION_KEY, "first-entry-1")).toEqual({
      operationId: "operation-1",
      compactionEntryId: "compaction-entry-1",
    });
    expect(getCoveredRangeForEntry(SESSION_KEY, "interior-entry")).toBeNull();
    expect(getCoveredRangeForEntry(SESSION_KEY, "interior-entry", 2_500)).toEqual({
      operationId: "operation-1",
      compactionEntryId: "compaction-entry-1",
    });
    expect(getCoveredRangeForEntry(SESSION_KEY, "interior-entry", 9_000)).toBeNull();

    const pageOne = listCompactionReportsPage({ limit: 2 });
    expect(pageOne.reports.map((item) => item.operationId)).toEqual(["operation-3", "operation-2"]);
    expect(pageOne.nextCursor).toEqual(expect.any(String));
    const pageTwo = listCompactionReportsPage({ cursor: pageOne.nextCursor, limit: 2 });
    expect(pageTwo.reports.map((item) => item.operationId)).toEqual(["operation-1"]);
    expect(pageTwo.nextCursor).toBeUndefined();
  });

  it("rejects data whose individually valid fields exceed the serialised line budget", () => {
    const identifier = "i".repeat(COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES);
    expect(
      normalizeCompactionReportData({
        operationId: identifier,
        compactionEntryId: identifier,
        coveredRange: {
          firstEntryId: identifier,
          lastEntryId: identifier,
          fromTs: 1_000,
          toTs: 2_000,
        },
        report: "x".repeat(COMPACTION_REPORT_MAX_REPORT_UTF8_BYTES),
      }),
    ).toBeNull();
  });

  it("ignores stale-generation Trash proof and keeps catalogue-absent reports visible", () => {
    const report = reportRecord();
    const catalogueAbsent = reportRecord({
      sessionKey: "agent:main:catalogue-absent",
      operationId: "catalogue-absent-operation",
      reportEntryId: "catalogue-absent-report",
      compactionEntryId: "catalogue-absent-compaction",
    });
    const unsupportedVersion = reportRecord({
      sessionKey: "agent:main:unsupported-trash-version",
      operationId: "unsupported-version-operation",
      reportEntryId: "unsupported-version-report",
      compactionEntryId: "unsupported-version-compaction",
    });
    upsertCompactionReport(report);
    upsertCompactionReport(catalogueAbsent);
    upsertCompactionReport(unsupportedVersion);
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, 'replacement-session', 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, now, now, now);
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, 'future-session', 'main', ?, ?, ?)`,
      )
      .run(unsupportedVersion.sessionKey, now, now, now);
    const insertTrash = getEasyDb().prepare(
      `INSERT INTO trash_index
        (entityType, entityKey, parentKey, parentRelation, projectId, title,
         deletedAt, snapshotVersion, snapshotJson)
       VALUES ('chat', ?, NULL, NULL, 'default', NULL, ?, ?, ?)`,
    );
    insertTrash.run(
      SESSION_KEY,
      "2026-08-02T12:00:00.000Z",
      1,
      JSON.stringify({ currentSessionId: "old-session" }),
    );
    insertTrash.run(
      catalogueAbsent.sessionKey,
      "2026-08-02T12:01:00.000Z",
      1,
      JSON.stringify({ currentSessionId: "absent-session" }),
    );
    insertTrash.run(
      unsupportedVersion.sessionKey,
      "2026-08-02T12:02:00.000Z",
      2,
      JSON.stringify({ currentSessionId: "future-session" }),
    );

    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);
    expect(getCompactionReport(catalogueAbsent.sessionKey, catalogueAbsent.operationId)).toEqual(
      catalogueAbsent,
    );
    expect(
      getCompactionReport(unsupportedVersion.sessionKey, unsupportedVersion.operationId),
    ).toEqual(unsupportedVersion);
    runSessionCompactionReportRepairSliceForTests();
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);
    expect(getCompactionReport(catalogueAbsent.sessionKey, catalogueAbsent.operationId)).toEqual(
      catalogueAbsent,
    );
    expect(
      getCompactionReport(unsupportedVersion.sessionKey, unsupportedVersion.operationId),
    ).toEqual(unsupportedVersion);
    expect(
      getEasyDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports")
        .get(),
    ).toEqual({ count: 3 });
  });

  it("finishes a bounded prune after permanent deletion removes its proof and a restart", () => {
    const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sessionId = "trashed-session";
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, sessionId, now, now, now);
    for (let index = 0; index <= 200; index += 1) {
      upsertCompactionReport(
        reportRecord({
          operationId: `trashed-operation-${index}`,
          reportEntryId: `trashed-report-${index}`,
          compactionEntryId: `trashed-compaction-${index}`,
        }),
      );
    }
    getEasyDb()
      .prepare(
        `INSERT INTO trash_index
          (entityType, entityKey, parentKey, parentRelation, projectId, title,
           deletedAt, snapshotVersion, snapshotJson)
         VALUES ('chat', ?, NULL, NULL, 'default', NULL, ?, 1, ?)`,
      )
      .run(
        SESSION_KEY,
        "2026-08-02T12:00:00.000Z",
        JSON.stringify({ currentSessionId: "trashed-session" }),
      );

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "indexing",
      sessionKey: SESSION_KEY,
      bytesRead: 0,
    });
    expect(
      getEasyDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ count: 1 });
    getEasyDb()
      .prepare("DELETE FROM trash_index WHERE entityType = 'chat' AND entityKey = ?")
      .run(SESSION_KEY);
    getEasyDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run(SESSION_KEY);
    resetCompactionReportsStoreForTest();
    expect(getCompactionReport(SESSION_KEY, "trashed-operation-200")).toBeNull();

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      sessionKey: SESSION_KEY,
      bytesRead: 0,
    });
    expect(
      getEasyDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ count: 0 });
    expect(
      getEasyDb()
        .prepare(
          `SELECT reportState, reportCursorBytes, reportFileDev, reportFileIno,
                  reportPruneSessionId, reportPruneThroughRowId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(SESSION_KEY),
    ).toEqual({
      reportState: "unindexed",
      reportCursorBytes: 0,
      reportFileDev: null,
      reportFileIno: null,
      reportPruneSessionId: null,
      reportPruneThroughRowId: null,
    });
  });

  it("resumes an active prune after inter-batch invalidation and restart", () => {
    const transcriptPath = path.join(tempDir, "prune-invalidation.jsonl");
    writeTranscript(transcriptPath, []);
    trackSessionCompactionReportTranscript(SESSION_KEY, transcriptPath);
    const sessionId = "prune-invalidation-session";
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, sessionId, now, now, now);
    for (let index = 0; index <= 400; index += 1) {
      upsertCompactionReport(
        reportRecord({
          operationId: `prune-invalidation-operation-${index}`,
          reportEntryId: `prune-invalidation-report-${index}`,
          compactionEntryId: `prune-invalidation-compaction-${index}`,
        }),
      );
    }
    getEasyDb()
      .prepare(
        `INSERT INTO trash_index
          (entityType, entityKey, parentKey, parentRelation, projectId, title,
           deletedAt, snapshotVersion, snapshotJson)
         VALUES ('chat', ?, NULL, NULL, 'default', NULL, ?, 1, ?)`,
      )
      .run(
        SESSION_KEY,
        "2026-08-02T12:00:00.000Z",
        JSON.stringify({ currentSessionId: sessionId }),
      );

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "indexing",
      sessionKey: SESSION_KEY,
      bytesRead: 0,
    });
    expect(
      getEasyDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ count: 201 });

    invalidateSessionTranscriptMutation({ path: transcriptPath, reason: "rewrite" });
    expect(
      getEasyDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(SESSION_KEY),
    ).toEqual({
      reportState: "pruning",
      reportPruneSessionId: sessionId,
      reportPruneThroughRowId: expect.any(Number),
    });
    expect(
      getEasyDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ count: 0 });

    getEasyDb()
      .prepare("DELETE FROM trash_index WHERE entityType = 'chat' AND entityKey = ?")
      .run(SESSION_KEY);
    getEasyDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run(SESSION_KEY);
    resetCompactionReportsStoreForTest();

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      sessionKey: SESSION_KEY,
      bytesRead: 0,
    });
    expect(
      getEasyDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(SESSION_KEY),
    ).toEqual({
      reportState: "unindexed",
      reportPruneSessionId: null,
      reportPruneThroughRowId: null,
    });
  });

  it("keeps reused-key reports hidden until the replacement generation rebuild completes", async () => {
    const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const oldSessionId = "old-trashed-session";
    const currentSessionId = "replacement-live-session";
    const currentPath = path.join(sessionsDir, `${currentSessionId}.jsonl`);
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, oldSessionId, now, now, now);
    for (let index = 0; index <= 200; index += 1) {
      upsertCompactionReport(
        reportRecord({
          operationId: `old-operation-${index}`,
          reportEntryId: `old-report-${index}`,
          compactionEntryId: `old-compaction-${index}`,
        }),
      );
    }
    getEasyDb()
      .prepare(
        `INSERT INTO trash_index
          (entityType, entityKey, parentKey, parentRelation, projectId, title,
           deletedAt, snapshotVersion, snapshotJson)
         VALUES ('chat', ?, NULL, NULL, 'default', NULL, ?, 1, ?)`,
      )
      .run(
        SESSION_KEY,
        "2026-08-02T12:00:00.000Z",
        JSON.stringify({ currentSessionId: oldSessionId }),
      );
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({ status: "indexing" });

    getEasyDb()
      .prepare("DELETE FROM trash_index WHERE entityType = 'chat' AND entityKey = ?")
      .run(SESSION_KEY);
    getEasyDb()
      .prepare("UPDATE session_index SET sessionId = ?, deletedAt = NULL WHERE sessionKey = ?")
      .run(currentSessionId, SESSION_KEY);
    const replacement = reportRecord({
      operationId: "replacement-operation",
      reportEntryId: "replacement-report",
      compactionEntryId: "replacement-compaction",
    });
    writeTranscript(currentPath, [reportEntry(replacement)]);
    await SessionStore.upsert(resolveDefaultSessionStorePath("main"), SESSION_KEY, {
      sessionId: currentSessionId,
      sessionFile: currentPath,
      updatedAt: Date.now(),
    });
    expect(() => upsertCompactionReport(replacement)).toThrow(
      "compaction_report_index_deferred",
    );
    const pruneBeforeForegroundRepair = getEasyDb()
      .prepare(
        `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
           FROM session_locator_state WHERE sessionKey = ?`,
      )
      .get(SESSION_KEY);
    repairSessionReports(SESSION_KEY, currentPath);
    expect(
      getEasyDb()
        .prepare(
          "SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ? AND operationId = ?",
        )
        .get(SESSION_KEY, replacement.operationId),
    ).toEqual({ count: 0 });
    expect(
      getEasyDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ count: 1 });
    expect(
      getEasyDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(SESSION_KEY),
    ).toEqual(pruneBeforeForegroundRepair);
    resetCompactionReportsStoreForTest();

    expect(getCompactionReport(SESSION_KEY, "old-operation-200")).toBeNull();
    expect(getCompactionReport(SESSION_KEY, replacement.operationId)).toBeNull();
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "indexing",
      sessionKey: SESSION_KEY,
      bytesRead: 0,
    });
    expect(getCompactionReport(SESSION_KEY, "old-operation-200")).toBeNull();
    expect(getCompactionReport(SESSION_KEY, replacement.operationId)).toBeNull();
    expect(
      getEasyDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(SESSION_KEY),
    ).toEqual({ reportState: "unindexed", reportPruneSessionId: oldSessionId });

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      sessionKey: SESSION_KEY,
      reports: 1,
    });
    expect(getCompactionReport(SESSION_KEY, "old-operation-200")).toBeNull();
    expect(getCompactionReport(SESSION_KEY, replacement.operationId)).toEqual(replacement);
    expect(
      getEasyDb()
        .prepare("SELECT reportPruneSessionId FROM session_locator_state WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ reportPruneSessionId: null });
  });

  it("repairs from a stable fixed-chunk scan and swaps the session rows atomically", () => {
    const transcriptPath = path.join(tempDir, "repair.jsonl");
    const first = reportRecord();
    const replacement = reportRecord({
      operationId: "operation-2",
      reportEntryId: "report-entry-2",
      compactionEntryId: "compaction-entry-2",
      report: "Replacement report after a large unrelated row.",
      createdAt: "2026-08-02T11:00:00.000Z",
    });
    const stale = reportRecord({
      operationId: "stale-operation",
      reportEntryId: "stale-report-entry",
    });
    upsertCompactionReport(stale);
    writeTranscript(transcriptPath, [reportEntry(first)]);
    fs.appendFileSync(
      transcriptPath,
      `${"x".repeat(COMPACTION_REPORT_REPAIR_CHUNK_BYTES * 3)}\n${JSON.stringify(reportEntry(replacement))}\n`,
      "utf8",
    );

    let mutationCount = 0;
    const unsubscribe = onSessionTranscriptMutation(() => {
      mutationCount += 1;
    });
    try {
      repairSessionReports(SESSION_KEY, transcriptPath);
    } finally {
      unsubscribe();
    }

    expect(mutationCount).toBe(0);
    expect(listSessionCompactionReports(SESSION_KEY).map((item) => item.operationId)).toEqual([
      "operation-2",
      "operation-1",
    ]);
    expect(getCompactionReport(SESSION_KEY, "stale-operation")).toBeNull();
  });

  it("checkpoints a foreground repair at EOF so the cold worker reads zero bytes", () => {
    const sessionId = "foreground-checkpoint-session";
    const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
    const report = reportRecord({ operationId: "foreground-checkpoint-operation" });
    writeTranscript(transcriptPath, [
      {
        type: "custom",
        id: "large-foreground-row",
        customType: "openclaw.unrelated",
        data: { text: "x".repeat(COMPACTION_REPORT_REPAIR_CHUNK_BYTES * 3) },
      },
      reportEntry(report),
    ]);
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, sessionId, now, now, now);

    repairSessionReports(SESSION_KEY, transcriptPath);
    const size = fs.statSync(transcriptPath).size;
    expect(
      getEasyDb()
        .prepare(
          `SELECT reportState, reportCursorBytes, reportFileDev, reportFileIno
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(SESSION_KEY),
    ).toEqual({
      reportState: "ready",
      reportCursorBytes: size,
      reportFileDev: expect.any(String),
      reportFileIno: expect.any(String),
    });

    resetCompactionReportsStoreForTest();
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      sessionKey: SESSION_KEY,
      cursorBytes: size,
      bytesRead: 0,
      reports: 0,
    });
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);
  });

  it("clears stale operations when a cold identity reset starts after restart", () => {
    const sessionId = "cold-identity-reset-session";
    const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
    const oldReport = reportRecord({ operationId: "old-generation-operation" });
    const newReport = reportRecord({
      operationId: "new-generation-operation",
      reportEntryId: "new-generation-report",
      compactionEntryId: "new-generation-compaction",
    });
    writeTranscript(transcriptPath, [reportEntry(oldReport)]);
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, sessionId, now, now, now);
    prioritizeSessionCompactionReportRepair(SESSION_KEY, transcriptPath);
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({ status: "ready" });
    expect(getCompactionReport(SESSION_KEY, oldReport.operationId)).toEqual(oldReport);

    const replacementPath = `${transcriptPath}.replacement`;
    writeTranscript(replacementPath, [reportEntry(newReport)]);
    fs.rmSync(transcriptPath);
    fs.renameSync(replacementPath, transcriptPath);
    resetCompactionReportsStoreForTest();

    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      reports: 1,
    });
    expect(getCompactionReport(SESSION_KEY, oldReport.operationId)).toBeNull();
    expect(getCompactionReport(SESSION_KEY, newReport.operationId)).toEqual(newReport);
  });

  it("invalidates tracked derived rows and converges again on repair", () => {
    const transcriptPath = path.join(tempDir, "invalidate.jsonl");
    const report = reportRecord();
    writeTranscript(transcriptPath, [reportEntry(report)]);
    repairSessionReports(SESSION_KEY, transcriptPath);
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);

    invalidateSessionTranscriptMutation({ path: transcriptPath, reason: "rewrite" });
    expect(listSessionCompactionReports(SESSION_KEY)).toEqual([]);

    repairSessionReports(SESSION_KEY, transcriptPath);
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);
  });

  it("restarts a tracked same-inode rewrite from byte zero before repairing", () => {
    const transcriptPath = path.join(tempDir, "same-inode-rewrite.jsonl");
    const original = reportRecord();
    writeTranscript(transcriptPath, [reportEntry(original)]);
    const originalIno = fs.statSync(transcriptPath).ino;
    prioritizeSessionCompactionReportRepair(SESSION_KEY, transcriptPath);
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      reports: 1,
    });

    const replacement = reportRecord({
      operationId: "replacement-operation",
      reportEntryId: "replacement-report-entry",
      compactionEntryId: "replacement-compaction-entry",
      report: "Replacement after a same-inode rewrite with a larger transcript.",
    });
    writeTranscript(transcriptPath, [
      reportEntry(replacement),
      {
        type: "custom",
        id: "rewrite-padding",
        customType: "openclaw.unrelated",
        data: { text: "x".repeat(4_096) },
      },
    ]);
    expect(fs.statSync(transcriptPath).ino).toBe(originalIno);
    invalidateSessionTranscriptMutation({ path: transcriptPath, reason: "rewrite" });

    expect(listSessionCompactionReports(SESSION_KEY)).toEqual([]);
    expect(
      getEasyDb()
        .prepare(
          `SELECT reportState, reportCursorBytes, reportFileDev, reportFileIno, reportSkipLine
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(SESSION_KEY),
    ).toEqual({
      reportState: "unindexed",
      reportCursorBytes: 0,
      reportFileDev: null,
      reportFileIno: null,
      reportSkipLine: 0,
    });

    const emitted = vi.fn();
    const unsubscribe = onSessionTranscriptMutation(emitted);
    try {
      expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
        status: "ready",
        reports: 1,
      });
    } finally {
      unsubscribe();
    }
    expect(emitted).not.toHaveBeenCalled();
    expect(getCompactionReport(SESSION_KEY, original.operationId)).toBeNull();
    expect(getCompactionReport(SESSION_KEY, replacement.operationId)).toEqual(replacement);
  });

  it("uses the configured store directory when its catalogue has no entry", async () => {
    const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const stalePath = path.join(sessionsDir, "stale-session.jsonl");
    const currentSessionId = "current-session";
    const configuredStore = path.join(tempDir, "configured-sessions", "{agentId}", "sessions.json");
    const configuredStorePath = resolveStorePath(configuredStore, { agentId: "main" });
    const currentPath = path.join(path.dirname(configuredStorePath), `${currentSessionId}.jsonl`);
    setRuntimeConfigSnapshot({ session: { store: configuredStore } });
    const stale = reportRecord({ operationId: "stale-operation" });
    const current = reportRecord({
      operationId: "current-operation",
      reportEntryId: "current-report-entry",
      compactionEntryId: "current-compaction-entry",
      report: "The current routed transcript wins over the old file.",
    });
    writeTranscript(stalePath, [reportEntry(stale)]);
    await SessionStore.upsert(resolveDefaultSessionStorePath("main"), SESSION_KEY, {
      sessionId: "stale-session",
      sessionFile: stalePath,
      updatedAt: Date.now(),
    });
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, currentSessionId, now, now, now);
    prioritizeSessionCompactionReportRepair(SESSION_KEY, stalePath);
    resetCompactionReportsStoreForTest();

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "failed",
      reason: "report_transcript_missing",
    });
    expect(getCompactionReport(SESSION_KEY, stale.operationId)).toBeNull();

    fs.mkdirSync(path.dirname(currentPath), { recursive: true });
    writeTranscript(currentPath, [reportEntry(current)]);
    getEasyDb()
      .prepare(
        `UPDATE session_locator_state
            SET reportUpdatedAt = '2000-01-01T00:00:00.000Z'
          WHERE sessionKey = ?`,
      )
      .run(SESSION_KEY);
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      reports: 1,
    });
    expect(getCompactionReport(SESSION_KEY, stale.operationId)).toBeNull();
    expect(getCompactionReport(SESSION_KEY, current.operationId)).toEqual(current);
    expect(
      getEasyDb()
        .prepare("SELECT reportTranscriptPath FROM session_locator_state WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ reportTranscriptPath: path.resolve(currentPath) });
  });

  it("retries an incomplete EOF line from its start after the line is completed", () => {
    const sessionId = "partial-tail-session";
    const sessionsDir = path.join(tempDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
    const headerLine = `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-08-02T09:00:00.000Z",
      cwd: tempDir,
    })}\n`;
    const report = reportRecord({ operationId: "partial-tail-operation" });
    const reportLine = JSON.stringify(reportEntry(report));
    const splitAt = Math.floor(reportLine.length / 2);
    fs.writeFileSync(transcriptPath, `${headerLine}${reportLine.slice(0, splitAt)}`, "utf8");
    const now = "2026-08-02T10:00:00.000Z";
    getEasyDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, sessionId, now, now, now);
    prioritizeSessionCompactionReportRepair(SESSION_KEY, transcriptPath);

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "indexing",
      cursorBytes: Buffer.byteLength(headerLine),
      reports: 0,
    });
    expect(
      getEasyDb()
        .prepare(
          "SELECT reportState, reportCursorBytes FROM session_locator_state WHERE sessionKey = ?",
        )
        .get(SESSION_KEY),
    ).toEqual({
      reportState: "waiting_tail",
      reportCursorBytes: Buffer.byteLength(headerLine),
    });
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });

    fs.appendFileSync(transcriptPath, `${reportLine.slice(splitAt)}\n`, "utf8");
    getEasyDb()
      .prepare(
        `UPDATE session_locator_state
            SET reportUpdatedAt = '2000-01-01T00:00:00.000Z'
          WHERE sessionKey = ?`,
      )
      .run(SESSION_KEY);
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({
      status: "ready",
      reports: 1,
    });
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);
  });

  it("fails open without deleting the last good rows when a repair cannot read its transcript", () => {
    const report = reportRecord();
    upsertCompactionReport(report);
    trackSessionCompactionReportTranscript(SESSION_KEY, path.join(tempDir, "missing.jsonl"));

    expect(() =>
      repairSessionReports(SESSION_KEY, path.join(tempDir, "missing.jsonl")),
    ).not.toThrow();
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);

    closeEasyDb();
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);
  });

  it("keeps retry dedupe bounded to the configured transcript tail", () => {
    const transcriptPath = path.join(tempDir, "tail.jsonl");
    const oldReport = reportRecord();
    const recentReport = reportRecord({
      operationId: "recent-operation",
      reportEntryId: "recent-report-entry",
    });
    writeTranscript(transcriptPath, [
      reportEntry(oldReport),
      {
        type: "custom",
        id: "tail-padding",
        timestamp: "2026-08-02T10:30:00.000Z",
        customType: "openclaw.unrelated",
        data: { text: "x".repeat(COMPACTION_REPORT_DEDUPE_TAIL_BYTES + 1_024) },
      },
      reportEntry(recentReport),
    ]);

    expect(
      findCompactionReportInTranscriptTail({
        sessionKey: SESSION_KEY,
        transcriptPath,
        operationId: oldReport.operationId,
      }),
    ).toBeNull();
    expect(
      findCompactionReportInTranscriptTail({
        sessionKey: SESSION_KEY,
        transcriptPath,
        operationId: recentReport.operationId,
      }),
    ).toEqual(recentReport);
  });
});
