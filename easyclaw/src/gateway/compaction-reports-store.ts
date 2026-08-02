import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../config/config.js";
import { resolveSessionFilePath, resolveStorePath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { getEasyDb } from "../easy-db/database.js";
import { onSessionTranscriptMutation } from "../sessions/transcript-mutations.js";

export const COMPACTION_REPORT_CUSTOM_TYPE = "openclaw.compaction_report";
export const COMPACTION_REPORT_REPAIR_CHUNK_BYTES = 256 * 1024;
export const COMPACTION_REPORT_DEDUPE_TAIL_BYTES = 4 * 1024 * 1024;
export const COMPACTION_REPORT_MAX_REPORT_UTF8_BYTES = 240 * 1024;
export const COMPACTION_REPORT_MAX_SERIALIZED_LINE_BYTES =
  COMPACTION_REPORT_REPAIR_CHUNK_BYTES - 4 * 1024;
export const COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES = 4 * 1024;

const MAX_SESSION_REPORTS = 1_000;
const DEFAULT_REPORT_PAGE_SIZE = 50;
const MAX_REPORT_PAGE_SIZE = 200;
const REPORT_PRUNE_BATCH_SIZE = 200;
const MAX_TRACKED_TRANSCRIPTS = 1_024;
const MAX_PENDING_REPORT_REPAIRS = 256;
const REPORT_REPAIR_FAILED_RETRY_MS = 5 * 60 * 1000;
const REPORT_REPAIR_INCOMPLETE_TAIL_RETRY_MS = 30 * 1000;
const REPORT_REPAIR_SWEEP_CURSOR_META_KEY = "compaction_report_repair_sweep_cursor";
const LF = 0x0a;
const CR = 0x0d;

type SqlValue = string | number | null;

export type CompactionReportCoveredRange = {
  firstEntryId: string;
  lastEntryId: string;
  firstTurnNo?: number;
  lastTurnNo?: number;
  fromTs: number;
  toTs: number;
};

export type CompactionReportData = {
  operationId: string;
  compactionEntryId: string;
  coveredRange: CompactionReportCoveredRange;
  report: string;
};

export type CompactionReportRecord = CompactionReportData & {
  sessionKey: string;
  reportEntryId: string;
  createdAt: string;
};

export type CompactionReportCoverage = {
  operationId: string;
  compactionEntryId: string;
};

export type CompactionReportsPage = {
  reports: CompactionReportRecord[];
  nextCursor?: string;
};

type CompactionReportRow = {
  sessionKey: unknown;
  operationId: unknown;
  reportEntryId: unknown;
  compactionEntryId: unknown;
  firstEntryId: unknown;
  lastEntryId: unknown;
  firstTurnNo: unknown;
  lastTurnNo: unknown;
  fromTs: unknown;
  toTs: unknown;
  report: unknown;
  createdAt: unknown;
};

type StableFileSnapshot = {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  birthtimeNs: string;
  dev: string;
  ino: string;
};

type ReportCursor = {
  version: 1;
  createdAt: string;
  sessionKey: string;
  operationId: string;
};

type CompactionReportRepairState =
  | "unindexed"
  | "indexing"
  | "waiting_tail"
  | "ready"
  | "failed"
  | "pruning"
  | "pruned";

type CompactionReportRepairCandidate = {
  sessionKey: string;
  sessionId?: string;
  agentId?: string;
  reportState?: CompactionReportRepairState | null;
  reportCursorBytes?: number | null;
  reportFileDev?: string | null;
  reportFileIno?: string | null;
  reportSkipLine?: number | null;
  reportTranscriptPath?: string | null;
};

type CompactionReportRepairCandidateSelection = {
  candidate: CompactionReportRepairCandidate;
  source: "hint" | "persisted" | "sweep";
};

export type CompactionReportRepairSliceResult =
  | { status: "idle" }
  | {
      status: "indexing" | "ready";
      sessionKey: string;
      cursorBytes: number;
      bytesRead: number;
      reports: number;
    }
  | { status: "failed"; sessionKey: string; reason: string };

class CompactionReportIndexDeferredError extends Error {
  readonly code = "compaction_report_index_deferred";

  constructor() {
    super("compaction_report_index_deferred");
    this.name = "CompactionReportIndexDeferredError";
  }
}

const SESSION_KEYS_BY_TRANSCRIPT = new Map<string, string>();
const PENDING_REPORT_REPAIRS = new Map<
  string,
  { transcriptPath: string; resetFromZero: boolean }
>();

function requiredText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized ? normalized : null;
}

function requiredBoundedText(value: unknown, maxUtf8Bytes: number): string | null {
  const text = requiredText(value);
  return text && Buffer.byteLength(text, "utf8") <= maxUtf8Bytes ? text : null;
}

function epochMs(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function optionalTurnNo(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isoTimestamp(value: unknown): string | null {
  const timestamp = requiredText(value);
  return timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : null;
}

export function normalizeCompactionReportData(value: unknown): CompactionReportData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const operationId = requiredBoundedText(
    record.operationId,
    COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES,
  );
  const compactionEntryId = requiredBoundedText(
    record.compactionEntryId,
    COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES,
  );
  const report =
    typeof record.report === "string" &&
    record.report.trim() &&
    Buffer.byteLength(record.report, "utf8") <= COMPACTION_REPORT_MAX_REPORT_UTF8_BYTES
      ? record.report
      : null;
  const rangeValue = record.coveredRange;
  if (
    !operationId ||
    !compactionEntryId ||
    report === null ||
    !rangeValue ||
    typeof rangeValue !== "object" ||
    Array.isArray(rangeValue)
  ) {
    return null;
  }

  const range = rangeValue as Record<string, unknown>;
  const firstEntryId = requiredBoundedText(
    range.firstEntryId,
    COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES,
  );
  const lastEntryId = requiredBoundedText(
    range.lastEntryId,
    COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES,
  );
  const firstTurnNo = optionalTurnNo(range.firstTurnNo);
  const lastTurnNo = optionalTurnNo(range.lastTurnNo);
  const fromTs = epochMs(range.fromTs);
  const toTs = epochMs(range.toTs);
  if (
    !firstEntryId ||
    !lastEntryId ||
    firstTurnNo === null ||
    lastTurnNo === null ||
    fromTs === null ||
    toTs === null ||
    fromTs > toTs ||
    (firstTurnNo !== undefined && lastTurnNo !== undefined && firstTurnNo > lastTurnNo)
  ) {
    return null;
  }

  const normalized: CompactionReportData = {
    operationId,
    compactionEntryId,
    coveredRange: {
      firstEntryId,
      lastEntryId,
      ...(firstTurnNo === undefined ? {} : { firstTurnNo }),
      ...(lastTurnNo === undefined ? {} : { lastTurnNo }),
      fromTs,
      toTs,
    },
    report,
  };
  const serializedLineBytes = Buffer.byteLength(
    JSON.stringify({
      type: "custom",
      parentId: compactionEntryId,
      timestamp: "9999-12-31T23:59:59.999Z",
      customType: COMPACTION_REPORT_CUSTOM_TYPE,
      data: normalized,
    }),
    "utf8",
  );
  return serializedLineBytes <= COMPACTION_REPORT_MAX_SERIALIZED_LINE_BYTES ? normalized : null;
}

function parseReportEntry(sessionKeyValue: string, value: unknown): CompactionReportRecord | null {
  const sessionKey = requiredText(sessionKeyValue);
  if (!sessionKey || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (
    entry.type !== "custom" ||
    entry.customType !== COMPACTION_REPORT_CUSTOM_TYPE ||
    Object.hasOwn(entry, "message")
  ) {
    return null;
  }
  const reportEntryId = requiredText(entry.id);
  const createdAt = isoTimestamp(entry.timestamp);
  const data = normalizeCompactionReportData(entry.data);
  if (!reportEntryId || !createdAt || !data) return null;
  return { sessionKey, reportEntryId, createdAt, ...data };
}

function parseReportRow(row: CompactionReportRow): CompactionReportRecord | null {
  const sessionKey = requiredText(row.sessionKey);
  const reportEntryId = requiredText(row.reportEntryId);
  const createdAt = isoTimestamp(row.createdAt);
  const data = normalizeCompactionReportData({
    operationId: row.operationId,
    compactionEntryId: row.compactionEntryId,
    coveredRange: {
      firstEntryId: row.firstEntryId,
      lastEntryId: row.lastEntryId,
      ...(row.firstTurnNo === null ? {} : { firstTurnNo: row.firstTurnNo }),
      ...(row.lastTurnNo === null ? {} : { lastTurnNo: row.lastTurnNo }),
      fromTs: row.fromTs,
      toTs: row.toTs,
    },
    report: row.report,
  });
  if (!sessionKey || !reportEntryId || !createdAt || !data) return null;
  return { sessionKey, reportEntryId, createdAt, ...data };
}

function reportColumns(): string {
  return `sessionKey, operationId, reportEntryId, compactionEntryId,
          firstEntryId, lastEntryId, firstTurnNo, lastTurnNo,
          fromTs, toTs, report, createdAt`;
}

function reportIsNotTrashedPredicate(): string {
  return `NOT EXISTS (
            SELECT 1
              FROM session_index si
              JOIN trash_index ti
                ON ti.entityType = 'chat'
               AND ti.entityKey = si.sessionKey
               AND ti.snapshotVersion = 1
               AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
             WHERE si.sessionKey = compaction_reports.sessionKey
          )
          AND NOT EXISTS (
            SELECT 1
              FROM session_locator_state sl
             WHERE sl.sessionKey = compaction_reports.sessionKey
               AND sl.reportPruneSessionId IS NOT NULL
          )`;
}

function sessionReportsAreTrashed(sessionKey: string): boolean {
  try {
    return Boolean(
      getEasyDb()
        .prepare(
          `SELECT 1
             FROM session_index si
             JOIN trash_index ti
               ON ti.entityType = 'chat'
              AND ti.entityKey = si.sessionKey
              AND ti.snapshotVersion = 1
              AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
            WHERE si.sessionKey = ?
            LIMIT 1`,
        )
        .get(sessionKey),
    );
  } catch {
    return false;
  }
}

function reportSqlValues(record: CompactionReportRecord): SqlValue[] {
  return [
    record.sessionKey,
    record.operationId,
    record.reportEntryId,
    record.compactionEntryId,
    record.coveredRange.firstEntryId,
    record.coveredRange.lastEntryId,
    record.coveredRange.firstTurnNo ?? null,
    record.coveredRange.lastTurnNo ?? null,
    record.coveredRange.fromTs,
    record.coveredRange.toTs,
    record.report,
    record.createdAt,
  ];
}

function normalizeRecord(record: CompactionReportRecord): CompactionReportRecord {
  const parsed = parseReportRow({
    sessionKey: record.sessionKey,
    operationId: record.operationId,
    reportEntryId: record.reportEntryId,
    compactionEntryId: record.compactionEntryId,
    firstEntryId: record.coveredRange.firstEntryId,
    lastEntryId: record.coveredRange.lastEntryId,
    firstTurnNo: record.coveredRange.firstTurnNo ?? null,
    lastTurnNo: record.coveredRange.lastTurnNo ?? null,
    fromTs: record.coveredRange.fromTs,
    toTs: record.coveredRange.toTs,
    report: record.report,
    createdAt: record.createdAt,
  });
  if (!parsed) throw new Error("invalid_compaction_report_record");
  return parsed;
}

export function upsertCompactionReport(recordValue: CompactionReportRecord): void {
  const record = normalizeRecord(recordValue);
  const db = getEasyDb();
  const prune = db
    .prepare(
      `SELECT 1
         FROM session_locator_state
        WHERE sessionKey = ?
          AND reportPruneSessionId IS NOT NULL
          AND reportState IN ('pruning', 'pruned')
        LIMIT 1`,
    )
    .get(record.sessionKey);
  if (prune) throw new CompactionReportIndexDeferredError();
  db
    .prepare(
      `INSERT INTO compaction_reports (${reportColumns()})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sessionKey, operationId) DO UPDATE SET
         reportEntryId = excluded.reportEntryId,
         compactionEntryId = excluded.compactionEntryId,
         firstEntryId = excluded.firstEntryId,
         lastEntryId = excluded.lastEntryId,
         firstTurnNo = excluded.firstTurnNo,
         lastTurnNo = excluded.lastTurnNo,
         fromTs = excluded.fromTs,
         toTs = excluded.toTs,
         report = excluded.report,
         createdAt = excluded.createdAt`,
    )
    .run(...reportSqlValues(record));
}

export function getCompactionReport(
  sessionKeyValue: string,
  operationIdValue: string,
): CompactionReportRecord | null {
  const sessionKey = requiredText(sessionKeyValue);
  const operationId = requiredText(operationIdValue);
  if (!sessionKey || !operationId) return null;
  try {
    const row = getEasyDb()
      .prepare(
        `SELECT ${reportColumns()} FROM compaction_reports
          WHERE sessionKey = ? AND operationId = ?
            AND ${reportIsNotTrashedPredicate()}`,
      )
      .get(sessionKey, operationId) as CompactionReportRow | undefined;
    return row ? parseReportRow(row) : null;
  } catch {
    return null;
  }
}

export function listSessionCompactionReports(sessionKeyValue: string): CompactionReportRecord[] {
  const sessionKey = requiredText(sessionKeyValue);
  if (!sessionKey) return [];
  try {
    const rows = getEasyDb()
      .prepare(
        `SELECT ${reportColumns()} FROM compaction_reports
          WHERE sessionKey = ?
            AND ${reportIsNotTrashedPredicate()}
          ORDER BY createdAt DESC, operationId ASC
          LIMIT ?`,
      )
      .all(sessionKey, MAX_SESSION_REPORTS) as CompactionReportRow[];
    return rows.flatMap((row) => {
      const parsed = parseReportRow(row);
      return parsed ? [parsed] : [];
    });
  } catch {
    return [];
  }
}

function normalizePageLimit(limit: number | undefined): number {
  if (!Number.isSafeInteger(limit) || (limit ?? 0) < 1) return DEFAULT_REPORT_PAGE_SIZE;
  return Math.min(limit!, MAX_REPORT_PAGE_SIZE);
}

function encodeCursor(record: CompactionReportRecord): string {
  const cursor: ReportCursor = {
    version: 1,
    createdAt: record.createdAt,
    sessionKey: record.sessionKey,
    operationId: record.operationId,
  };
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string): ReportCursor | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as Partial<ReportCursor>;
    const createdAt = isoTimestamp(parsed.createdAt);
    const sessionKey = requiredText(parsed.sessionKey);
    const operationId = requiredText(parsed.operationId);
    if (parsed.version !== 1 || !createdAt || !sessionKey || !operationId) return null;
    return { version: 1, createdAt, sessionKey, operationId };
  } catch {
    return null;
  }
}

export function listCompactionReportsPage(
  options: {
    cursor?: string;
    limit?: number;
  } = {},
): CompactionReportsPage {
  const limit = normalizePageLimit(options.limit);
  const cursor = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
  if (options.cursor !== undefined && !cursor) return { reports: [] };
  try {
    const rows = (
      cursor
        ? getEasyDb()
            .prepare(
              `SELECT ${reportColumns()} FROM compaction_reports
              WHERE ${reportIsNotTrashedPredicate()}
                AND (createdAt < ?
                  OR (createdAt = ? AND sessionKey > ?)
                  OR (createdAt = ? AND sessionKey = ? AND operationId > ?))
              ORDER BY createdAt DESC, sessionKey ASC, operationId ASC
              LIMIT ?`,
            )
            .all(
              cursor.createdAt,
              cursor.createdAt,
              cursor.sessionKey,
              cursor.createdAt,
              cursor.sessionKey,
              cursor.operationId,
              limit + 1,
            )
        : getEasyDb()
            .prepare(
              `SELECT ${reportColumns()} FROM compaction_reports
              WHERE ${reportIsNotTrashedPredicate()}
              ORDER BY createdAt DESC, sessionKey ASC, operationId ASC
              LIMIT ?`,
            )
            .all(limit + 1)
    ) as CompactionReportRow[];
    const parsed = rows.flatMap((row) => {
      const report = parseReportRow(row);
      return report ? [report] : [];
    });
    const reports = parsed.slice(0, limit);
    const last = reports.at(-1);
    return {
      reports,
      ...(rows.length > limit && last ? { nextCursor: encodeCursor(last) } : {}),
    };
  } catch {
    return { reports: [] };
  }
}

export function getCoveredRangeForEntry(
  sessionKeyValue: string,
  entryIdValue: string,
  entryTs?: number,
): CompactionReportCoverage | null {
  const sessionKey = requiredText(sessionKeyValue);
  const entryId = requiredText(entryIdValue);
  if (!sessionKey || !entryId) return null;
  const timestamp = entryTs === undefined ? undefined : epochMs(entryTs);
  if (entryTs !== undefined && timestamp === null) return null;
  try {
    const row = getEasyDb()
      .prepare(
        `SELECT operationId, compactionEntryId
          FROM compaction_reports
          WHERE sessionKey = ?
            AND ${reportIsNotTrashedPredicate()}
            AND (firstEntryId = ? OR lastEntryId = ?${
              timestamp === undefined ? "" : " OR (fromTs <= ? AND toTs >= ?)"
            })
          ORDER BY CASE WHEN firstEntryId = ? OR lastEntryId = ? THEN 0 ELSE 1 END,
                   createdAt DESC, operationId ASC
          LIMIT 1`,
      )
      .get(
        sessionKey,
        entryId,
        entryId,
        ...(timestamp === undefined ? [] : [timestamp, timestamp]),
        entryId,
        entryId,
      ) as { operationId?: unknown; compactionEntryId?: unknown } | undefined;
    const operationId = requiredText(row?.operationId);
    const compactionEntryId = requiredText(row?.compactionEntryId);
    return operationId && compactionEntryId ? { operationId, compactionEntryId } : null;
  } catch {
    return null;
  }
}

function fileSnapshot(stat: BigIntStats): StableFileSnapshot {
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("transcript_too_large");
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    birthtimeNs: stat.birthtimeNs.toString(),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
}

function snapshotsEqual(a: StableFileSnapshot, b: StableFileSnapshot): boolean {
  return (
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function assertStableFile(fd: number, transcriptPath: string, expected: StableFileSnapshot): void {
  const fdAfter = fileSnapshot(fstatSync(fd, { bigint: true }));
  const pathAfter = fileSnapshot(statSync(transcriptPath, { bigint: true }));
  if (!snapshotsEqual(expected, fdAfter) || !snapshotsEqual(fdAfter, pathAfter)) {
    throw new Error("transcript_changed_during_report_scan");
  }
}

function emitBufferLine(line: Buffer, emit: (value: unknown) => void): boolean {
  let end = line.length;
  if (end > 0 && line[end - 1] === CR) end -= 1;
  if (end === 0) return true;
  let value: unknown;
  try {
    value = JSON.parse(line.toString("utf8", 0, end)) as unknown;
  } catch {
    // Transcript readers skip malformed rows and continue with the next complete line.
    return false;
  }
  emit(value);
  return true;
}

function streamStableTranscript(
  transcriptPath: string,
  emit: (value: unknown) => void,
): { snapshot: StableFileSnapshot; cursorBytes: number; incompleteTail: boolean } {
  const fd = openSync(transcriptPath, "r");
  try {
    const snapshot = fileSnapshot(fstatSync(fd, { bigint: true }));
    const chunk = Buffer.allocUnsafe(COMPACTION_REPORT_REPAIR_CHUNK_BYTES);
    let filePosition = 0;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let discardingOversizedLine = false;
    let lastCompleteBytes = 0;
    while (filePosition < snapshot.size) {
      const wanted = Math.min(chunk.length, snapshot.size - filePosition);
      const bytesRead = readSync(fd, chunk, 0, wanted, filePosition);
      if (bytesRead <= 0) throw new Error("transcript_ended_during_report_scan");
      let segmentStart = 0;
      for (let index = 0; index < bytesRead; index += 1) {
        if (chunk[index] !== LF) continue;
        const segment = chunk.subarray(segmentStart, index);
        if (!discardingOversizedLine) {
          const completeLineBytes = lineBytes + segment.length;
          if (completeLineBytes <= COMPACTION_REPORT_MAX_SERIALIZED_LINE_BYTES) {
            if (lineParts.length === 0) {
              emitBufferLine(segment, emit);
            } else {
              lineParts.push(segment);
              emitBufferLine(Buffer.concat(lineParts, completeLineBytes), emit);
            }
          }
        }
        lineParts = [];
        lineBytes = 0;
        discardingOversizedLine = false;
        lastCompleteBytes = filePosition + index + 1;
        segmentStart = index + 1;
      }
      if (segmentStart < bytesRead) {
        if (!discardingOversizedLine) {
          const remainder = Buffer.from(chunk.subarray(segmentStart, bytesRead));
          if (lineBytes + remainder.length <= COMPACTION_REPORT_MAX_SERIALIZED_LINE_BYTES) {
            lineParts.push(remainder);
            lineBytes += remainder.length;
          } else {
            lineParts = [];
            lineBytes = 0;
            discardingOversizedLine = true;
          }
        }
      }
      filePosition += bytesRead;
    }
    let incompleteTail = false;
    if (discardingOversizedLine) {
      lastCompleteBytes = snapshot.size;
    } else if (lineParts.length > 0) {
      incompleteTail = !emitBufferLine(Buffer.concat(lineParts, lineBytes), emit);
      if (!incompleteTail) lastCompleteBytes = snapshot.size;
    } else {
      lastCompleteBytes = snapshot.size;
    }
    assertStableFile(fd, transcriptPath, snapshot);
    return {
      snapshot,
      cursorBytes: incompleteTail ? lastCompleteBytes : snapshot.size,
      incompleteTail,
    };
  } finally {
    closeSync(fd);
  }
}

function readStableTranscriptTail(transcriptPath: string): Buffer {
  const fd = openSync(transcriptPath, "r");
  try {
    const snapshot = fileSnapshot(fstatSync(fd, { bigint: true }));
    const start = Math.max(0, snapshot.size - COMPACTION_REPORT_DEDUPE_TAIL_BYTES);
    const length = snapshot.size - start;
    const buffer = Buffer.allocUnsafe(length);
    let consumed = 0;
    while (consumed < length) {
      const bytesRead = readSync(fd, buffer, consumed, length - consumed, start + consumed);
      if (bytesRead <= 0) throw new Error("transcript_ended_during_report_tail_scan");
      consumed += bytesRead;
    }
    let beginsAtBoundary = start === 0;
    if (start > 0) {
      const previous = Buffer.allocUnsafe(1);
      beginsAtBoundary = readSync(fd, previous, 0, 1, start - 1) === 1 && previous[0] === LF;
    }
    assertStableFile(fd, transcriptPath, snapshot);
    if (beginsAtBoundary) return buffer;
    const firstNewline = buffer.indexOf(LF);
    return firstNewline < 0 ? Buffer.alloc(0) : buffer.subarray(firstNewline + 1);
  } finally {
    closeSync(fd);
  }
}

export function findCompactionReportInTranscriptTail(params: {
  sessionKey: string;
  transcriptPath: string;
  operationId: string;
  reportEntryId?: string;
}): CompactionReportRecord | null {
  const sessionKey = requiredText(params.sessionKey);
  const operationId = requiredText(params.operationId);
  const reportEntryId =
    params.reportEntryId === undefined ? undefined : requiredText(params.reportEntryId);
  if (!sessionKey || !operationId || (params.reportEntryId !== undefined && !reportEntryId)) {
    return null;
  }
  try {
    const lines = readStableTranscriptTail(path.resolve(params.transcriptPath))
      .toString("utf8")
      .split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) continue;
      try {
        const record = parseReportEntry(sessionKey, JSON.parse(line) as unknown);
        if (
          record?.operationId === operationId &&
          (reportEntryId === undefined || record.reportEntryId === reportEntryId)
        ) {
          return record;
        }
      } catch {
        // Continue across malformed tail rows.
      }
    }
  } catch {
    // Tail dedupe is an accelerator. The caller may append and repair the index later.
  }
  return null;
}

function ensureRepairStage(db: DatabaseSync): void {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS compaction_reports_repair_stage (
      operationId       TEXT PRIMARY KEY,
      reportEntryId     TEXT NOT NULL,
      compactionEntryId TEXT NOT NULL,
      firstEntryId      TEXT NOT NULL,
      lastEntryId       TEXT NOT NULL,
      firstTurnNo       INTEGER,
      lastTurnNo        INTEGER,
      fromTs            INTEGER NOT NULL,
      toTs              INTEGER NOT NULL,
      report            TEXT NOT NULL,
      createdAt         TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
}

function stageReport(db: DatabaseSync, report: CompactionReportRecord): void {
  db.prepare(
    `INSERT INTO temp.compaction_reports_repair_stage
       (operationId, reportEntryId, compactionEntryId, firstEntryId, lastEntryId,
        firstTurnNo, lastTurnNo, fromTs, toTs, report, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(operationId) DO UPDATE SET
       reportEntryId = excluded.reportEntryId,
       compactionEntryId = excluded.compactionEntryId,
       firstEntryId = excluded.firstEntryId,
       lastEntryId = excluded.lastEntryId,
       firstTurnNo = excluded.firstTurnNo,
       lastTurnNo = excluded.lastTurnNo,
       fromTs = excluded.fromTs,
       toTs = excluded.toTs,
       report = excluded.report,
       createdAt = excluded.createdAt`,
  ).run(
    report.operationId,
    report.reportEntryId,
    report.compactionEntryId,
    report.coveredRange.firstEntryId,
    report.coveredRange.lastEntryId,
    report.coveredRange.firstTurnNo ?? null,
    report.coveredRange.lastTurnNo ?? null,
    report.coveredRange.fromTs,
    report.coveredRange.toTs,
    report.report,
    report.createdAt,
  );
}

export function trackSessionCompactionReportTranscript(
  sessionKeyValue: string,
  transcriptPathValue: string,
): void {
  const sessionKey = requiredText(sessionKeyValue);
  if (!sessionKey || typeof transcriptPathValue !== "string" || !transcriptPathValue.trim()) return;
  const transcriptPath = path.resolve(transcriptPathValue);
  SESSION_KEYS_BY_TRANSCRIPT.delete(transcriptPath);
  while (SESSION_KEYS_BY_TRANSCRIPT.size >= MAX_TRACKED_TRANSCRIPTS) {
    const oldest = SESSION_KEYS_BY_TRANSCRIPT.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    SESSION_KEYS_BY_TRANSCRIPT.delete(oldest);
  }
  SESSION_KEYS_BY_TRANSCRIPT.set(transcriptPath, sessionKey);
}

/** Rebuild one session's disposable report rows from a stable, streamed JSONL snapshot. */
export function repairSessionReports(sessionKeyValue: string, transcriptPathValue: string): void {
  const sessionKey = requiredText(sessionKeyValue);
  if (!sessionKey || typeof transcriptPathValue !== "string" || !transcriptPathValue.trim()) return;
  const transcriptPath = path.resolve(transcriptPathValue);
  trackSessionCompactionReportTranscript(sessionKey, transcriptPath);
  try {
    const db = getEasyDb();
    ensureRepairStage(db);
    db.exec("DELETE FROM temp.compaction_reports_repair_stage");
    const scan = streamStableTranscript(transcriptPath, (entry) => {
      const report = parseReportEntry(sessionKey, entry);
      if (report) stageReport(db, report);
    });

    db.exec("BEGIN IMMEDIATE");
    try {
      const prune = db
        .prepare(
          `SELECT 1
             FROM session_locator_state
            WHERE sessionKey = ?
              AND reportPruneSessionId IS NOT NULL
              AND reportState IN ('pruning', 'pruned')
            LIMIT 1`,
        )
        .get(sessionKey);
      if (prune) {
        db.exec("COMMIT");
        prioritizeSessionCompactionReportRepair(sessionKey, transcriptPath);
        return;
      }
      db.prepare("DELETE FROM compaction_reports WHERE sessionKey = ?").run(sessionKey);
      db.prepare(
        `INSERT INTO compaction_reports (${reportColumns()})
         SELECT ?, operationId, reportEntryId, compactionEntryId,
                firstEntryId, lastEntryId, firstTurnNo, lastTurnNo,
                fromTs, toTs, report, createdAt
           FROM temp.compaction_reports_repair_stage`,
      ).run(sessionKey);
      writeReportRepairProgress(
        {
          candidate: { sessionKey },
          transcriptPath,
          snapshot: scan.snapshot,
          state: scan.incompleteTail ? "waiting_tail" : "ready",
          cursorBytes: scan.cursorBytes,
          skipLine: false,
        },
        db,
      );
      db.exec("COMMIT");
      PENDING_REPORT_REPAIRS.delete(sessionKey);
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original repair failure.
      }
      throw error;
    }
  } catch {
    // JSONL is authoritative. Existing rows stay usable until a later repair succeeds.
  }
}

function trimPendingReportRepairs(): void {
  while (PENDING_REPORT_REPAIRS.size > MAX_PENDING_REPORT_REPAIRS) {
    const oldest = PENDING_REPORT_REPAIRS.keys().next().value as string | undefined;
    if (oldest === undefined) return;
    PENDING_REPORT_REPAIRS.delete(oldest);
  }
}

/**
 * Persist a cheap repair hint after the authoritative JSONL append. The slow
 * catch-up worker still sweeps every catalogued session, so failure to persist
 * this accelerator cannot strand a report.
 */
export function prioritizeSessionCompactionReportRepair(
  sessionKeyValue: string,
  transcriptPathValue: string,
): void {
  const sessionKey = requiredText(sessionKeyValue);
  if (!sessionKey || typeof transcriptPathValue !== "string" || !transcriptPathValue.trim()) return;
  const transcriptPath = path.resolve(transcriptPathValue);
  trackSessionCompactionReportTranscript(sessionKey, transcriptPath);
  PENDING_REPORT_REPAIRS.delete(sessionKey);
  PENDING_REPORT_REPAIRS.set(sessionKey, { transcriptPath, resetFromZero: false });
  trimPendingReportRepairs();
  try {
    getEasyDb()
      .prepare(
        `INSERT INTO session_locator_state
           (sessionKey, reportState, reportCursorBytes, reportSkipLine,
            reportTranscriptPath, reportUpdatedAt, reportAttempts, reportLastError)
         VALUES (?, 'unindexed', 0, 0, ?, ?, 0, NULL)
         ON CONFLICT(sessionKey) DO UPDATE SET
           reportState = CASE
             WHEN session_locator_state.reportPruneSessionId IS NOT NULL
              AND session_locator_state.reportState IN ('pruning', 'pruned')
             THEN session_locator_state.reportState
             ELSE 'unindexed'
           END,
           reportTranscriptPath = excluded.reportTranscriptPath,
           reportUpdatedAt = excluded.reportUpdatedAt,
           reportAttempts = 0,
           reportLastError = NULL`,
      )
      .run(sessionKey, transcriptPath, new Date().toISOString());
  } catch {
    // The in-process hint remains useful. The durable fleet cursor is the restart fallback.
  }
}

function repairCandidateColumns(prefix: string): string {
  return `${prefix}.reportState, ${prefix}.reportCursorBytes,
          ${prefix}.reportFileDev, ${prefix}.reportFileIno,
          ${prefix}.reportSkipLine, ${prefix}.reportTranscriptPath`;
}

function candidateForReportSessionKey(
  sessionKey: string,
  transcriptPath?: string,
  resetFromZero = false,
): CompactionReportRepairCandidate {
  try {
    const row = getEasyDb()
      .prepare(
        `SELECT si.sessionKey, si.sessionId, si.agentId, ${repairCandidateColumns("sl")}
           FROM session_index si
           LEFT JOIN session_locator_state sl ON sl.sessionKey = si.sessionKey
          WHERE si.sessionKey = ? AND si.deletedAt IS NULL
          LIMIT 1`,
      )
      .get(sessionKey) as CompactionReportRepairCandidate | undefined;
    if (row) {
      const candidate = transcriptPath ? { ...row, reportTranscriptPath: transcriptPath } : row;
      return resetFromZero
        ? {
            ...candidate,
            reportCursorBytes: 0,
            reportFileDev: null,
            reportFileIno: null,
            reportSkipLine: 0,
          }
        : candidate;
    }
  } catch {
    // A path-bearing hint can still be processed without catalogue enrichment.
  }
  return { sessionKey, ...(transcriptPath ? { reportTranscriptPath: transcriptPath } : {}) };
}

function takeHintedReportRepairCandidate(): CompactionReportRepairCandidateSelection | null {
  for (const [sessionKey, hint] of PENDING_REPORT_REPAIRS) {
    PENDING_REPORT_REPAIRS.delete(sessionKey);
    return {
      candidate: candidateForReportSessionKey(sessionKey, hint.transcriptPath, hint.resetFromZero),
      source: "hint",
    };
  }
  return null;
}

function selectPersistedReportRepairCandidate(): CompactionReportRepairCandidateSelection | null {
  try {
    const now = Date.now();
    const retryIncompleteTailBefore = new Date(
      now - REPORT_REPAIR_INCOMPLETE_TAIL_RETRY_MS,
    ).toISOString();
    const retryFailedBefore = new Date(now - REPORT_REPAIR_FAILED_RETRY_MS).toISOString();
    const candidate = getEasyDb()
      .prepare(
        `SELECT si.sessionKey, si.sessionId, si.agentId, ${repairCandidateColumns("sl")}
          FROM session_locator_state sl
          JOIN session_index si ON si.sessionKey = sl.sessionKey
          WHERE si.deletedAt IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM trash_index ti
               WHERE ti.entityType = 'chat'
                 AND ti.entityKey = si.sessionKey
                 AND ti.snapshotVersion = 1
                 AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
            )
            AND (
              sl.reportState IN ('unindexed', 'indexing') OR
              (sl.reportState = 'waiting_tail' AND sl.reportUpdatedAt <= ?) OR
              (sl.reportState = 'failed' AND sl.reportUpdatedAt <= ?)
            )
          ORDER BY CASE sl.reportState
                     WHEN 'indexing' THEN 0
                     WHEN 'unindexed' THEN 1
                     ELSE 2
                   END,
                   sl.reportUpdatedAt ASC,
                   sl.sessionKey ASC
          LIMIT 1`,
      )
      .get(retryIncompleteTailBefore, retryFailedBefore) as
      | CompactionReportRepairCandidate
      | undefined;
    return candidate ? { candidate, source: "persisted" } : null;
  } catch {
    return null;
  }
}

function readReportRepairSweepCursor(): string {
  try {
    const row = getEasyDb()
      .prepare("SELECT value FROM easy_meta WHERE key = ?")
      .get(REPORT_REPAIR_SWEEP_CURSOR_META_KEY) as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? row.value : "";
  } catch {
    return "";
  }
}

function writeReportRepairSweepCursor(cursor: string): void {
  getEasyDb()
    .prepare(
      `INSERT INTO easy_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(REPORT_REPAIR_SWEEP_CURSOR_META_KEY, cursor);
}

function nextSweepReportRepairCandidate(
  afterSessionKey: string,
): CompactionReportRepairCandidate | null {
  const now = Date.now();
  const retryIncompleteTailBefore = new Date(
    now - REPORT_REPAIR_INCOMPLETE_TAIL_RETRY_MS,
  ).toISOString();
  const retryFailedBefore = new Date(now - REPORT_REPAIR_FAILED_RETRY_MS).toISOString();
  return (
    (getEasyDb()
      .prepare(
        `SELECT si.sessionKey, si.sessionId, si.agentId, ${repairCandidateColumns("sl")}
          FROM session_index si
          LEFT JOIN session_locator_state sl ON sl.sessionKey = si.sessionKey
          WHERE si.deletedAt IS NULL
            AND si.sessionKey > ?
            AND NOT EXISTS (
              SELECT 1 FROM trash_index ti
               WHERE ti.entityType = 'chat'
                 AND ti.entityKey = si.sessionKey
                 AND ti.snapshotVersion = 1
                 AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
            )
            AND (sl.reportState IS NULL OR sl.reportState <> 'waiting_tail' OR sl.reportUpdatedAt <= ?)
            AND (sl.reportState IS NULL OR sl.reportState <> 'failed' OR sl.reportUpdatedAt <= ?)
          ORDER BY si.sessionKey ASC
          LIMIT 1`,
      )
      .get(afterSessionKey, retryIncompleteTailBefore, retryFailedBefore) as
      | CompactionReportRepairCandidate
      | undefined) ?? null
  );
}

function selectSweepReportRepairCandidate(): CompactionReportRepairCandidateSelection | null {
  try {
    const cursor = readReportRepairSweepCursor();
    const candidate = nextSweepReportRepairCandidate(cursor);
    if (candidate) return { candidate, source: "sweep" };
    if (cursor) writeReportRepairSweepCursor("");
  } catch {
    // A later low-priority slice retries after the state store recovers.
  }
  return null;
}

function selectReportRepairCandidate(): CompactionReportRepairCandidateSelection | null {
  return (
    takeHintedReportRepairCandidate() ??
    selectPersistedReportRepairCandidate() ??
    selectSweepReportRepairCandidate()
  );
}

function resolveReportRepairTranscriptPath(
  candidate: CompactionReportRepairCandidate,
): string | null {
  const agentId = requiredText(candidate.agentId) ?? "main";
  let storePath: string;
  try {
    const cfg = loadConfig();
    storePath = resolveStorePath(cfg.session?.store, { agentId });
  } catch {
    return null;
  }
  try {
    const entry = SessionStore.get(storePath, candidate.sessionKey);
    if (entry) {
      const sessionId = requiredText(entry.sessionId);
      if (!sessionId) return null;
      try {
        const resolved = resolveSessionFilePath(sessionId, entry, {
          agentId,
          sessionsDir: path.dirname(storePath),
        });
        return existsSync(resolved) ? path.resolve(resolved) : null;
      } catch {
        return null;
      }
    }
  } catch {
    // Do not guess at an older generation when current authority cannot be read.
    return null;
  }

  const sessionId = requiredText(candidate.sessionId);
  if (sessionId) {
    try {
      const resolved = resolveSessionFilePath(sessionId, undefined, {
        agentId,
        sessionsDir: path.dirname(storePath),
      });
      return existsSync(resolved) ? path.resolve(resolved) : null;
    } catch {
      return null;
    }
  }

  const storedPath = requiredText(candidate.reportTranscriptPath);
  if (!storedPath) return null;
  const resolved = path.resolve(storedPath);
  return existsSync(resolved) ? resolved : null;
}

function normalizeReportRepairFailure(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message.slice(0, 240)
    : "compaction_report_repair_failed";
}

function markReportRepairFailed(
  candidate: CompactionReportRepairCandidate,
  transcriptPath: string | null,
  error: unknown,
): string {
  const reason = normalizeReportRepairFailure(error);
  try {
    getEasyDb()
      .prepare(
        `INSERT INTO session_locator_state
           (sessionKey, reportState, reportCursorBytes, reportSkipLine,
            reportTranscriptPath, reportUpdatedAt, reportAttempts, reportLastError)
         VALUES (?, 'failed', ?, ?, ?, ?, 1, ?)
         ON CONFLICT(sessionKey) DO UPDATE SET
           reportState = 'failed',
           reportTranscriptPath = COALESCE(excluded.reportTranscriptPath,
                                           session_locator_state.reportTranscriptPath),
           reportUpdatedAt = excluded.reportUpdatedAt,
           reportAttempts = COALESCE(session_locator_state.reportAttempts, 0) + 1,
           reportLastError = excluded.reportLastError`,
      )
      .run(
        candidate.sessionKey,
        Math.max(0, Math.floor(candidate.reportCursorBytes ?? 0)),
        candidate.reportSkipLine === 1 ? 1 : 0,
        transcriptPath,
        new Date().toISOString(),
        reason,
      );
  } catch {
    // JSONL remains authoritative and the fleet cursor will retry later.
  }
  return reason;
}

function writeReportRepairProgress(
  params: {
    candidate: CompactionReportRepairCandidate;
    transcriptPath: string;
    snapshot: StableFileSnapshot;
    state: "indexing" | "waiting_tail" | "ready";
    cursorBytes: number;
    skipLine: boolean;
  },
  db: DatabaseSync = getEasyDb(),
): void {
  db.prepare(
    `INSERT INTO session_locator_state
         (sessionKey, reportState, reportCursorBytes, reportFileDev, reportFileIno,
          reportSkipLine, reportTranscriptPath, reportUpdatedAt, reportAttempts, reportLastError)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(sessionKey) DO UPDATE SET
         reportState = excluded.reportState,
         reportCursorBytes = excluded.reportCursorBytes,
         reportFileDev = excluded.reportFileDev,
         reportFileIno = excluded.reportFileIno,
         reportSkipLine = excluded.reportSkipLine,
         reportTranscriptPath = excluded.reportTranscriptPath,
         reportUpdatedAt = excluded.reportUpdatedAt,
         reportAttempts = 0,
         reportLastError = NULL,
         reportPruneSessionId = CASE
           WHEN excluded.reportState = 'ready' THEN NULL
           ELSE session_locator_state.reportPruneSessionId
         END,
         reportPruneThroughRowId = CASE
           WHEN excluded.reportState = 'ready' THEN NULL
           ELSE session_locator_state.reportPruneThroughRowId
         END`,
  ).run(
    params.candidate.sessionKey,
    params.state,
    params.cursorBytes,
    params.snapshot.dev,
    params.snapshot.ino,
    params.skipLine ? 1 : 0,
    params.transcriptPath,
    new Date().toISOString(),
  );
}

function readExactChunk(fd: number, buffer: Buffer, position: number): void {
  let consumed = 0;
  while (consumed < buffer.length) {
    const bytesRead = readSync(fd, buffer, consumed, buffer.length - consumed, position + consumed);
    if (bytesRead <= 0) throw new Error("transcript_ended_during_bounded_report_scan");
    consumed += bytesRead;
  }
}

function indexReportLines(sessionKey: string, buffer: Buffer, start: number, end: number): number {
  let reports = 0;
  let lineStart = start;
  for (let index = start; index < end; index += 1) {
    if (buffer[index] !== LF) continue;
    emitBufferLine(buffer.subarray(lineStart, index), (entry) => {
      const report = parseReportEntry(sessionKey, entry);
      if (!report) return;
      upsertCompactionReport(report);
      reports += 1;
    });
    lineStart = index + 1;
  }
  if (lineStart < end) {
    emitBufferLine(buffer.subarray(lineStart, end), (entry) => {
      const report = parseReportEntry(sessionKey, entry);
      if (!report) return;
      upsertCompactionReport(report);
      reports += 1;
    });
  }
  return reports;
}

function scanBoundedReportChunk(params: {
  sessionKey: string;
  buffer: Buffer;
  cursorBytes: number;
  skipLine: boolean;
  atEnd: boolean;
}): { cursorBytes: number; skipLine: boolean; reports: number; incompleteTail: boolean } {
  let parseStart = 0;
  if (params.skipLine) {
    const boundary = params.buffer.indexOf(LF);
    if (boundary < 0) {
      return {
        cursorBytes: params.cursorBytes + params.buffer.length,
        skipLine: !params.atEnd,
        reports: 0,
        incompleteTail: false,
      };
    }
    parseStart = boundary + 1;
  }

  if (params.atEnd) {
    const lastBoundary = params.buffer.lastIndexOf(LF);
    const completeEnd = lastBoundary >= parseStart ? lastBoundary + 1 : parseStart;
    let reports = indexReportLines(params.sessionKey, params.buffer, parseStart, completeEnd);
    if (completeEnd < params.buffer.length) {
      const parsed = emitBufferLine(params.buffer.subarray(completeEnd), (entry) => {
        const report = parseReportEntry(params.sessionKey, entry);
        if (!report) return;
        upsertCompactionReport(report);
        reports += 1;
      });
      if (!parsed) {
        return {
          cursorBytes: params.cursorBytes + completeEnd,
          skipLine: false,
          reports,
          incompleteTail: true,
        };
      }
    }
    return {
      cursorBytes: params.cursorBytes + params.buffer.length,
      skipLine: false,
      reports,
      incompleteTail: false,
    };
  }

  const lastBoundary = params.buffer.lastIndexOf(LF);
  if (lastBoundary >= parseStart) {
    return {
      cursorBytes: params.cursorBytes + lastBoundary + 1,
      skipLine: false,
      reports: indexReportLines(params.sessionKey, params.buffer, parseStart, lastBoundary + 1),
      incompleteTail: false,
    };
  }
  if (parseStart > 0) {
    return {
      cursorBytes: params.cursorBytes + parseStart,
      skipLine: false,
      reports: 0,
      incompleteTail: false,
    };
  }
  return {
    cursorBytes: params.cursorBytes + params.buffer.length,
    skipLine: true,
    reports: 0,
    incompleteTail: false,
  };
}

function repairReportCandidateSlice(
  candidate: CompactionReportRepairCandidate,
  transcriptPath: string,
): CompactionReportRepairSliceResult {
  const fd = openSync(transcriptPath, "r");
  try {
    const snapshot = fileSnapshot(fstatSync(fd, { bigint: true }));
    const savedCursor = Math.max(0, Math.floor(candidate.reportCursorBytes ?? 0));
    const savedPath = requiredText(candidate.reportTranscriptPath);
    const identityMatches =
      savedPath !== null &&
      path.resolve(savedPath) === transcriptPath &&
      requiredText(candidate.reportFileDev) === snapshot.dev &&
      requiredText(candidate.reportFileIno) === snapshot.ino &&
      savedCursor <= snapshot.size;
    const hadSavedIdentity =
      savedPath !== null &&
      requiredText(candidate.reportFileDev) !== null &&
      requiredText(candidate.reportFileIno) !== null;
    if (!identityMatches && hadSavedIdentity) {
      getEasyDb()
        .prepare("DELETE FROM compaction_reports WHERE sessionKey = ?")
        .run(candidate.sessionKey);
    }
    const cursorBytes = identityMatches ? savedCursor : 0;
    const skipLine = identityMatches && candidate.reportSkipLine === 1;
    const bytesRead = Math.min(
      COMPACTION_REPORT_REPAIR_CHUNK_BYTES,
      Math.max(0, snapshot.size - cursorBytes),
    );
    const buffer = Buffer.allocUnsafe(bytesRead);
    if (bytesRead > 0) readExactChunk(fd, buffer, cursorBytes);
    assertStableFile(fd, transcriptPath, snapshot);

    const outcome = scanBoundedReportChunk({
      sessionKey: candidate.sessionKey,
      buffer,
      cursorBytes,
      skipLine,
      atEnd: cursorBytes + bytesRead >= snapshot.size,
    });
    const state = outcome.incompleteTail
      ? "waiting_tail"
      : outcome.cursorBytes >= snapshot.size
        ? "ready"
        : "indexing";
    writeReportRepairProgress({
      candidate,
      transcriptPath,
      snapshot,
      state,
      cursorBytes: outcome.cursorBytes,
      skipLine: outcome.skipLine,
    });
    return {
      status: state === "ready" ? "ready" : "indexing",
      sessionKey: candidate.sessionKey,
      cursorBytes: outcome.cursorBytes,
      bytesRead,
      reports: outcome.reports,
    };
  } finally {
    closeSync(fd);
  }
}

function advanceReportRepairSweepCursorIfNext(sessionKey: string): void {
  try {
    const cursor = readReportRepairSweepCursor();
    if (nextSweepReportRepairCandidate(cursor)?.sessionKey === sessionKey) {
      writeReportRepairSweepCursor(sessionKey);
    }
  } catch {
    // A later slice repeats this cheap point in the sweep.
  }
}

type ReportPruneStateRow = {
  reportState?: unknown;
  reportPruneSessionId?: unknown;
  reportPruneThroughRowId?: unknown;
  currentSessionId?: unknown;
  currentProof?: unknown;
};

function selectReportPruneSessionKey(db: DatabaseSync): string | null {
  const durable = db
    .prepare(
      `SELECT sl.sessionKey
         FROM session_locator_state sl
         LEFT JOIN session_index si ON si.sessionKey = sl.sessionKey
        WHERE sl.reportPruneSessionId IS NOT NULL
          AND (
            sl.reportState = 'pruning'
            OR (
              sl.reportState = 'pruned'
              AND (
                si.sessionKey IS NULL
                OR sl.reportPruneSessionId <> si.sessionId
                OR NOT EXISTS (
                  SELECT 1
                    FROM trash_index ti
                   WHERE ti.entityType = 'chat'
                     AND ti.entityKey = si.sessionKey
                     AND ti.snapshotVersion = 1
                     AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
                )
              )
            )
          )
        ORDER BY sl.reportUpdatedAt ASC, sl.sessionKey ASC
        LIMIT 1`,
    )
    .get() as { sessionKey?: unknown } | undefined;
  const durableSessionKey = requiredText(durable?.sessionKey);
  if (durableSessionKey) return durableSessionKey;

  const proven = db
    .prepare(
      `SELECT cr.sessionKey
         FROM compaction_reports cr
         JOIN session_index si ON si.sessionKey = cr.sessionKey
         JOIN trash_index ti
           ON ti.entityType = 'chat'
          AND ti.entityKey = si.sessionKey
          AND ti.snapshotVersion = 1
          AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
         LEFT JOIN session_locator_state sl ON sl.sessionKey = cr.sessionKey
        WHERE sl.reportPruneSessionId IS NULL
           OR sl.reportPruneSessionId <> si.sessionId
           OR sl.reportState NOT IN ('pruning', 'pruned')
        ORDER BY ti.deletedAt ASC, cr.sessionKey ASC
        LIMIT 1`,
    )
    .get() as { sessionKey?: unknown } | undefined;
  return requiredText(proven?.sessionKey);
}

function resetReportRepairAfterPrune(
  db: DatabaseSync,
  sessionKey: string,
  params: { clearPruneMarker: boolean },
): void {
  db.prepare(
    `UPDATE session_locator_state
        SET reportState = 'unindexed',
            reportCursorBytes = 0,
            reportFileDev = NULL,
            reportFileIno = NULL,
            reportSkipLine = 0,
            reportUpdatedAt = ?,
            reportAttempts = 0,
            reportLastError = NULL,
            reportPruneSessionId = CASE WHEN ? = 1 THEN NULL ELSE reportPruneSessionId END,
            reportPruneThroughRowId = CASE WHEN ? = 1 THEN NULL ELSE reportPruneThroughRowId END
      WHERE sessionKey = ?`,
  ).run(
    new Date().toISOString(),
    params.clearPruneMarker ? 1 : 0,
    params.clearPruneMarker ? 1 : 0,
    sessionKey,
  );
}

function pruneOneTrashedSessionReportBatch(): CompactionReportRepairSliceResult | null {
  let db: DatabaseSync | null = null;
  try {
    db = getEasyDb();
    db.exec("SAVEPOINT prune_trashed_compaction_reports");
    try {
      const sessionKey = selectReportPruneSessionKey(db);
      if (!sessionKey) {
        db.exec("RELEASE SAVEPOINT prune_trashed_compaction_reports");
        return null;
      }
      const state = db
        .prepare(
          `SELECT sl.reportState, sl.reportPruneSessionId, sl.reportPruneThroughRowId,
                  si.sessionId AS currentSessionId,
                  EXISTS (
                    SELECT 1
                      FROM trash_index ti
                     WHERE ti.entityType = 'chat'
                       AND ti.entityKey = si.sessionKey
                       AND ti.snapshotVersion = 1
                       AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
                  ) AS currentProof
             FROM (SELECT ? AS sessionKey) candidate
             LEFT JOIN session_locator_state sl ON sl.sessionKey = candidate.sessionKey
             LEFT JOIN session_index si ON si.sessionKey = candidate.sessionKey`,
        )
        .get(sessionKey) as ReportPruneStateRow | undefined;
      const currentSessionId = requiredText(state?.currentSessionId);
      const hasCurrentProof = state?.currentProof === 1;
      let pruneSessionId = requiredText(state?.reportPruneSessionId);
      let reportState = requiredText(state?.reportState);
      let pruneThroughRowId =
        typeof state?.reportPruneThroughRowId === "number" &&
        Number.isSafeInteger(state.reportPruneThroughRowId) &&
        state.reportPruneThroughRowId >= 0
          ? state.reportPruneThroughRowId
          : null;

      if (hasCurrentProof && currentSessionId) {
        if (
          pruneSessionId !== currentSessionId ||
          (reportState !== "pruning" && reportState !== "pruned")
        ) {
          const cutoff = db
            .prepare(
              "SELECT COALESCE(MAX(rowid), 0) AS rowId FROM compaction_reports WHERE sessionKey = ?",
            )
            .get(sessionKey) as { rowId?: unknown } | undefined;
          pruneThroughRowId =
            typeof cutoff?.rowId === "number" && Number.isSafeInteger(cutoff.rowId)
              ? cutoff.rowId
              : 0;
          db.prepare(
            `INSERT INTO session_locator_state
               (sessionKey, reportState, reportCursorBytes, reportFileDev, reportFileIno,
                reportSkipLine, reportUpdatedAt, reportAttempts, reportLastError,
                reportPruneSessionId, reportPruneThroughRowId)
             VALUES (?, 'pruning', 0, NULL, NULL, 0, ?, 0, NULL, ?, ?)
             ON CONFLICT(sessionKey) DO UPDATE SET
               reportState = 'pruning',
               reportCursorBytes = 0,
               reportFileDev = NULL,
               reportFileIno = NULL,
               reportSkipLine = 0,
               reportUpdatedAt = excluded.reportUpdatedAt,
               reportAttempts = 0,
               reportLastError = NULL,
               reportPruneSessionId = excluded.reportPruneSessionId,
               reportPruneThroughRowId = excluded.reportPruneThroughRowId`,
          ).run(sessionKey, new Date().toISOString(), currentSessionId, pruneThroughRowId);
          pruneSessionId = currentSessionId;
          reportState = "pruning";
        } else if (reportState === "pruned") {
          db.exec("RELEASE SAVEPOINT prune_trashed_compaction_reports");
          return null;
        }
      }

      if (!pruneSessionId || (reportState !== "pruning" && reportState !== "pruned")) {
        db.exec("RELEASE SAVEPOINT prune_trashed_compaction_reports");
        return null;
      }

      if (reportState === "pruned") {
        resetReportRepairAfterPrune(db, sessionKey, { clearPruneMarker: !currentSessionId });
        db.exec("RELEASE SAVEPOINT prune_trashed_compaction_reports");
        return {
          status: currentSessionId ? "indexing" : "ready",
          sessionKey,
          cursorBytes: 0,
          bytesRead: 0,
          reports: 0,
        };
      }

      const cutoff = pruneThroughRowId ?? 0;
      db.prepare(
        `DELETE FROM compaction_reports
          WHERE rowid IN (
            SELECT rowid
              FROM compaction_reports
             WHERE sessionKey = ? AND rowid <= ?
             ORDER BY rowid ASC
             LIMIT ?
          )`,
      ).run(sessionKey, cutoff, REPORT_PRUNE_BATCH_SIZE);
      const remaining = db
        .prepare(
          "SELECT 1 FROM compaction_reports WHERE sessionKey = ? AND rowid <= ? LIMIT 1",
        )
        .get(sessionKey, cutoff);
      if (remaining) {
        db.prepare(
          "UPDATE session_locator_state SET reportUpdatedAt = ? WHERE sessionKey = ?",
        ).run(new Date().toISOString(), sessionKey);
        db.exec("RELEASE SAVEPOINT prune_trashed_compaction_reports");
        return {
          status: "indexing",
          sessionKey,
          cursorBytes: 0,
          bytesRead: 0,
          reports: 0,
        };
      }

      if (hasCurrentProof && currentSessionId === pruneSessionId) {
        db.prepare(
          `UPDATE session_locator_state
              SET reportState = 'pruned', reportUpdatedAt = ?
            WHERE sessionKey = ?`,
        ).run(new Date().toISOString(), sessionKey);
      } else {
        resetReportRepairAfterPrune(db, sessionKey, { clearPruneMarker: !currentSessionId });
      }
      db.exec("RELEASE SAVEPOINT prune_trashed_compaction_reports");
      return {
        status: hasCurrentProof || !currentSessionId ? "ready" : "indexing",
        sessionKey,
        cursorBytes: 0,
        bytesRead: 0,
        reports: 0,
      };
    } catch (error) {
      try {
        db.exec("ROLLBACK TO SAVEPOINT prune_trashed_compaction_reports");
        db.exec("RELEASE SAVEPOINT prune_trashed_compaction_reports");
      } catch {
        // Preserve the original bounded-prune failure.
      }
      throw error;
    }
  } catch {
    return null;
  }
}

/** Process one bounded report-index repair slice for the shared slow worker. */
export function runSessionCompactionReportRepairSlice(): CompactionReportRepairSliceResult {
  const pruned = pruneOneTrashedSessionReportBatch();
  if (pruned) return pruned;
  const selection = selectReportRepairCandidate();
  if (!selection) return { status: "idle" };
  const { candidate } = selection;
  if (sessionReportsAreTrashed(candidate.sessionKey)) {
    return {
      status: "ready",
      sessionKey: candidate.sessionKey,
      cursorBytes: 0,
      bytesRead: 0,
      reports: 0,
    };
  }
  const transcriptPath = resolveReportRepairTranscriptPath(candidate);
  if (!transcriptPath) {
    const reason = markReportRepairFailed(candidate, null, new Error("report_transcript_missing"));
    if (selection.source === "sweep") advanceReportRepairSweepCursorIfNext(candidate.sessionKey);
    return { status: "failed", sessionKey: candidate.sessionKey, reason };
  }

  try {
    const result = repairReportCandidateSlice(candidate, transcriptPath);
    if (result.status === "ready") advanceReportRepairSweepCursorIfNext(candidate.sessionKey);
    return result;
  } catch (error) {
    const reason = markReportRepairFailed(candidate, transcriptPath, error);
    if (selection.source === "sweep") advanceReportRepairSweepCursorIfNext(candidate.sessionKey);
    return { status: "failed", sessionKey: candidate.sessionKey, reason };
  }
}

export const runSessionCompactionReportRepairSliceForTests = runSessionCompactionReportRepairSlice;

function invalidateTrackedSessionReportsBestEffort(transcriptPathValue: string): void {
  const transcriptPath = path.resolve(transcriptPathValue);
  const sessionKey = SESSION_KEYS_BY_TRANSCRIPT.get(transcriptPath);
  if (!sessionKey) return;
  PENDING_REPORT_REPAIRS.delete(sessionKey);
  PENDING_REPORT_REPAIRS.set(sessionKey, { transcriptPath, resetFromZero: true });
  trimPendingReportRepairs();
  let db: DatabaseSync | null = null;
  try {
    db = getEasyDb();
    db.exec("SAVEPOINT invalidate_tracked_compaction_reports");
    db.prepare("DELETE FROM compaction_reports WHERE sessionKey = ?").run(sessionKey);
    db.prepare(
      `INSERT INTO session_locator_state
         (sessionKey, reportState, reportCursorBytes, reportFileDev, reportFileIno,
          reportSkipLine, reportTranscriptPath, reportUpdatedAt, reportAttempts, reportLastError)
       VALUES (?, 'unindexed', 0, NULL, NULL, 0, ?, ?, 0, NULL)
       ON CONFLICT(sessionKey) DO UPDATE SET
         reportState = CASE
           WHEN session_locator_state.reportPruneSessionId IS NOT NULL
            AND session_locator_state.reportState IN ('pruning', 'pruned')
           THEN session_locator_state.reportState
           ELSE 'unindexed'
         END,
         reportCursorBytes = 0,
         reportFileDev = NULL,
         reportFileIno = NULL,
         reportSkipLine = 0,
         reportTranscriptPath = excluded.reportTranscriptPath,
         reportUpdatedAt = excluded.reportUpdatedAt,
         reportAttempts = 0,
         reportLastError = NULL`,
    ).run(sessionKey, transcriptPath, new Date().toISOString());
    db.exec("RELEASE SAVEPOINT invalidate_tracked_compaction_reports");
  } catch {
    try {
      db?.exec("ROLLBACK TO SAVEPOINT invalidate_tracked_compaction_reports");
      db?.exec("RELEASE SAVEPOINT invalidate_tracked_compaction_reports");
    } catch {
      // The database may be unavailable. The in-process zero-cursor hint remains queued.
    }
  }
}

onSessionTranscriptMutation((mutation) => {
  if (mutation.kind !== "append") invalidateTrackedSessionReportsBestEffort(mutation.path);
});

export function resetCompactionReportsStoreForTest(): void {
  SESSION_KEYS_BY_TRANSCRIPT.clear();
  PENDING_REPORT_REPAIRS.clear();
}
