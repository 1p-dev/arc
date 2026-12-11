import { closeSync, readSync } from "node:fs";
import path from "node:path";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { redactRunNoticeUrlInText } from "../run-notice/redact.js";
import { openTranscriptSync } from "../sessions/transcript-file.js";

export const COMPACTION_REPORT_MAX_REPORT_UTF8_BYTES = 240 * 1024;
export const COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES = 4 * 1024;

const MAX_SESSION_REPORTS = 1_000;
const DEFAULT_REPORT_PAGE_SIZE = 50;
const MAX_REPORT_PAGE_SIZE = 200;
const REPORT_REPAIR_FAILED_RETRY_MS = 5 * 60 * 1000;
const REPORT_REPAIR_SWEEP_CURSOR_META_KEY = "compaction_report_repair_sweep_cursor";
// One background slice reads at most this many live sessions. The sweep used
// to walk EVERY live session per slice once the install had converged (the
// candidate query returned nothing and reset its cursor), which on a 6,900
// session tenant is a 2.4 to 3.6 s synchronous read of a cold 1p.db at every
// boot, and 50 ms warm on every idle tick after it. A page bounds the slice;
// the lap still visits every session, one page per slice.
const REPORT_SWEEP_PAGE_ROWS = 256;
export const REPORT_SWEEP_PAGE_ROWS_FOR_TESTS = REPORT_SWEEP_PAGE_ROWS;
// A finished lap rests before the next one starts. Sessions converge once and
// later compactions arrive through the write-through upsert, so a new lap only
// finds sessions created since the last one (and failed retries, which wait
// five minutes anyway). Without the rest, the pick after a lap ended started
// the next lap at once, every page of it counted as work, and the background
// loop never left its 1 s cadence: on mai (10k sessions) that was a page read
// every second for ever. The one in-process writer that hands a session back
// to the sweep (the prune slice below) ends the rest early.
const REPORT_SWEEP_LAP_REST_MS = 15 * 60 * 1000;
export const REPORT_SWEEP_LAP_REST_MS_FOR_TESTS = REPORT_SWEEP_LAP_REST_MS;
const REPORT_REPAIR_SWEEP_REST_META_KEY = "compaction_report_repair_sweep_rest_until";
// Bounds mirror the catalog's header lookup (chat-history-index.ts): the caller
// is one catalog page, so these ceilings are headroom, not a working limit.
const MAX_REPORT_REV_KEY_LOOKUP = 4096;
const REPORT_REV_QUERY_CHUNK = 256;
const REPORT_REV_WARN_INTERVAL_MS = 5 * 60 * 1000;

type SqlValue = string | number | null;

type ReportRevRow = {
  sessionKey: string;
  total: number | null;
  newest: string | null;
  lastOperationId: string | null;
};

export const COMPACTION_STARTED_BY_VALUES = ["operator", "agent", "trigger", "idle", "overflow"] as const;

/** What started a compaction, persisted on `compaction_reports.startedBy`. */
export type CompactionStartedBy = (typeof COMPACTION_STARTED_BY_VALUES)[number];

export function isCompactionStartedBy(value: unknown): value is CompactionStartedBy {
  return typeof value === "string" && (COMPACTION_STARTED_BY_VALUES as readonly string[]).includes(value);
}

export type CompactionReportCoveredRange = {
  firstEntryId: string | null;
  lastEntryId: string | null;
  firstTurnNo: number | null;
  lastTurnNo: number | null;
  fromTs: number | null;
  toTs: number | null;
};

export type CompactionReportData = {
  operationId: string;
  compactionEntryId: string;
  coveredRange: CompactionReportCoveredRange;
  report: string;
  startedBy?: CompactionStartedBy;
};

export type CompactionReportRecord = CompactionReportData & {
  sessionKey: string;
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

export type CompactionReportRepairSliceResult =
  | { status: "idle" }
  /** One page of the sweep held nothing to repair; the cursor moved past it. */
  | { status: "scanned"; through: string }
  | { status: "ready"; sessionKey: string; bytesRead: number; reports: number }
  | { status: "failed"; sessionKey: string; reason: string };

export type CompactionReportPruneSliceResult =
  | { status: "idle" }
  | { status: "pruned"; sessionKey: string; pruned: number }
  | { status: "failed"; sessionKey: string; reason: string };

type CompactionReportRow = {
  sessionKey: unknown;
  operationId: unknown;
  compactionEntryId: unknown;
  firstEntryId: unknown;
  lastEntryId: unknown;
  firstTurnNo: unknown;
  lastTurnNo: unknown;
  fromTs: unknown;
  toTs: unknown;
  report: unknown;
  createdAt: unknown;
  startedBy?: unknown;
};

type ReportCursor = {
  version: 1;
  createdAt: string;
  sessionKey: string;
  operationId: string;
};

function requiredText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  return normalized ? normalized : null;
}

function requiredBoundedText(value: unknown, maxUtf8Bytes: number): string | null {
  const text = requiredText(value);
  return text && Buffer.byteLength(text, "utf8") <= maxUtf8Bytes ? text : null;
}

function nullableEpochMs(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function nullableTurnNo(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isoTimestamp(value: unknown): string | null {
  const timestamp = requiredText(value);
  return timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : null;
}

function reportColumns(): string {
  return `sessionKey, operationId, compactionEntryId,
          firstEntryId, lastEntryId, firstTurnNo, lastTurnNo,
          fromTs, toTs, report, createdAt, startedBy`;
}

/**
 * Hide a report that belongs to a chat in Trash, or to one whose permanent
 * removal has seeded a prune.
 *
 * The Trash half alone is not enough, and the gap was the whole bug: it is
 * anchored to a LIVE trash_index row, which is precisely what permanent
 * deletion removes. So a report was correctly hidden while its chat sat in the
 * bin and became visible again the moment the chat was deleted for good --
 * including through the instance-wide `chat.reports.list` page.
 *
 * The prune half closes that. Deletion seeds `reportState = 'pruning'` with the
 * highest report rowid that existed at the time (see plugin report-prune.ts),
 * so this hides exactly the rows that deletion covered. Rows written after the
 * seed sit above the cursor and stay visible, which is what lets a session that
 * comes back rebuild its reports without this predicate swallowing them.
 */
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
               AND sl.reportState = 'pruning'
               AND compaction_reports.rowid <= COALESCE(sl.reportPruneThroughRowId, 0)
          )`;
}

function reportSqlValues(record: CompactionReportRecord): SqlValue[] {
  return [
    record.sessionKey,
    record.operationId,
    record.compactionEntryId,
    record.coveredRange.firstEntryId,
    record.coveredRange.lastEntryId,
    record.coveredRange.firstTurnNo,
    record.coveredRange.lastTurnNo,
    record.coveredRange.fromTs,
    record.coveredRange.toTs,
    record.report,
    record.createdAt,
    record.startedBy ?? null,
  ];
}

function parseReportRow(row: CompactionReportRow): CompactionReportRecord | null {
  const sessionKey = requiredText(row.sessionKey);
  const operationId = requiredBoundedText(row.operationId, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES);
  const compactionEntryId = requiredBoundedText(row.compactionEntryId, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES);
  const report =
    typeof row.report === "string" &&
    row.report.trim() &&
    Buffer.byteLength(row.report, "utf8") <= COMPACTION_REPORT_MAX_REPORT_UTF8_BYTES
      ? row.report
      : null;
  const createdAt = isoTimestamp(row.createdAt);
  if (!sessionKey || !operationId || !compactionEntryId || report === null || !createdAt) {
    return null;
  }
  const startedBy = isCompactionStartedBy(row.startedBy) ? row.startedBy : undefined;
  return {
    sessionKey,
    operationId,
    compactionEntryId,
    report,
    createdAt,
    ...(startedBy ? { startedBy } : {}),
    coveredRange: {
      firstEntryId: requiredBoundedText(row.firstEntryId, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES),
      lastEntryId: requiredBoundedText(row.lastEntryId, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES),
      firstTurnNo: nullableTurnNo(row.firstTurnNo),
      lastTurnNo: nullableTurnNo(row.lastTurnNo),
      fromTs: nullableEpochMs(row.fromTs),
      toTs: nullableEpochMs(row.toTs),
    },
  };
}

function normalizeRecord(record: CompactionReportRecord): CompactionReportRecord {
  const parsed = parseReportRow({
    sessionKey: record.sessionKey,
    operationId: record.operationId,
    compactionEntryId: record.compactionEntryId,
    firstEntryId: record.coveredRange.firstEntryId,
    lastEntryId: record.coveredRange.lastEntryId,
    firstTurnNo: record.coveredRange.firstTurnNo,
    lastTurnNo: record.coveredRange.lastTurnNo,
    fromTs: record.coveredRange.fromTs,
    toTs: record.coveredRange.toTs,
    report: redactRunNoticeUrlInText(record.report),
    createdAt: record.createdAt,
    startedBy: record.startedBy,
  });
  if (!parsed) {
    throw new Error("invalid_compaction_report_record");
  }
  return parsed;
}

/** Write (or overwrite) one report row keyed by (sessionKey, operationId). */
export function upsertCompactionReport(recordValue: CompactionReportRecord): void {
  const record = normalizeRecord(recordValue);
  getPlayerOneDb()
    .prepare(
      `INSERT INTO compaction_reports (${reportColumns()})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sessionKey, operationId) DO UPDATE SET
         compactionEntryId = excluded.compactionEntryId,
         firstEntryId = excluded.firstEntryId,
         lastEntryId = excluded.lastEntryId,
         firstTurnNo = excluded.firstTurnNo,
         lastTurnNo = excluded.lastTurnNo,
         fromTs = excluded.fromTs,
         toTs = excluded.toTs,
         report = excluded.report,
         createdAt = excluded.createdAt,
         startedBy = COALESCE(excluded.startedBy, compaction_reports.startedBy)`,
    )
    .run(...reportSqlValues(record));
}

function extractCoveredRange(details: Record<string, unknown> | null): CompactionReportCoveredRange {
  const rangeValue =
    details?.coveredRange && typeof details.coveredRange === "object" && !Array.isArray(details.coveredRange)
      ? (details.coveredRange as Record<string, unknown>)
      : null;
  if (!rangeValue) {
    return {
      firstEntryId: null,
      lastEntryId: null,
      firstTurnNo: null,
      lastTurnNo: null,
      fromTs: null,
      toTs: null,
    };
  }
  return {
    firstEntryId: requiredBoundedText(rangeValue.firstEntryId, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES),
    lastEntryId: requiredBoundedText(rangeValue.lastEntryId, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES),
    firstTurnNo: nullableTurnNo(rangeValue.firstTurnNo),
    lastTurnNo: nullableTurnNo(rangeValue.lastTurnNo),
    fromTs: nullableEpochMs(rangeValue.fromTs),
    toTs: nullableEpochMs(rangeValue.toTs),
  };
}

/**
 * Parse one native Pi `type:"compaction"` transcript entry into a report row.
 * operationId comes from `details.operationId` when the compactor stamped
 * it, else falls back to the compaction entry's own id (so a detail-less,
 * future-generation compaction is still listable). Covered-range fields are
 * all nullable -- a detail-less compaction yields a row with a null range.
 * Returns null for anything that isn't a reportable compaction entry
 * (wrong type, missing id/timestamp, or no summary text yet).
 */
export function parseCompactionReportEntry(
  sessionKeyValue: string,
  entryValue: unknown,
  options?: { startedBy?: CompactionStartedBy },
): CompactionReportRecord | null {
  const sessionKey = requiredText(sessionKeyValue);
  if (!sessionKey || !entryValue || typeof entryValue !== "object" || Array.isArray(entryValue)) {
    return null;
  }
  const entry = entryValue as Record<string, unknown>;
  if (entry.type !== "compaction") {
    return null;
  }
  const compactionEntryId = requiredBoundedText(entry.id, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES);
  const createdAt = isoTimestamp(entry.timestamp);
  const redactedSummary = typeof entry.summary === "string" ? redactRunNoticeUrlInText(entry.summary) : entry.summary;
  const report = requiredBoundedText(redactedSummary, COMPACTION_REPORT_MAX_REPORT_UTF8_BYTES);
  if (!compactionEntryId || !createdAt || !report) {
    return null;
  }

  const details =
    entry.details && typeof entry.details === "object" && !Array.isArray(entry.details)
      ? (entry.details as Record<string, unknown>)
      : null;
  const operationId =
    requiredBoundedText(details?.operationId, COMPACTION_REPORT_MAX_IDENTIFIER_UTF8_BYTES) ?? compactionEntryId;
  const startedBy = options?.startedBy ?? (isCompactionStartedBy(details?.startedBy) ? details.startedBy : undefined);

  return {
    sessionKey,
    operationId,
    compactionEntryId,
    coveredRange: extractCoveredRange(details),
    report,
    createdAt,
    ...(startedBy ? { startedBy } : {}),
  };
}

/** Fail-open write-through: parse and upsert one native compaction entry.
 *  Never throws; returns whether a row was written. No events are emitted --
 *  this is a disposable derived cache, not a source of truth. */
export function upsertCompactionReportFromEntry(
  sessionKeyValue: string,
  entryValue: unknown,
  options?: { startedBy?: CompactionStartedBy },
): boolean {
  try {
    const record = parseCompactionReportEntry(sessionKeyValue, entryValue, options);
    if (!record) {
      return false;
    }
    upsertCompactionReport(record);
    return true;
  } catch {
    return false;
  }
}

export function getCompactionReport(sessionKeyValue: string, operationIdValue: string): CompactionReportRecord | null {
  const sessionKey = requiredText(sessionKeyValue);
  const operationId = requiredText(operationIdValue);
  if (!sessionKey || !operationId) {
    return null;
  }
  try {
    const row = getPlayerOneDb()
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
  if (!sessionKey) {
    return [];
  }
  try {
    const rows = getPlayerOneDb()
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

/**
 * A cheap per-session revision of the VISIBLE report set, so a consumer can tell
 * "nothing to re-read" without asking for the reports themselves.
 *
 * Reports have no revision of their own, so the search indexer used to re-read
 * every session's reports on every hourly delta pass — one HTTP round trip per
 * session per hour, whether or not anything had changed. On a tenant with 6,317
 * sessions that was ~20 minutes of synchronous runtime main-thread work every
 * hour (see #518). The catalog already does a bulk header lookup to build `rev`;
 * this rides along the same way so the consumer gets the answer for free.
 *
 * The revision covers the same visible set `listSessionCompactionReports` returns
 * (trashed and pruned rows excluded), and moves when a report is added, removed,
 * trashed, pruned, or re-written with a new `createdAt` — which the upsert always
 * stamps. It deliberately does NOT hash report bodies: that would read every
 * report's text and cost the very scan this exists to avoid. A body rewritten
 * with a byte-identical `createdAt` therefore rides until the next full sweep,
 * which re-reads reports unconditionally. Reports are declared eventually
 * consistent, and that is the window.
 */
export function getReportRevsBySessionKeys(sessionKeys: readonly string[]): Map<string, string> {
  const deduplicated: string[] = [];
  const seen = new Set<string>();
  for (const value of sessionKeys) {
    const sessionKey = value.trim();
    if (!sessionKey || seen.has(sessionKey)) {
      continue;
    }
    seen.add(sessionKey);
    deduplicated.push(sessionKey);
    if (deduplicated.length >= MAX_REPORT_REV_KEY_LOOKUP) {
      break;
    }
  }
  const revs = new Map<string, string>();
  if (deduplicated.length === 0) {
    return revs;
  }

  try {
    const db = getPlayerOneDb();
    for (let offset = 0; offset < deduplicated.length; offset += REPORT_REV_QUERY_CHUNK) {
      const chunk = deduplicated.slice(offset, offset + REPORT_REV_QUERY_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT sessionKey,
                  COUNT(*) AS total,
                  MAX(createdAt) AS newest,
                  MAX(operationId) AS lastOperationId
             FROM compaction_reports
            WHERE sessionKey IN (${placeholders})
              AND ${reportIsNotTrashedPredicate()}
            GROUP BY sessionKey`,
        )
        .all(...chunk) as ReportRevRow[];
      for (const row of rows) {
        const sessionKey = requiredText(row.sessionKey);
        if (!sessionKey) {
          continue;
        }
        revs.set(sessionKey, formatReportRev(row));
      }
    }
  } catch (error) {
    // A reader that cannot compute revisions must never take the catalog down
    // with it -- the catalog is the entry point for the whole sweep. Returning
    // nothing degrades every session to EMPTY_REPORT_REV, which a consumer that
    // stored a real revision reads as "changed", so the sweep falls back to
    // fetching reports per session: exactly the behavior that existed before
    // this optimization. Slower, never wrong, and never a lost report.
    warnReportRevLookupFailed(error);
    return new Map();
  }
  return revs;
}

let reportRevWarnAt = 0;

/**
 * One line per five minutes. This runs once per catalog page, so an unlogged
 * failure is invisible and a logged one un-throttled would be a flood -- and a
 * log flood on a runtime whose event loop is already the scarce resource is its
 * own outage.
 */
function warnReportRevLookupFailed(error: unknown): void {
  const now = Date.now();
  if (now - reportRevWarnAt < REPORT_REV_WARN_INTERVAL_MS) {
    return;
  }
  reportRevWarnAt = now;
  console.warn(
    `[compaction-reports] report revision lookup failed; the session catalog is serving ` +
      `"${EMPTY_REPORT_REV}" and consumers will re-read reports per session until it recovers: ` +
      (error instanceof Error ? error.message : String(error)),
  );
}

/** The revision of a session with no visible reports. Stable, so it compares equal. */
export const EMPTY_REPORT_REV = "0";

function formatReportRev(row: ReportRevRow): string {
  const total = row.total ?? 0;
  if (!Number.isFinite(total) || total <= 0) {
    return EMPTY_REPORT_REV;
  }
  return `${total}:${requiredText(row.newest) ?? ""}:${requiredText(row.lastOperationId) ?? ""}`;
}

function normalizePageLimit(limit: number | undefined): number {
  if (!Number.isSafeInteger(limit) || (limit ?? 0) < 1) {
    return DEFAULT_REPORT_PAGE_SIZE;
  }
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
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<ReportCursor>;
    const createdAt = isoTimestamp(parsed.createdAt);
    const sessionKey = requiredText(parsed.sessionKey);
    const operationId = requiredText(parsed.operationId);
    if (parsed.version !== 1 || !createdAt || !sessionKey || !operationId) {
      return null;
    }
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
  if (options.cursor !== undefined && !cursor) {
    return { reports: [] };
  }
  try {
    const rows = (
      cursor
        ? getPlayerOneDb()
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
        : getPlayerOneDb()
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

/**
 * Resolve the covered-range/operation for a locator entry: exact match on
 * the range endpoints (no timestamp needed), else interior containment by
 * epoch-ms timestamp, else null. Unchanged since the pre-native-entry
 * design; still reads whatever rows are currently in compaction_reports,
 * which are now sourced from native compaction entries.
 */
export function getCoveredRangeForEntry(
  sessionKeyValue: string,
  entryIdValue: string,
  entryTs?: number,
): CompactionReportCoverage | null {
  const sessionKey = requiredText(sessionKeyValue);
  const entryId = requiredText(entryIdValue);
  if (!sessionKey || !entryId) {
    return null;
  }
  const timestamp = entryTs === undefined ? undefined : nullableEpochMs(entryTs);
  if (entryTs !== undefined && timestamp === null) {
    return null;
  }
  try {
    const row = getPlayerOneDb()
      .prepare(
        `SELECT operationId, compactionEntryId
          FROM compaction_reports
          WHERE sessionKey = ?
            AND ${reportIsNotTrashedPredicate()}
            AND (firstEntryId = ? OR lastEntryId = ?${timestamp === undefined ? "" : " OR (fromTs <= ? AND toTs >= ?)"})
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

// ---------------------------------------------------------------------------
// Repair: re-derive one session's rows from the chat-history offsets index.
// ---------------------------------------------------------------------------

type CompactionOffsetRow = { byteStart: number; byteLen: number };

/** Resolve the sessionId for a sessionKey, but only if the chat-history
 *  index currently agrees the given transcript path is the live one for
 *  that session -- otherwise the offsets we'd read belong to a different
 *  lineage and must not be trusted. */
function resolveSessionIdForReportsRepair(sessionKey: string, transcriptPath: string): string | null {
  try {
    const row = getPlayerOneDb()
      .prepare(
        `SELECT si.sessionId AS sessionId, hi.transcriptPath AS transcriptPath
           FROM session_index si
           JOIN chat_history_index hi ON hi.sessionId = si.sessionId
          WHERE si.sessionKey = ?`,
      )
      .get(sessionKey) as { sessionId?: unknown; transcriptPath?: unknown } | undefined;
    const sessionId = requiredText(row?.sessionId);
    const indexedPath = requiredText(row?.transcriptPath);
    if (!sessionId || !indexedPath) {
      return null;
    }
    return path.resolve(indexedPath) === transcriptPath ? sessionId : null;
  } catch {
    return null;
  }
}

function readCompactionOffsetRows(sessionId: string): CompactionOffsetRow[] {
  try {
    const rows = getPlayerOneDb()
      .prepare(
        `SELECT byteStart, byteLen FROM chat_history_offsets
          WHERE sessionId = ? AND kind = 'compaction'
          ORDER BY seq ASC
          LIMIT ?`,
      )
      .all(sessionId, MAX_SESSION_REPORTS) as Array<{ byteStart: unknown; byteLen: unknown }>;
    return rows.flatMap((row) => {
      const byteStart = typeof row.byteStart === "number" ? row.byteStart : null;
      const byteLen = typeof row.byteLen === "number" ? row.byteLen : null;
      return byteStart !== null && byteLen !== null && byteLen > 0 ? [{ byteStart, byteLen }] : [];
    });
  } catch {
    return [];
  }
}

/** Fill `buffer` from `position` in an open file, or throw when the file ends first. */
export function readExactAt(fd: number, buffer: Buffer, position: number): void {
  let consumed = 0;
  while (consumed < buffer.length) {
    const bytesRead = readSync(fd, buffer, consumed, buffer.length - consumed, position + consumed);
    if (bytesRead <= 0) {
      throw new Error("transcript_ended_during_bounded_report_read");
    }
    consumed += bytesRead;
  }
}

/** Read ONLY the given byte ranges -- never the whole transcript -- and
 *  parse each into a report record. */
function readCompactionRecordsFromOffsets(
  sessionKey: string,
  transcriptPath: string,
  rows: CompactionOffsetRow[],
): { records: CompactionReportRecord[]; bytesRead: number } {
  if (rows.length === 0) {
    return { records: [], bytesRead: 0 };
  }
  const fd = openTranscriptSync(transcriptPath);
  try {
    const records: CompactionReportRecord[] = [];
    let bytesRead = 0;
    for (const row of rows) {
      const buffer = Buffer.allocUnsafe(row.byteLen);
      readExactAt(fd, buffer, row.byteStart);
      bytesRead += row.byteLen;
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.toString("utf8")) as unknown;
      } catch {
        continue;
      }
      const record = parseCompactionReportEntry(sessionKey, parsed);
      if (record) {
        records.push(record);
      }
    }
    return { records, bytesRead };
  } finally {
    closeSync(fd);
  }
}

function replaceSessionCompactionReports(sessionKey: string, records: CompactionReportRecord[]): void {
  const db = getPlayerOneDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const existingRows = db
      .prepare("SELECT operationId, startedBy FROM compaction_reports WHERE sessionKey = ? AND startedBy IS NOT NULL")
      .all(sessionKey) as Array<{ operationId?: unknown; startedBy?: unknown }>;
    const existingStartedBy = new Map<string, CompactionStartedBy>();
    for (const row of existingRows) {
      const operationId = requiredText(row.operationId);
      if (operationId && isCompactionStartedBy(row.startedBy)) {
        existingStartedBy.set(operationId, row.startedBy);
      }
    }
    db.prepare("DELETE FROM compaction_reports WHERE sessionKey = ?").run(sessionKey);
    const insert = db.prepare(
      `INSERT INTO compaction_reports (${reportColumns()}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const record of records) {
      const startedBy = record.startedBy ?? existingStartedBy.get(record.operationId);
      const merged = startedBy ? { ...record, startedBy } : record;
      insert.run(...reportSqlValues(normalizeRecord(merged)));
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original repair failure.
    }
    throw error;
  }
}

function deriveSessionCompactionReports(
  sessionKey: string,
  transcriptPath: string,
): { reports: number; bytesRead: number } {
  const sessionId = resolveSessionIdForReportsRepair(sessionKey, transcriptPath);
  if (!sessionId) {
    return { reports: 0, bytesRead: 0 };
  }
  const offsetRows = readCompactionOffsetRows(sessionId);
  const { records, bytesRead } = readCompactionRecordsFromOffsets(sessionKey, transcriptPath, offsetRows);
  replaceSessionCompactionReports(sessionKey, records);
  return { reports: records.length, bytesRead };
}

/**
 * Rebuild one session's disposable report rows from the chat-history offsets
 * index: select this session's kind='compaction' rows, read ONLY those
 * lines by byteStart/byteLen (never the whole transcript), parse, and
 * replace the session's rows in one short transaction -- rows for
 * operations no longer present are dropped. compaction_reports is
 * disposable and eventually consistent, so any failure here is swallowed;
 * the next rebuild, append, or background sweep slice retries.
 */
export function repairSessionReports(sessionKeyValue: string, transcriptPathValue: string): void {
  const sessionKey = requiredText(sessionKeyValue);
  if (!sessionKey || typeof transcriptPathValue !== "string" || !transcriptPathValue.trim()) {
    return;
  }
  try {
    deriveSessionCompactionReports(sessionKey, path.resolve(transcriptPathValue));
  } catch {
    // The offsets index is authoritative; a later touch retries.
  }
}

// ---------------------------------------------------------------------------
// Background sweep: lazily converge sessions that were indexed before this
// derivation existed, or whose report-repair attempt previously failed.
// Freshly written compactions are already covered by the write-through
// upsert at index-parse time (buildFull/appendExtend); this sweep only
// exists to catch up sessions that were never re-touched since.
// ---------------------------------------------------------------------------

function readReportRepairSweepCursor(): string {
  try {
    const row = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(REPORT_REPAIR_SWEEP_CURSOR_META_KEY) as { value?: unknown } | undefined;
    return typeof row?.value === "string" ? row.value : "";
  } catch {
    return "";
  }
}

/** When a lap ended, the epoch ms before which no new lap starts; 0 if none. */
function readReportRepairSweepRestUntil(): number {
  try {
    const row = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(REPORT_REPAIR_SWEEP_REST_META_KEY) as { value?: unknown } | undefined;
    const value = typeof row?.value === "string" ? Number(row.value) : 0;
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

/** End the lap: reset the cursor and rest before the next lap. */
function endReportRepairSweepLap(): void {
  writeReportRepairSweepCursor("");
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(REPORT_REPAIR_SWEEP_REST_META_KEY, String(Date.now() + REPORT_SWEEP_LAP_REST_MS));
  } catch {
    // Without the rest the next pick starts a lap early, which is only work.
  }
}

function writeReportRepairSweepCursor(cursor: string): void {
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(REPORT_REPAIR_SWEEP_CURSOR_META_KEY, cursor);
  } catch {
    // A later slice repeats this cheap point in the sweep.
  }
}

type ReportSweepCandidate = { sessionKey: string; transcriptPath: string };

/** The next page of live session keys after the cursor: its last key, and
 *  whether it was a full page (so another page may follow). */
function readReportSweepPage(afterSessionKey: string): { lastKey: string | null; full: boolean } {
  const row = getPlayerOneDb()
    .prepare(
      `SELECT max(sessionKey) AS lastKey, count(*) AS rows
         FROM (SELECT sessionKey FROM session_index
                WHERE deletedAt IS NULL AND sessionKey > ?
                ORDER BY sessionKey ASC
                LIMIT ?)`,
    )
    .get(afterSessionKey, REPORT_SWEEP_PAGE_ROWS) as { lastKey?: unknown; rows?: unknown } | undefined;
  const lastKey = typeof row?.lastKey === "string" ? row.lastKey : null;
  const rows = typeof row?.rows === "number" ? row.rows : 0;
  return { lastKey, full: rows >= REPORT_SWEEP_PAGE_ROWS };
}

function nextReportSweepCandidate(afterSessionKey: string, throughSessionKey: string): ReportSweepCandidate | null {
  const retryFailedBefore = new Date(Date.now() - REPORT_REPAIR_FAILED_RETRY_MS).toISOString();
  const row = getPlayerOneDb()
    .prepare(
      `SELECT si.sessionKey AS sessionKey, hi.transcriptPath AS transcriptPath
         FROM session_index si
         JOIN chat_history_index hi ON hi.sessionId = si.sessionId
         LEFT JOIN session_locator_state sl ON sl.sessionKey = si.sessionKey
        WHERE si.deletedAt IS NULL
          AND si.sessionKey > ?
          AND si.sessionKey <= ?
          AND NOT EXISTS (
            SELECT 1 FROM trash_index ti
             WHERE ti.entityType = 'chat' AND ti.entityKey = si.sessionKey
               AND ti.snapshotVersion = 1
               AND json_extract(ti.snapshotJson, '$.currentSessionId') = si.sessionId
          )
          AND (sl.reportState IS NULL
               OR sl.reportState = 'unindexed'
               OR (sl.reportState = 'failed' AND sl.reportUpdatedAt <= ?))
        ORDER BY si.sessionKey ASC
        LIMIT 1`,
    )
    .get(afterSessionKey, throughSessionKey, retryFailedBefore) as
    | { sessionKey?: unknown; transcriptPath?: unknown }
    | undefined;
  const sessionKey = requiredText(row?.sessionKey);
  const transcriptPath = requiredText(row?.transcriptPath);
  return sessionKey && transcriptPath ? { sessionKey, transcriptPath } : null;
}

type ReportSweepPick = { candidate: ReportSweepCandidate } | { scannedThrough: string } | null;

/** One page of the sweep: the first session in it that needs repair, or, when
 *  the page holds none, the cursor moved past it (`scannedThrough`) so the next
 *  slice reads the next page. The lap ends, the cursor resets and the sweep
 *  rests for REPORT_SWEEP_LAP_REST_MS, when the page after the cursor is short
 *  or empty. */
function selectNextReportSweepCandidate(): ReportSweepPick {
  try {
    const cursor = readReportRepairSweepCursor();
    // A lap in progress always continues; only a new lap waits out the rest.
    // Resting costs one point read, whatever the session count.
    if (!cursor && Date.now() < readReportRepairSweepRestUntil()) {
      return null;
    }
    const page = readReportSweepPage(cursor);
    if (!page.lastKey) {
      endReportRepairSweepLap();
      return null;
    }
    const candidate = nextReportSweepCandidate(cursor, page.lastKey);
    if (candidate) {
      return { candidate };
    }
    if (!page.full) {
      endReportRepairSweepLap();
      return null;
    }
    writeReportRepairSweepCursor(page.lastKey);
    return { scannedThrough: page.lastKey };
  } catch {
    return null;
  }
}

function advanceReportSweepCursorIfNext(sessionKey: string): void {
  try {
    const cursor = readReportRepairSweepCursor();
    const page = readReportSweepPage(cursor);
    if (page.lastKey && nextReportSweepCandidate(cursor, page.lastKey)?.sessionKey === sessionKey) {
      writeReportRepairSweepCursor(sessionKey);
    }
  } catch {
    // A later slice repeats this cheap point in the sweep.
  }
}

function markReportSweepState(sessionKey: string, state: "ready" | "failed", reason?: string): void {
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_locator_state
           (sessionKey, reportState, reportUpdatedAt, reportAttempts, reportLastError)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sessionKey) DO UPDATE SET
           reportState = excluded.reportState,
           reportUpdatedAt = excluded.reportUpdatedAt,
           reportAttempts = excluded.reportAttempts,
           reportLastError = excluded.reportLastError`,
      )
      .run(sessionKey, state, new Date().toISOString(), state === "failed" ? 1 : 0, reason ?? null);
  } catch {
    // Best effort; the sweep revisits this session on its next pass.
  }
}

/** Process one background sweep slice: derive reports for the next
 *  not-yet-repaired indexed session. Sessions converge once and are never
 *  revisited -- later compactions for them arrive through the write-through
 *  upsert at index-parse time instead. */
export function runSessionCompactionReportRepairSlice(): CompactionReportRepairSliceResult {
  const pick = selectNextReportSweepCandidate();
  if (!pick) {
    return { status: "idle" };
  }
  if ("scannedThrough" in pick) {
    return { status: "scanned", through: pick.scannedThrough };
  }
  const candidate = pick.candidate;
  try {
    const outcome = deriveSessionCompactionReports(candidate.sessionKey, path.resolve(candidate.transcriptPath));
    markReportSweepState(candidate.sessionKey, "ready");
    advanceReportSweepCursorIfNext(candidate.sessionKey);
    return {
      status: "ready",
      sessionKey: candidate.sessionKey,
      bytesRead: outcome.bytesRead,
      reports: outcome.reports,
    };
  } catch (error) {
    const reason =
      error instanceof Error && error.message ? error.message.slice(0, 240) : "compaction_report_repair_failed";
    markReportSweepState(candidate.sessionKey, "failed", reason);
    advanceReportSweepCursorIfNext(candidate.sessionKey);
    return { status: "failed", sessionKey: candidate.sessionKey, reason };
  }
}

export const runSessionCompactionReportRepairSliceForTests = runSessionCompactionReportRepairSlice;

/**
 * Collect one seeded report prune.
 *
 * Permanent removal of a chat seeds `reportState = 'pruning'` with the highest
 * report rowid that existed at that moment, rather than deleting inline, so the
 * delete stays out of the removal transaction and stays bounded. Until this
 * runs, the rows are already invisible (see reportIsNotTrashedPredicate); this
 * is the reclamation.
 *
 * The delete is bounded twice over -- to one sessionKey, and to rows at or
 * below the seeded rowid -- so it can never reach a report written after the
 * seed, which is what makes a returning session safe. compaction_reports is
 * derived, disposable data in any case: anything wrongly dropped for a session
 * whose transcript still exists is rebuilt by repairSessionReports.
 */
export function runSessionCompactionReportPruneSlice(): CompactionReportPruneSliceResult {
  let sessionKey = "";
  try {
    const row = getPlayerOneDb()
      .prepare(
        `SELECT sessionKey, COALESCE(reportPruneThroughRowId, 0) AS throughRowId
           FROM session_locator_state
          WHERE reportState = 'pruning'
          ORDER BY sessionKey ASC
          LIMIT 1`,
      )
      .get() as { sessionKey?: unknown; throughRowId?: unknown } | undefined;
    const candidateKey = requiredText(row?.sessionKey);
    if (!candidateKey) {
      return { status: "idle" };
    }
    sessionKey = candidateKey;
    const throughRowId = typeof row?.throughRowId === "number" ? row.throughRowId : 0;

    const db = getPlayerOneDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db
        .prepare("DELETE FROM compaction_reports WHERE sessionKey = ? AND rowid <= ?")
        .run(sessionKey, throughRowId);
      const chatRemains =
        db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(sessionKey) !== undefined ||
        db.prepare("SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?").get(sessionKey) !==
          undefined;
      if (chatRemains) {
        // A newer generation survived the purge, or the key came back. Leaving
        // the row at 'pruning' would strand it: the repair sweep only considers
        // NULL, 'unindexed' and 'failed', so the chat could never rebuild its
        // reports. 'unindexed' hands it to that sweep and clears the cursor so
        // this slice does not revisit it.
        db.prepare(
          `UPDATE session_locator_state
              SET reportState = 'unindexed',
                  reportUpdatedAt = ?,
                  reportAttempts = 0,
                  reportLastError = NULL,
                  reportPruneSessionId = NULL,
                  reportPruneThroughRowId = NULL
            WHERE sessionKey = ?`,
        ).run(new Date().toISOString(), sessionKey);
        // The sweep may be resting between laps; this session is work for it now.
        db.prepare("DELETE FROM player_one_meta WHERE key = ?").run(REPORT_REPAIR_SWEEP_REST_META_KEY);
      } else {
        // The chat is gone for good, so is everything this database keeps per
        // chat. Every permanent removal seeds this slice, so it is where the
        // chat's locator row and its turn-number latch go too; the latch had no
        // delete at all and every deleted chat left one behind (#784).
        db.prepare("DELETE FROM session_locator_state WHERE sessionKey = ?").run(sessionKey);
        db.prepare("DELETE FROM session_turn_state WHERE sessionKey = ?").run(sessionKey);
      }
      db.exec("COMMIT");
      const pruned = typeof result.changes === "number" ? result.changes : 0;
      return { status: "pruned", sessionKey, pruned };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original prune failure.
      }
      throw error;
    }
  } catch (error) {
    const reason =
      error instanceof Error && error.message ? error.message.slice(0, 240) : "compaction_report_prune_failed";
    // Deliberately left at 'pruning': the rows stay hidden and the next slice
    // retries. Reclamation may lag, disclosure does not.
    return { status: "failed", sessionKey, reason };
  }
}

export const runSessionCompactionReportPruneSliceForTests = runSessionCompactionReportPruneSlice;

/** No process-local caches remain in the offsets-derived design; kept so
 *  existing test call sites don't need to change. */
export function resetCompactionReportsStoreForTest(): void {}
