/**
 * The rows of a session's compaction report list (`chat.reports.list`) and the
 * words for the range a row covers. Pure, so the chat's own compaction result
 * (`lib/compaction-report.ts`) and the chat settings modal's list of past
 * compactions (`components/chat-settings/compaction/`) read one list the same
 * way: a row that does not hold the keys, the report and a valid range is
 * dropped, never half shown.
 */

import { isCompactionRequestSource, type CompactionRequestSource } from "./compaction-episode";

/** What started a compaction, as the list gives it (task 5.4): absent on a compaction made before it did. */
export type CompactionStarter = "operator" | "agent" | "trigger" | "idle" | "overflow";

/** The figures the chat's own result shows: the older context before, what replaced it, and the difference, in estimated tokens. */
export type CompactionSizes = {
  sourcePrefixTokens: number;
  replacementTokens: number;
  savingsTokens: number;
};

export type CompactionReportRow = {
  operationId: string;
  compactionEntryId: string;
  report: string;
  /** When the report was written (ISO), as the list gives it. */
  createdAt?: string;
  coveredRange: { firstTurnNo?: number; lastTurnNo?: number };
  startedBy?: CompactionStarter;
  /** Who asked, as the compaction's status entries say: an older build gave this and no `startedBy`. */
  requestSource?: CompactionRequestSource;
  sizes?: CompactionSizes;
};

const STARTERS: readonly CompactionStarter[] = ["operator", "agent", "trigger", "idle", "overflow"];

function turnNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function size(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readSizes(value: unknown): CompactionSizes | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const sizes = value as Record<string, unknown>;
  const before = size(sizes.sourcePrefixTokens);
  const after = size(sizes.replacementTokens);
  const saved = size(sizes.savingsTokens);
  return before === undefined || after === undefined || saved === undefined
    ? undefined
    : { sourcePrefixTokens: before, replacementTokens: after, savingsTokens: saved };
}

export function readCompactionReport(value: unknown): CompactionReportRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const operationId = typeof record.operationId === "string" ? record.operationId.trim() : "";
  const compactionEntryId = typeof record.compactionEntryId === "string"
    ? record.compactionEntryId.trim()
    : "";
  if (!operationId || !compactionEntryId || typeof record.report !== "string") return null;
  const rawRange = record.coveredRange;
  const range = rawRange && typeof rawRange === "object" && !Array.isArray(rawRange)
    ? rawRange as Record<string, unknown>
    : {};
  const firstTurnNo = turnNumber(range.firstTurnNo);
  const lastTurnNo = turnNumber(range.lastTurnNo);
  const createdAt = typeof record.createdAt === "string" && record.createdAt.trim()
    ? record.createdAt.trim()
    : undefined;
  const startedBy = STARTERS.find((candidate) => candidate === record.startedBy);
  const requestSource = isCompactionRequestSource(record.requestSource) ? record.requestSource : undefined;
  const sizes = readSizes(record.sizes);
  return {
    operationId,
    compactionEntryId,
    report: record.report,
    ...(createdAt === undefined ? {} : { createdAt }),
    coveredRange: {
      ...(firstTurnNo === undefined ? {} : { firstTurnNo }),
      ...(lastTurnNo === undefined ? {} : { lastTurnNo }),
    },
    ...(startedBy === undefined ? {} : { startedBy }),
    ...(requestSource === undefined ? {} : { requestSource }),
    ...(sizes === undefined ? {} : { sizes }),
  };
}

/** The rows of a `chat.reports.list` answer, in the order the list gave them. */
export function readCompactionReports(payload: unknown): CompactionReportRow[] {
  const reports = payload && typeof payload === "object"
    ? (payload as { reports?: unknown }).reports
    : undefined;
  if (!Array.isArray(reports)) return [];
  return reports
    .map(readCompactionReport)
    .filter((report): report is CompactionReportRow => report !== null);
}

/** "Turn 4" or "Turns 4–9" for the range a compaction covers; null when the list gave no range. */
export function compactionTurnLabel(firstTurnNo?: number, lastTurnNo?: number): string | null {
  if (!firstTurnNo || !lastTurnNo) return null;
  return firstTurnNo === lastTurnNo ? `Turn ${firstTurnNo}` : `Turns ${firstTurnNo}–${lastTurnNo}`;
}
