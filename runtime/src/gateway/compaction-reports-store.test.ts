import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  getCompactionReport,
  getCoveredRangeForEntry,
  getReportRevsBySessionKeys,
  listCompactionReportsPage,
  listSessionCompactionReports,
  parseCompactionReportEntry,
  repairSessionReports,
  resetCompactionReportsStoreForTest,
  REPORT_SWEEP_LAP_REST_MS_FOR_TESTS,
  REPORT_SWEEP_PAGE_ROWS_FOR_TESTS,
  runSessionCompactionReportPruneSliceForTests,
  runSessionCompactionReportRepairSliceForTests,
  upsertCompactionReport,
  upsertCompactionReportFromEntry,
  type CompactionReportRecord,
} from "./compaction-reports-store.js";

const SESSION_KEY = "agent:main:report-store";

let tempDir = "";

function reportRecord(overrides: Partial<CompactionReportRecord> = {}): CompactionReportRecord {
  return {
    sessionKey: SESSION_KEY,
    operationId: "operation-1",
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

/** A native Pi `type:"compaction"` transcript entry, current-generation shape
 *  (details.operationId + details.coveredRange stamped by the compactor). */
function nativeCompactionEntry(params: {
  id: string;
  operationId: string;
  timestamp?: string;
  summary?: string;
  coveredRange?: {
    firstEntryId: string;
    lastEntryId: string;
    firstTurnNo?: number;
    lastTurnNo?: number;
    fromTs: number;
    toTs: number;
  };
}): Record<string, unknown> {
  return {
    type: "compaction",
    id: params.id,
    parentId: "prior-entry",
    timestamp: params.timestamp ?? "2026-08-02T10:30:00.000Z",
    summary: params.summary ?? "Recovered from the native compaction entry.",
    firstKeptEntryId: "kept-entry",
    tokensBefore: 12_345,
    ...(params.coveredRange ? { details: { operationId: params.operationId, coveredRange: params.coveredRange } } : {}),
  };
}

/** Write a JSONL transcript and return the byte range of each line, so a
 *  test can seed chat_history_offsets with exact byteStart/byteLen values
 *  the way chat-history-index.ts's real indexer would. */
function buildTranscriptFixture(entries: unknown[]): {
  transcriptPath: string;
  ranges: Array<{ byteStart: number; byteLen: number; kind: "message" | "compaction" }>;
} {
  const lines = entries.map((entry) => JSON.stringify(entry));
  let offset = 0;
  const ranges = lines.map((line, index) => {
    const byteStart = offset;
    const byteLen = Buffer.byteLength(line, "utf8");
    offset += byteLen + 1; // + trailing newline
    const kind: "message" | "compaction" =
      (entries[index] as { type?: string }).type === "compaction" ? "compaction" : "message";
    return { byteStart, byteLen, kind };
  });
  const transcriptPath = path.join(tempDir, `offsets-fixture-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");
  return { transcriptPath, ranges };
}

/** Seed chat_history_index/chat_history_offsets/session_index directly,
 *  bypassing chat-history-index.ts entirely, so these tests stay a narrow
 *  unit test of the offsets-index-only read path in repairSessionReports. */
function seedOffsetsIndex(params: {
  sessionKey: string;
  sessionId: string;
  transcriptPath: string;
  ranges: Array<{ byteStart: number; byteLen: number; kind: string }>;
}): void {
  const now = "2026-08-02T10:00:00.000Z";
  const fileSize = fs.statSync(params.transcriptPath).size;
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?)`,
    )
    .run(params.sessionKey, params.sessionId, now, now, now);
  getPlayerOneDb()
    .prepare(
      `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
       VALUES (?, ?, 7, ?, 0, ?)`,
    )
    .run(params.sessionId, params.transcriptPath, fileSize, now);
  const insert = getPlayerOneDb().prepare(
    `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind)
     VALUES (?, ?, ?, ?, ?)`,
  );
  params.ranges.forEach((range, index) => {
    insert.run(params.sessionId, index + 1, range.byteStart, range.byteLen, range.kind);
  });
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-compaction-reports-store-"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  getPlayerOneDb();
  resetCompactionReportsStoreForTest();
});

afterEach(() => {
  vi.useRealTimers();
  resetCompactionReportsStoreForTest();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("report revisions for the session catalog", () => {
  // #518: without a revision the search indexer had to GET
  // /sessions/<key>/reports for every session on every hourly pass -- O(corpus)
  // synchronous runtime work per hour regardless of what changed.
  it("moves the revision when the visible report set changes, and holds it steady when it does not", () => {
    const before = getReportRevsBySessionKeys([SESSION_KEY]).get(SESSION_KEY);
    expect(before).toBeUndefined();

    upsertCompactionReport(reportRecord());
    const one = getReportRevsBySessionKeys([SESSION_KEY]).get(SESSION_KEY);
    expect(one).toBeTruthy();

    // Reading it again with nothing changed is the case that matters: an unstable
    // revision would make every consumer refetch, which is the bug.
    expect(getReportRevsBySessionKeys([SESSION_KEY]).get(SESSION_KEY)).toBe(one);

    upsertCompactionReport(
      reportRecord({
        operationId: "operation-2",
        compactionEntryId: "compaction-entry-2",
        createdAt: "2026-08-02T13:00:00.000Z",
      }),
    );
    const two = getReportRevsBySessionKeys([SESSION_KEY]).get(SESSION_KEY);
    expect(two).not.toBe(one);

    // A rewrite in place, which the upsert stamps with a new createdAt.
    upsertCompactionReport(
      reportRecord({
        operationId: "operation-2",
        compactionEntryId: "compaction-entry-2",
        report: "Rewritten.",
        createdAt: "2026-08-02T14:00:00.000Z",
      }),
    );
    expect(getReportRevsBySessionKeys([SESSION_KEY]).get(SESSION_KEY)).not.toBe(two);
  });

  it("answers for many sessions in one call and omits sessions with no reports", () => {
    const other = "agent:main:other-session";
    upsertCompactionReport(reportRecord());
    upsertCompactionReport(reportRecord({ sessionKey: other, operationId: "operation-9" }));

    const revs = getReportRevsBySessionKeys([SESSION_KEY, other, "agent:main:never-compacted"]);

    expect(revs.get(SESSION_KEY)).toBeTruthy();
    expect(revs.get(other)).toBeTruthy();
    expect(revs.get(SESSION_KEY)).not.toBe(revs.get(other));
    // A session with no reports is absent, and the catalog maps that to
    // EMPTY_REPORT_REV rather than inventing a per-session query.
    expect(revs.has("agent:main:never-compacted")).toBe(false);
  });

  it("returns nothing rather than throwing when the store cannot be read", () => {
    // The catalog is the entry point for the whole sweep; a revision lookup must
    // never be what takes it down. Degrading to "no revisions" costs the skip and
    // nothing else.
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(tempDir, "does", "not", "exist", "1p.db"));

    expect(() => getReportRevsBySessionKeys([SESSION_KEY])).not.toThrow();
    expect(getReportRevsBySessionKeys([SESSION_KEY]).size).toBe(0);
  });

  it("does not query at all for an empty request", () => {
    expect(getReportRevsBySessionKeys([]).size).toBe(0);
    expect(getReportRevsBySessionKeys(["   "]).size).toBe(0);
  });
});

describe("compaction reports store", () => {
  it("writes, lists, paginates, and resolves exact or timestamp-backed coverage", () => {
    const first = reportRecord();
    const second = reportRecord({
      sessionKey: "agent:main:another-session",
      operationId: "operation-2",
      compactionEntryId: "compaction-entry-2",
      createdAt: "2026-08-02T11:00:00.000Z",
    });
    const third = reportRecord({
      operationId: "operation-3",
      compactionEntryId: "compaction-entry-3",
      coveredRange: {
        firstEntryId: "first-entry-3",
        lastEntryId: "last-entry-3",
        firstTurnNo: null,
        lastTurnNo: null,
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

  it("serialises the exact wire shape the search-indexer parses", () => {
    // GET /sessions/:key/reports (sessions-history-http.ts) returns these
    // records verbatim, and the search-indexer mirrors this shape in
    // parseReportRow (services/search-indexer/src/gateway-client.ts). This is the
    // cross-package contract: when the record lost reportEntryId on
    // 2026-08-04 without the indexer following, every full reindex failed
    // with report_entry_id_invalid until 2026-08-16. If this test breaks,
    // update the indexer's parse and its fixtures in the same change.
    upsertCompactionReport(reportRecord());
    upsertCompactionReport(
      reportRecord({
        operationId: "operation-null-range",
        compactionEntryId: "compaction-entry-null",
        coveredRange: {
          firstEntryId: null,
          lastEntryId: null,
          firstTurnNo: null,
          lastTurnNo: null,
          fromTs: null,
          toTs: null,
        },
        createdAt: "2026-08-02T11:00:00.000Z",
      }),
    );

    const wire = JSON.parse(JSON.stringify(listSessionCompactionReports(SESSION_KEY)));

    // toEqual on plain literals pins the key set exactly: an added, renamed
    // or dropped field fails here, in the package that changed the shape.
    expect(wire).toEqual([
      {
        sessionKey: SESSION_KEY,
        operationId: "operation-null-range",
        compactionEntryId: "compaction-entry-null",
        coveredRange: {
          firstEntryId: null,
          lastEntryId: null,
          firstTurnNo: null,
          lastTurnNo: null,
          fromTs: null,
          toTs: null,
        },
        report: "Covered turns one through four.",
        createdAt: "2026-08-02T11:00:00.000Z",
      },
      {
        sessionKey: SESSION_KEY,
        operationId: "operation-1",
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
      },
    ]);
  });

  it("ignores stale-generation Trash proof and keeps catalogue-absent reports visible", () => {
    const report = reportRecord();
    const catalogueAbsent = reportRecord({
      sessionKey: "agent:main:catalogue-absent",
      operationId: "catalogue-absent-operation",
      compactionEntryId: "catalogue-absent-compaction",
    });
    upsertCompactionReport(report);
    upsertCompactionReport(catalogueAbsent);
    const now = "2026-08-02T10:00:00.000Z";
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, 'replacement-session', 'main', ?, ?, ?)`,
      )
      .run(SESSION_KEY, now, now, now);
    getPlayerOneDb()
      .prepare(
        `INSERT INTO trash_index
          (entityType, entityKey, parentKey, parentRelation, projectId, title,
           deletedAt, snapshotVersion, snapshotJson)
         VALUES ('chat', ?, NULL, NULL, 'default', NULL, ?, 1, ?)`,
      )
      .run(SESSION_KEY, "2026-08-02T12:00:00.000Z", JSON.stringify({ currentSessionId: "old-session" }));

    // The trash proof names a superseded generation ("old-session"), not the
    // session_index's current sessionId ("replacement-session"), so it does
    // not apply to the live key and the report stays visible.
    expect(getCompactionReport(SESSION_KEY, report.operationId)).toEqual(report);
    expect(listSessionCompactionReports(SESSION_KEY).map((item) => item.operationId)).toEqual([report.operationId]);
    expect(getCompactionReport(catalogueAbsent.sessionKey, catalogueAbsent.operationId)).toEqual(catalogueAbsent);
  });

  it("parses a native compaction entry with details into a full-range row, idempotently", () => {
    const entry = nativeCompactionEntry({
      id: "compaction-op-a",
      operationId: "op-a",
      coveredRange: {
        firstEntryId: "e1",
        lastEntryId: "e2",
        firstTurnNo: 1,
        lastTurnNo: 1,
        fromTs: 1_000,
        toTs: 2_000,
      },
    });

    expect(upsertCompactionReportFromEntry(SESSION_KEY, entry)).toBe(true);
    expect(upsertCompactionReportFromEntry(SESSION_KEY, entry)).toBe(true);

    expect(
      getPlayerOneDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ count: 1 });
    expect(getCompactionReport(SESSION_KEY, "op-a")).toEqual({
      sessionKey: SESSION_KEY,
      operationId: "op-a",
      compactionEntryId: "compaction-op-a",
      coveredRange: {
        firstEntryId: "e1",
        lastEntryId: "e2",
        firstTurnNo: 1,
        lastTurnNo: 1,
        fromTs: 1_000,
        toTs: 2_000,
      },
      report: "Recovered from the native compaction entry.",
      createdAt: "2026-08-02T10:30:00.000Z",
    });
  });

  it("produces a listable row with a null covered range for a detail-less compaction entry", () => {
    // Future-generation compaction: no `details` at all -- operationId falls
    // back to the compaction entry's own id.
    const entry = nativeCompactionEntry({ id: "compaction-op-b", operationId: "op-b" });

    expect(upsertCompactionReportFromEntry(SESSION_KEY, entry)).toBe(true);

    const stored = getCompactionReport(SESSION_KEY, "compaction-op-b");
    expect(stored).toEqual({
      sessionKey: SESSION_KEY,
      operationId: "compaction-op-b",
      compactionEntryId: "compaction-op-b",
      coveredRange: {
        firstEntryId: null,
        lastEntryId: null,
        firstTurnNo: null,
        lastTurnNo: null,
        fromTs: null,
        toTs: null,
      },
      report: "Recovered from the native compaction entry.",
      createdAt: "2026-08-02T10:30:00.000Z",
    });
    expect(listSessionCompactionReports(SESSION_KEY).map((item) => item.operationId)).toEqual(["compaction-op-b"]);
    expect(getCoveredRangeForEntry(SESSION_KEY, "compaction-op-b")).toBeNull();
  });

  it("persists startedBy on write-through and preserves it across later index upserts and repair", () => {
    const entry = nativeCompactionEntry({
      id: "entry-idle-1",
      operationId: "cmp-idle-1",
      timestamp: "2026-12-02T00:18:52.000Z",
      summary: "Idle compaction summary.",
      coveredRange: {
        firstEntryId: "e-1",
        lastEntryId: "e-2",
        firstTurnNo: 1,
        lastTurnNo: 2,
        fromTs: 1_000,
        toTs: 2_000,
      },
    });

    expect(upsertCompactionReportFromEntry(SESSION_KEY, entry, { startedBy: "idle" })).toBe(true);
    expect(getCompactionReport(SESSION_KEY, "cmp-idle-1")?.startedBy).toBe("idle");
    expect(listSessionCompactionReports(SESSION_KEY)[0]?.startedBy).toBe("idle");
    expect(listCompactionReportsPage({ limit: 5 }).reports[0]?.startedBy).toBe("idle");

    // A later chat-history-index parse without startedBy must not clear the stored startedBy.
    expect(upsertCompactionReportFromEntry(SESSION_KEY, entry)).toBe(true);
    expect(getCompactionReport(SESSION_KEY, "cmp-idle-1")?.startedBy).toBe("idle");

    // repairSessionReports rebuilds from the offsets index and preserves stored startedBy.
    const { transcriptPath, ranges } = buildTranscriptFixture([entry]);
    seedOffsetsIndex({
      sessionKey: SESSION_KEY,
      sessionId: "session-idle-repair",
      transcriptPath,
      ranges,
    });
    repairSessionReports(SESSION_KEY, transcriptPath);
    expect(getCompactionReport(SESSION_KEY, "cmp-idle-1")?.startedBy).toBe("idle");
  });

  it("ignores non-compaction and malformed entries", () => {
    expect(parseCompactionReportEntry(SESSION_KEY, { type: "message" })).toBeNull();
    expect(parseCompactionReportEntry(SESSION_KEY, { type: "compaction" })).toBeNull();
    expect(
      parseCompactionReportEntry(SESSION_KEY, {
        type: "compaction",
        id: "c1",
        timestamp: "2026-08-02T10:00:00.000Z",
      }),
    ).toBeNull();
    expect(upsertCompactionReportFromEntry(SESSION_KEY, null)).toBe(false);
    expect(upsertCompactionReportFromEntry(SESSION_KEY, "not-an-object")).toBe(false);
  });

  it("repairs a session's reports from the offsets index, reading only the compaction lines", () => {
    const sessionId = "offsets-session";
    const stale = reportRecord({ sessionKey: SESSION_KEY, operationId: "op-stale" });
    upsertCompactionReport(stale);

    const largePadding = {
      type: "message",
      id: "large-1",
      message: { role: "user", content: [{ type: "text", text: "x".repeat(64 * 1024) }] },
    };
    const compactionEntry = nativeCompactionEntry({
      id: "compaction-op-a",
      operationId: "op-a",
      coveredRange: {
        firstEntryId: "e1",
        lastEntryId: "e2",
        firstTurnNo: 1,
        lastTurnNo: 1,
        fromTs: 1_000,
        toTs: 2_000,
      },
    });
    const { transcriptPath, ranges } = buildTranscriptFixture([largePadding, compactionEntry]);
    seedOffsetsIndex({ sessionKey: SESSION_KEY, sessionId, transcriptPath, ranges });

    repairSessionReports(SESSION_KEY, transcriptPath);

    expect(getCompactionReport(SESSION_KEY, "op-stale")).toBeNull();
    expect(getCompactionReport(SESSION_KEY, "op-a")).toMatchObject({
      operationId: "op-a",
      compactionEntryId: "compaction-op-a",
    });
    expect(
      getPlayerOneDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(SESSION_KEY),
    ).toEqual({ count: 1 });
  });

  it("is a no-op when the transcript path does not match the currently indexed lineage", () => {
    const sessionId = "mismatched-session";
    const kept = reportRecord({ sessionKey: SESSION_KEY, operationId: "op-kept" });
    upsertCompactionReport(kept);

    const { ranges } = buildTranscriptFixture([nativeCompactionEntry({ id: "compaction-op-x", operationId: "op-x" })]);
    const indexedPath = path.join(tempDir, "indexed.jsonl");
    fs.writeFileSync(indexedPath, "");
    seedOffsetsIndex({
      sessionKey: SESSION_KEY,
      sessionId,
      transcriptPath: indexedPath,
      ranges,
    });

    // Called with a different path than the one the offsets index believes is current.
    repairSessionReports(SESSION_KEY, path.join(tempDir, "not-the-indexed-path.jsonl"));

    expect(getCompactionReport(SESSION_KEY, "op-kept")).toEqual(kept);
  });

  it("sweeps a previously-indexed session lazily via the background slice, then goes idle", () => {
    const sessionId = "sweep-session";
    const largePadding = {
      type: "message",
      id: "large-1",
      message: { role: "user", content: [{ type: "text", text: "x".repeat(64 * 1024) }] },
    };
    const compactionEntry = nativeCompactionEntry({
      id: "compaction-op-sweep",
      operationId: "op-sweep",
      coveredRange: { firstEntryId: "e1", lastEntryId: "e2", fromTs: 1_000, toTs: 2_000 },
    });
    const { transcriptPath, ranges } = buildTranscriptFixture([largePadding, compactionEntry]);
    seedOffsetsIndex({ sessionKey: SESSION_KEY, sessionId, transcriptPath, ranges });

    const result = runSessionCompactionReportRepairSliceForTests();
    expect(result).toMatchObject({ status: "ready", sessionKey: SESSION_KEY, reports: 1 });
    if (result.status === "ready") {
      // Bounded to the compaction line only -- far less than the ~64 KiB padding message.
      expect(result.bytesRead).toBeLessThan(1_000);
    }
    expect(getCompactionReport(SESSION_KEY, "op-sweep")).toMatchObject({ operationId: "op-sweep" });

    // A session that has converged is never revisited by the sweep.
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
  });

  it("returns idle immediately when no session needs a sweep", () => {
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
  });

  it("reads one bounded page of converged sessions per slice, then resets the cursor at the end of the lap", () => {
    // A converged install used to cost every idle slice a walk of EVERY live
    // session (2.4 s cold on a 6,900 session tenant, at every boot). Seed one
    // page plus one of converged sessions: the first slice must scan exactly
    // one page and move the cursor past it, the second must find the short
    // last page, reset the cursor and go idle.
    const db = getPlayerOneDb();
    const now = "2026-08-02T10:00:00.000Z";
    const insertSession = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?)`,
    );
    const insertHeader = db.prepare(
      `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
       VALUES (?, ?, 7, 0, 0, ?)`,
    );
    const insertConverged = db.prepare(
      `INSERT INTO session_locator_state (sessionKey, reportState, reportUpdatedAt) VALUES (?, 'ready', ?)`,
    );
    const total = REPORT_SWEEP_PAGE_ROWS_FOR_TESTS + 1;
    const keys: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const key = `agent:main:page-${String(i).padStart(4, "0")}`;
      keys.push(key);
      insertSession.run(key, `page-session-${i}`, now, now, now);
      insertHeader.run(`page-session-${i}`, path.join(tempDir, `page-${i}.jsonl`), now);
      insertConverged.run(key, now);
    }
    const readCursor = () =>
      (
        db.prepare("SELECT value FROM player_one_meta WHERE key = 'compaction_report_repair_sweep_cursor'").get() as
          | { value?: unknown }
          | undefined
      )?.value ?? "";

    const lastOfPage = keys[REPORT_SWEEP_PAGE_ROWS_FOR_TESTS - 1];
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "scanned", through: lastOfPage });
    expect(readCursor()).toBe(lastOfPage);
    // The last page is one row: short, nothing to repair, the lap is over.
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
    expect(readCursor()).toBe("");

    // A session that still needs repair inside a page is found before the page
    // is skipped, so paging never hides work: the next lap finds it.
    db.prepare("UPDATE session_locator_state SET reportState = 'unindexed' WHERE sessionKey = ?").run(keys[10]);
    fs.writeFileSync(path.join(tempDir, "page-10.jsonl"), "");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + REPORT_SWEEP_LAP_REST_MS_FOR_TESTS + 1);
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({ status: "ready", sessionKey: keys[10] });
  });

  it("rests after a finished lap instead of starting the next one at once", () => {
    // Before this, the pick after a lap ended started a new lap from the first
    // page, and every page counted as work for the background loop, so on a
    // converged install it never left its 1 s cadence (mai: 10k sessions, a
    // page read every second for ever).
    const db = getPlayerOneDb();
    const now = "2026-08-02T10:00:00.000Z";
    const total = REPORT_SWEEP_PAGE_ROWS_FOR_TESTS + 1;
    for (let i = 0; i < total; i += 1) {
      const key = `agent:main:rest-${String(i).padStart(4, "0")}`;
      db.prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
         VALUES (?, ?, 'main', ?, ?, ?)`,
      ).run(key, `rest-session-${i}`, now, now, now);
      db.prepare(
        `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
         VALUES (?, ?, 7, 0, 0, ?)`,
      ).run(`rest-session-${i}`, path.join(tempDir, `rest-${i}.jsonl`), now);
      db.prepare(
        `INSERT INTO session_locator_state (sessionKey, reportState, reportUpdatedAt) VALUES (?, 'ready', ?)`,
      ).run(key, now);
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T08:00:00.000Z"));

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({ status: "scanned" });
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
    // Resting: the next picks read no page, so the lap does not restart.
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
    vi.setSystemTime(Date.now() + REPORT_SWEEP_LAP_REST_MS_FOR_TESTS - 1_000);
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
    // The rest over, the next lap starts from the first page.
    vi.setSystemTime(Date.now() + 2_000);
    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({ status: "scanned" });
  });

  it("ends the rest early when a prune hands a surviving chat back to the sweep", () => {
    const db = getPlayerOneDb();
    const now = "2026-08-02T10:00:00.000Z";
    const key = "agent:main:returned";
    db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
       VALUES (?, 'returned-session', 'main', ?, ?, ?)`,
    ).run(key, now, now, now);
    const transcriptPath = path.join(tempDir, "returned.jsonl");
    fs.writeFileSync(transcriptPath, "");
    db.prepare(
      `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
       VALUES ('returned-session', ?, 7, 0, 0, ?)`,
    ).run(transcriptPath, now);
    db.prepare(
      `INSERT INTO session_locator_state (sessionKey, reportState, reportUpdatedAt) VALUES (?, 'ready', ?)`,
    ).run(key, now);
    // One lap over a converged install, and the sweep rests.
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });
    expect(runSessionCompactionReportRepairSliceForTests()).toEqual({ status: "idle" });

    // A permanent deletion seeded a prune, but the chat survived it.
    db.prepare(
      `UPDATE session_locator_state SET reportState = 'pruning', reportPruneThroughRowId = 0 WHERE sessionKey = ?`,
    ).run(key);
    expect(runSessionCompactionReportPruneSliceForTests()).toMatchObject({ status: "pruned", sessionKey: key });

    expect(runSessionCompactionReportRepairSliceForTests()).toMatchObject({ status: "ready", sessionKey: key });
  });

  it("redacts run_notice callback URLs before writing rows to compaction_reports (direct, write-through, and repair)", () => {
    const db = getPlayerOneDb();
    const syntheticSlug = "rn_SqlReportSynth0123456789"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticSlug}`;
    const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
    const rawReport = `Waiting on ${syntheticUrl} with RUN_ON_NOTIFY_URL=${syntheticUrl} beside ${telephonyUrl}`;
    const expectedReport = `Waiting on https://arc.example.com/webhooks/*** with RUN_ON_NOTIFY_URL=*** beside ${telephonyUrl}`;

    const readRawSqlReport = (sessionKey: string, operationId: string): string | undefined =>
      (
        db
          .prepare("SELECT report FROM compaction_reports WHERE sessionKey = ? AND operationId = ?")
          .get(sessionKey, operationId) as { report?: string } | undefined
      )?.report;

    // 1. Direct upsertCompactionReport
    upsertCompactionReport(
      reportRecord({
        sessionKey: SESSION_KEY,
        operationId: "op-direct-redact",
        report: rawReport,
      }),
    );
    const directRow = readRawSqlReport(SESSION_KEY, "op-direct-redact");
    expect(directRow).toBe(expectedReport);
    expect(directRow).not.toContain(syntheticSlug);

    // 2. Write-through from a native compaction entry
    expect(
      upsertCompactionReportFromEntry(
        SESSION_KEY,
        nativeCompactionEntry({
          id: "compaction-wt-redact",
          operationId: "op-wt-redact",
          summary: rawReport,
          coveredRange: { firstEntryId: "e1", lastEntryId: "e2", fromTs: 1_000, toTs: 2_000 },
        }),
      ),
    ).toBe(true);
    const wtRow = readRawSqlReport(SESSION_KEY, "op-wt-redact");
    expect(wtRow).toBe(expectedReport);
    expect(wtRow).not.toContain(syntheticSlug);

    // 3. Repair rebuild from a historical .jsonl transcript holding an unredacted summary
    const repairSessionKey = "agent:main:reports-repair-redact";
    const { transcriptPath, ranges } = buildTranscriptFixture([
      nativeCompactionEntry({
        id: "compaction-repair-redact",
        operationId: "op-repair-redact",
        summary: rawReport,
        coveredRange: { firstEntryId: "e1", lastEntryId: "e2", fromTs: 1_000, toTs: 2_000 },
      }),
    ]);
    seedOffsetsIndex({
      sessionKey: repairSessionKey,
      sessionId: "session-repair-redact",
      transcriptPath,
      ranges,
    });
    repairSessionReports(repairSessionKey, transcriptPath);
    const repairedRow = readRawSqlReport(repairSessionKey, "op-repair-redact");
    expect(repairedRow).toBe(expectedReport);
    expect(repairedRow).not.toContain(syntheticSlug);
  });
});
