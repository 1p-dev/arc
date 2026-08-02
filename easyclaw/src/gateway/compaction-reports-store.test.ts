import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import {
  invalidateSessionTranscriptMutation,
  onSessionTranscriptMutation,
} from "../sessions/transcript-mutations.js";
import {
  COMPACTION_REPORT_CUSTOM_TYPE,
  COMPACTION_REPORT_DEDUPE_TAIL_BYTES,
  COMPACTION_REPORT_REPAIR_CHUNK_BYTES,
  findCompactionReportInTranscriptTail,
  getCompactionReport,
  getCoveredRangeForEntry,
  listCompactionReportsPage,
  listSessionCompactionReports,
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
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-compaction-reports-store-"));
  easyDbPath = path.join(tempDir, "easy.db");
  setEasyDbPathForTests(easyDbPath);
  getEasyDb();
  resetCompactionReportsStoreForTest();
});

afterEach(() => {
  resetCompactionReportsStoreForTest();
  closeEasyDb();
  setEasyDbPathForTests(null);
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
    writeTranscript(transcriptPath, [
      reportEntry(first),
      {
        type: "custom",
        id: "large-unrelated-entry",
        timestamp: "2026-08-02T10:30:00.000Z",
        customType: "openclaw.unrelated",
        data: { text: "x".repeat(COMPACTION_REPORT_REPAIR_CHUNK_BYTES * 3) },
      },
      reportEntry(replacement),
    ]);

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
