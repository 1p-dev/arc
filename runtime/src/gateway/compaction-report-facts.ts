import { closeSync } from "node:fs";
import {
  COMPACTION_REQUEST_SOURCE_VALUES,
  type CompactionRequestSource,
  type CompactionStatusEdgeData,
  isCompactionAutoCause,
  readCompactionStatusEdgeData,
} from "../agents/compaction-status.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { openTranscriptSync } from "../sessions/transcript-file.js";
import { type CompactionReportRecord, type CompactionStartedBy, readExactAt } from "./compaction-reports-store.js";

// What started each finished compaction and the sizes its completed entry
// carries, for the session's list of compactions (`chat.reports.list` with a
// session key), so the chat settings modal reads one list and not the
// transcript (private-repo/1p/plans/session-compaction-strategies/sections/08-the-session-modal.md#the-compaction-tab).
//
// The facts are on the episode's status entries, which sit beside the
// compaction's own entry in the transcript: `requested` and `running` just
// before it, `completed` just after. They are read from the chat-history
// offsets index, a few small lines either side of each compaction line, by
// byte range, never the whole transcript. A compaction whose entries are
// missing a fact, as an older build's are, has that fact absent.

/** What started a compaction, as the modal names it. */
export type { CompactionStartedBy };

/** The completed entry's sizes: the part replaced, what replaced it, and the difference. */
export type CompactionReportSizes = {
  sourcePrefixTokens: number;
  replacementTokens: number;
  savingsTokens: number;
  /** Provider-reported thinking/reasoning tokens on the summary call, when exposed. */
  reasoningTokens?: number;
};

export type CompactionReportFacts = {
  startedBy?: CompactionStartedBy;
  /** Who asked, as the `requested` entry recorded it. */
  requestSource?: CompactionRequestSource;
  /** ISO 8601, from the `requested` entry. */
  requestedAt?: string;
  sizes?: CompactionReportSizes;
};

export type CompactionReportWithFacts = CompactionReportRecord & CompactionReportFacts;

/** Status lines read on either side of a compaction line. The episode's own are adjacent; the rest is room. */
const STATUS_WINDOW_LINES = 16;
/** A status entry is a few hundred bytes to a few kilobytes; a longer line is a message, never read. */
const MAX_STATUS_LINE_BYTES = 64 * 1024;
const MAX_STATUS_LINES = 4096;
const MAX_STATUS_BYTES = 4 * 1024 * 1024;

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function resolveProviderSummaryTokens(
  details: Record<string, unknown>,
): { replacementTokens: number; reasoningTokens: number } | undefined {
  const usage = details.summaryUsage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return undefined;
  }
  const record = usage as Record<string, unknown>;
  const output = nonNegativeInteger(record.output); // secret-scan-ok -- token count
  const reasoning = nonNegativeInteger(record.reasoning); // secret-scan-ok -- token count
  if (output === undefined || output <= 0 || reasoning === undefined || reasoning > output) {
    return undefined;
  }
  return {
    replacementTokens: output - reasoning, // secret-scan-ok -- token count
    reasoningTokens: reasoning, // secret-scan-ok -- token count
  };
}

function readSizes(completed: CompactionStatusEdgeData | undefined): CompactionReportSizes | undefined {
  const details = completed?.data.details;
  const detailsRecord =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : undefined;
  const reductiveness = detailsRecord?.reductiveness;
  if (!reductiveness || typeof reductiveness !== "object" || Array.isArray(reductiveness)) {
    return undefined;
  }
  const record = reductiveness as Record<string, unknown>;
  const sourcePrefixTokens = nonNegativeInteger(record.sourcePrefixTokens); // secret-scan-ok -- token count
  const replacementTokens = nonNegativeInteger(record.replacementTokens); // secret-scan-ok -- token count
  const savingsTokens = nonNegativeInteger(record.savingsTokens); // secret-scan-ok -- token count
  // The chat's result reads the same figures under the same check (ui/src/lib/message-converter.ts).
  if (
    sourcePrefixTokens === undefined ||
    replacementTokens === undefined ||
    savingsTokens === undefined ||
    sourcePrefixTokens - replacementTokens !== savingsTokens
  ) {
    return undefined;
  }
  // When the provider split thinking/reasoning out of output, the report shows
  // output minus reasoning (the true summary size) while reductiveness decisions
  // stay on the matched-basis estimate above.
  const providerSummary = detailsRecord ? resolveProviderSummaryTokens(detailsRecord) : undefined;
  if (providerSummary) {
    return {
      sourcePrefixTokens,
      replacementTokens: providerSummary.replacementTokens, // secret-scan-ok -- token count
      savingsTokens: Math.max(0, sourcePrefixTokens - providerSummary.replacementTokens),
      reasoningTokens: providerSummary.reasoningTokens, // secret-scan-ok -- token count
    };
  }
  return { sourcePrefixTokens, replacementTokens, savingsTokens };
}

/**
 * Pure. What started a compaction: who asked, else the cause the runtime
 * recorded, else what the trigger says for an entry written before the cause
 * was recorded. Pi's own compaction writes no `requested` entry and names its
 * reason on `running`.
 */
export function compactionStartedBy(
  requestSource: CompactionRequestSource | undefined,
  edges: readonly CompactionStatusEdgeData[],
): CompactionStartedBy | undefined {
  if (requestSource === "user") {
    return "operator";
  }
  if (requestSource === "agent") {
    return "agent";
  }
  const requested = edges.find((edge) => edge.state === "requested");
  const autoCause = requested?.data.autoCause;
  if (isCompactionAutoCause(autoCause)) {
    return autoCause;
  }
  const trigger = (requested ?? edges.find((edge) => typeof edge.data.trigger === "string"))?.data.trigger;
  if (trigger === "overflow" || trigger === "overflow_recovery") {
    return "overflow";
  }
  return !requested && trigger === "threshold" ? "trigger" : undefined;
}

/** Pure. The facts one episode's status edges carry, in transcript order. */
export function deriveCompactionReportFacts(edges: readonly CompactionStatusEdgeData[]): CompactionReportFacts {
  const requested = edges.find((edge) => edge.state === "requested");
  const source = requested?.data.requestSource;
  const requestSource = COMPACTION_REQUEST_SOURCE_VALUES.find((value) => value === source);
  const requestedAt = typeof requested?.data.requestedAt === "string" ? requested.data.requestedAt : undefined;
  const startedBy = compactionStartedBy(requestSource, edges);
  const sizes = readSizes(edges.find((edge) => edge.state === "completed"));
  return {
    ...(startedBy ? { startedBy } : {}),
    ...(requestSource ? { requestSource } : {}),
    ...(requestedAt ? { requestedAt } : {}),
    ...(sizes ? { sizes } : {}),
  };
}

type StatusLineRow = { byteStart: number; byteLen: number };

function readIndexedTranscript(sessionKey: string): { sessionId: string; transcriptPath: string } | undefined {
  const row = getPlayerOneDb()
    .prepare(
      `SELECT si.sessionId AS sessionId, hi.transcriptPath AS transcriptPath
         FROM session_index si
         JOIN chat_history_index hi ON hi.sessionId = si.sessionId
        WHERE si.sessionKey = ?`,
    )
    .get(sessionKey) as { sessionId?: unknown; transcriptPath?: unknown } | undefined;
  return typeof row?.sessionId === "string" && typeof row.transcriptPath === "string" && row.transcriptPath
    ? { sessionId: row.sessionId, transcriptPath: row.transcriptPath }
    : undefined;
}

/** The small user-role lines near each compaction line: where its status entries are. */
function readStatusLineRows(sessionId: string): StatusLineRow[] {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT DISTINCT o.seq AS seq, o.byteStart AS byteStart, o.byteLen AS byteLen
         FROM chat_history_offsets c
         JOIN chat_history_offsets o
           ON o.sessionId = c.sessionId
          AND o.seq BETWEEN c.seq - ? AND c.seq + ?
        WHERE c.sessionId = ?
          AND c.kind = 'compaction'
          AND o.kind = 'message'
          AND o.role = 'user'
          AND o.byteLen <= ?
        ORDER BY o.seq ASC
        LIMIT ?`,
    )
    .all(STATUS_WINDOW_LINES, STATUS_WINDOW_LINES, sessionId, MAX_STATUS_LINE_BYTES, MAX_STATUS_LINES) as Array<{
    byteStart: unknown;
    byteLen: unknown;
  }>;
  return rows.flatMap((row) =>
    typeof row.byteStart === "number" && typeof row.byteLen === "number" && row.byteLen > 0
      ? [{ byteStart: row.byteStart, byteLen: row.byteLen }]
      : [],
  );
}

function readStatusEdges(
  transcriptPath: string,
  rows: readonly StatusLineRow[],
  operationIds: ReadonlySet<string>,
): Map<string, CompactionStatusEdgeData[]> {
  const edges = new Map<string, CompactionStatusEdgeData[]>();
  const fd = openTranscriptSync(transcriptPath);
  try {
    let bytesRead = 0;
    for (const row of rows) {
      bytesRead += row.byteLen;
      if (bytesRead > MAX_STATUS_BYTES) {
        break;
      }
      const buffer = Buffer.allocUnsafe(row.byteLen);
      readExactAt(fd, buffer, row.byteStart);
      let line: { type?: unknown; message?: unknown };
      try {
        line = JSON.parse(buffer.toString("utf8")) as { type?: unknown; message?: unknown };
      } catch {
        // An index behind its transcript points at other bytes: they are not an entry.
        continue;
      }
      const edge = line?.type === "message" ? readCompactionStatusEdgeData(line.message) : undefined;
      if (edge && operationIds.has(edge.operationId)) {
        const episode = edges.get(edge.operationId);
        if (episode) {
          episode.push(edge);
        } else {
          edges.set(edge.operationId, [edge]);
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  return edges;
}

/**
 * The session's reports with what started each and its sizes. Fails open:
 * a session not yet indexed, or any read that fails, gives the reports as
 * they are.
 */
export function withCompactionReportFacts(
  sessionKey: string,
  reports: readonly CompactionReportRecord[],
): CompactionReportWithFacts[] {
  if (reports.length === 0) {
    return [...reports];
  }
  try {
    const transcript = readIndexedTranscript(sessionKey);
    if (!transcript) {
      return [...reports];
    }
    const edges = readStatusEdges(
      transcript.transcriptPath,
      readStatusLineRows(transcript.sessionId),
      new Set(reports.map((report) => report.operationId)),
    );
    return reports.map((report) => {
      const episode = edges.get(report.operationId);
      return episode ? { ...report, ...deriveCompactionReportFacts(episode) } : report;
    });
  } catch {
    return [...reports];
  }
}
