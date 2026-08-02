import { closeSync, fstatSync, openSync, readSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getEasyDb } from "../easy-db/database.js";
import { onSessionTranscriptMutation } from "../sessions/transcript-mutations.js";

export const COMPACTION_REPORT_CUSTOM_TYPE = "openclaw.compaction_report";
export const COMPACTION_REPORT_REPAIR_CHUNK_BYTES = 256 * 1024;
export const COMPACTION_REPORT_DEDUPE_TAIL_BYTES = 4 * 1024 * 1024;

const MAX_SESSION_REPORTS = 1_000;
const DEFAULT_REPORT_PAGE_SIZE = 50;
const MAX_REPORT_PAGE_SIZE = 200;
const MAX_TRACKED_TRANSCRIPTS = 1_024;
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

const SESSION_KEYS_BY_TRANSCRIPT = new Map<string, string>();

function requiredText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized ? normalized : null;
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
  const operationId = requiredText(record.operationId);
  const compactionEntryId = requiredText(record.compactionEntryId);
  const report = typeof record.report === "string" && record.report.trim() ? record.report : null;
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
  const firstEntryId = requiredText(range.firstEntryId);
  const lastEntryId = requiredText(range.lastEntryId);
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

  return {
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
  getEasyDb()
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
        `SELECT ${reportColumns()} FROM compaction_reports WHERE sessionKey = ? AND operationId = ?`,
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
              WHERE createdAt < ?
                 OR (createdAt = ? AND sessionKey > ?)
                 OR (createdAt = ? AND sessionKey = ? AND operationId > ?)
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

function emitBufferLine(line: Buffer, emit: (value: unknown) => void): void {
  let end = line.length;
  if (end > 0 && line[end - 1] === CR) end -= 1;
  if (end === 0) return;
  try {
    emit(JSON.parse(line.toString("utf8", 0, end)) as unknown);
  } catch {
    // Transcript readers skip malformed rows and continue with the next complete line.
  }
}

function streamStableTranscript(transcriptPath: string, emit: (value: unknown) => void): void {
  const fd = openSync(transcriptPath, "r");
  try {
    const snapshot = fileSnapshot(fstatSync(fd, { bigint: true }));
    const chunk = Buffer.allocUnsafe(COMPACTION_REPORT_REPAIR_CHUNK_BYTES);
    let filePosition = 0;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    while (filePosition < snapshot.size) {
      const wanted = Math.min(chunk.length, snapshot.size - filePosition);
      const bytesRead = readSync(fd, chunk, 0, wanted, filePosition);
      if (bytesRead <= 0) throw new Error("transcript_ended_during_report_scan");
      let segmentStart = 0;
      for (let index = 0; index < bytesRead; index += 1) {
        if (chunk[index] !== LF) continue;
        const segment = chunk.subarray(segmentStart, index);
        if (lineParts.length === 0) {
          emitBufferLine(segment, emit);
        } else {
          lineParts.push(segment);
          emitBufferLine(Buffer.concat(lineParts, lineBytes + segment.length), emit);
          lineParts = [];
          lineBytes = 0;
        }
        segmentStart = index + 1;
      }
      if (segmentStart < bytesRead) {
        const remainder = Buffer.from(chunk.subarray(segmentStart, bytesRead));
        lineParts.push(remainder);
        lineBytes += remainder.length;
      }
      filePosition += bytesRead;
    }
    if (lineParts.length > 0) emitBufferLine(Buffer.concat(lineParts, lineBytes), emit);
    assertStableFile(fd, transcriptPath, snapshot);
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
    streamStableTranscript(transcriptPath, (entry) => {
      const report = parseReportEntry(sessionKey, entry);
      if (report) stageReport(db, report);
    });

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM compaction_reports WHERE sessionKey = ?").run(sessionKey);
      db.prepare(
        `INSERT INTO compaction_reports (${reportColumns()})
         SELECT ?, operationId, reportEntryId, compactionEntryId,
                firstEntryId, lastEntryId, firstTurnNo, lastTurnNo,
                fromTs, toTs, report, createdAt
           FROM temp.compaction_reports_repair_stage`,
      ).run(sessionKey);
      db.exec("COMMIT");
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

function deleteTrackedSessionReportsBestEffort(transcriptPathValue: string): void {
  const sessionKey = SESSION_KEYS_BY_TRANSCRIPT.get(path.resolve(transcriptPathValue));
  if (!sessionKey) return;
  try {
    getEasyDb().prepare("DELETE FROM compaction_reports WHERE sessionKey = ?").run(sessionKey);
  } catch {
    // Invalidation is best effort; a later per-session repair converges from JSONL.
  }
}

onSessionTranscriptMutation((mutation) => {
  if (mutation.kind !== "append") deleteTrackedSessionReportsBestEffort(mutation.path);
});

export function resetCompactionReportsStoreForTest(): void {
  SESSION_KEYS_BY_TRANSCRIPT.clear();
}
