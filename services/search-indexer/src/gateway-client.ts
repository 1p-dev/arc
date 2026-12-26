import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const DEFAULT_CATALOG_PAGE_SIZE = 200;
const DEFAULT_HISTORY_PAGE_SIZE = 1_000;
const MAX_READER_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_GATEWAY_API_KEY_FILE_BYTES = 512;
const GATEWAY_API_KEY_PATTERN = /^ek_[A-Za-z0-9_-]{43}$/;

export type SessionCatalogEntry = {
  sessionKey: string;
  sessionId: string;
  updatedAt: number;
  rev: string;
  /**
   * Revision of the session's visible compaction reports. Reports carry no
   * revision of their own, so without this the sync had to re-read every
   * session's reports on every pass -- one round trip per session per hour,
   * regardless of what changed (#518).
   *
   * `null` means the runtime did not tell us, and the only safe reading of that
   * is "assume they moved": the sync refreshes and banks nothing. It is
   * deliberately NOT a parse error. A missing field aborting the sweep is how
   * full reindex died silently for twelve days on 2026-08-04, and losing a
   * cheap skip is worth far less than losing the sweep. The shared contract
   * test is what keeps the runtime honest about emitting it.
   */
  reportsRev: string | null;
  lineage: string | null;
  title: string | null;
  excluded: boolean;
  /**
   * A public sandboxed agent's chat, now or ever, as the runtime records it
   * (review of audit item A3, S5). False from a runtime built before the field.
   */
  publicChat: boolean;
  /**
   * Phone calls were held in this chat. Only ever true: absent from a gateway
   * that does not send it or could not read its call records, which says
   * nothing about the chat.
   */
  phoneCalls?: true;
};

export type SessionCatalogPage = {
  sessions: SessionCatalogEntry[];
  /**
   * Rows the parser could not use. One malformed row used to fail the whole
   * page, and with it every run that reached it; now the rest of the page is
   * indexed and the sweep names these. `sessionKey` is null when the key itself
   * was the unreadable part.
   */
  invalidRows?: InvalidCatalogRow[];
  nextCursor?: string;
  /**
   * The gateway marks the rows search leaves out (`__playerOne.searchable`).
   * An older gateway sends no such field, and a rebuild owed by an old index
   * version waits for one that does (`streamGatewaySessions`).
   */
  searchableMarks?: true;
};

export type InvalidCatalogRow = {
  sessionKey: string | null;
  reason: string;
};

export type SessionHistoryItem = Record<string, unknown>;

export type SessionHistoryPage = {
  sessionKey: string;
  items: SessionHistoryItem[];
  hasMore: boolean;
  rev: string;
  lineage: string | null;
  totalCount: number;
  latestSeq: number;
  /**
   * The highest seq the gateway inspected for this forward page, counting rows
   * it read but did not render (suppressed model and effort markers, hidden
   * replies). The next page starts after it, so a whole window of rows that
   * render nothing still moves the cursor. Absent from gateways built before
   * the field existed; the sync then advances on item seqs alone.
   */
  throughSeq?: number;
};

/**
 * Mirror of the gateway's CompactionReportRecord (runtime
 * compaction-reports-store.ts). Reports are derived from native Pi
 * `type:"compaction"` transcript entries, so there is no separate report
 * entry id and every covered-range field is nullable (a detail-less
 * compaction yields a row with a null range).
 */
export type SessionCompactionReport = {
  sessionKey: string;
  operationId: string;
  compactionEntryId: string;
  coveredRange: {
    firstEntryId: string | null;
    lastEntryId: string | null;
    firstTurnNo?: number;
    lastTurnNo?: number;
    fromTs: number | null;
    toTs: number | null;
  };
  report: string;
  createdAt: string;
};

export type SkippedSessionReport = {
  /** The row's operationId when it parsed, else `#<index>` in the page. */
  ref: string;
  reason: string;
};

export type SessionReportsResponse = {
  sessionKey: string;
  reports: SessionCompactionReport[];
  skippedReports: SkippedSessionReport[];
  eventuallyConsistent: true;
};

export type GatewayHistoryReader = {
  listCatalogPage: (cursor?: string) => Promise<SessionCatalogPage>;
  getCatalogSession: (sessionKey: string) => Promise<SessionCatalogEntry | null>;
  readHistoryPage: (sessionKey: string, after: number) => Promise<SessionHistoryPage>;
  readReports: (sessionKey: string) => Promise<SessionReportsResponse>;
};

export class GatewayReaderHttpError extends Error {
  readonly status: number;

  constructor(status: number, pathname: string) {
    super(`gateway_reader_http_${status}:${pathname}`);
    this.name = "GatewayReaderHttpError";
    this.status = status;
  }
}

export function createGatewayHistoryReader(params: {
  baseUrl: string;
  apiKeyFile: string;
  timeoutMs: number;
}): GatewayHistoryReader {
  const request = (endpoint: URL): Promise<unknown> => requestJson({
    endpoint,
    apiKeyFile: params.apiKeyFile,
    timeoutMs: params.timeoutMs,
  });

  return {
    async listCatalogPage(cursor) {
      const endpoint = endpointUrl(params.baseUrl, "/sessions/catalog");
      endpoint.searchParams.set("limit", String(DEFAULT_CATALOG_PAGE_SIZE));
      if (cursor) endpoint.searchParams.set("cursor", cursor);
      return parseCatalogPage(await request(endpoint));
    },

    async getCatalogSession(sessionKey) {
      const endpoint = endpointUrl(params.baseUrl, "/sessions/catalog");
      endpoint.searchParams.set("sessionKey", sessionKey);
      const page = parseCatalogPage(await request(endpoint));
      // Never read a malformed row as "no such session": callers delete a
      // session's documents on a null answer.
      const invalid = page.invalidRows?.[0];
      if (invalid) throw new Error(invalid.reason);
      const catalog = page.sessions[0] ?? null;
      if (catalog && catalog.sessionKey !== sessionKey) {
        throw new Error("gateway_catalog_session_mismatch");
      }
      return catalog;
    },

    async readHistoryPage(sessionKey, after) {
      const endpoint = endpointUrl(
        params.baseUrl,
        `/sessions/${encodeURIComponent(sessionKey)}/history`,
      );
      endpoint.searchParams.set("after", String(Math.max(0, Math.floor(after))));
      endpoint.searchParams.set("limit", String(DEFAULT_HISTORY_PAGE_SIZE));
      const page = parseHistoryPage(await request(endpoint));
      if (page.sessionKey !== sessionKey) throw new Error("gateway_history_session_mismatch");
      return page;
    },

    async readReports(sessionKey) {
      const endpoint = endpointUrl(
        params.baseUrl,
        `/sessions/${encodeURIComponent(sessionKey)}/reports`,
      );
      const response = parseReportsResponse(await request(endpoint));
      if (response.sessionKey !== sessionKey) throw new Error("gateway_reports_session_mismatch");
      return response;
    },
  };
}

function endpointUrl(baseUrl: string, pathname: string): URL {
  const endpoint = new URL(baseUrl);
  endpoint.pathname = pathname;
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint;
}

function parseCatalogPage(value: unknown): SessionCatalogPage {
  const payload = objectValue(value, "catalog_response_invalid");
  const sessions: SessionCatalogEntry[] = [];
  const invalidRows: InvalidCatalogRow[] = [];
  for (const entry of arrayValue(payload.sessions, "catalog_sessions_invalid")) {
    try {
      sessions.push(parseCatalogRow(entry));
    } catch (error) {
      const row = entry && typeof entry === "object" && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : {};
      invalidRows.push({
        sessionKey: nullableText(row.sessionKey),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const nextCursor = nullableText(payload.nextCursor);
  return {
    sessions,
    ...(invalidRows.length > 0 ? { invalidRows } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    ...(payload.searchableMarks === true ? { searchableMarks: true as const } : {}),
  };
}

function parseCatalogRow(entry: unknown): SessionCatalogEntry {
  const row = objectValue(entry, "catalog_session_invalid");
  return {
    sessionKey: requiredText(row.sessionKey, "catalog_session_key_invalid"),
    sessionId: requiredText(row.sessionId, "catalog_session_id_invalid"),
    updatedAt: finiteNumber(row.updatedAt, "catalog_updated_at_invalid"),
    rev: requiredText(row.rev, "catalog_rev_invalid"),
    reportsRev: nullableText(row.reportsRev),
    lineage: nullableText(row.lineage),
    title: nullableText(row.title),
    excluded: row.excluded === true,
    publicChat: row.publicChat === true,
    ...(row.phoneCalls === true ? { phoneCalls: true as const } : {}),
  };
}

function parseHistoryPage(value: unknown): SessionHistoryPage {
  const payload = objectValue(value, "history_response_invalid");
  const throughSeq = optionalNonNegativeInteger(payload.throughSeq);
  return {
    sessionKey: requiredText(payload.sessionKey, "history_session_key_invalid"),
    items: arrayValue(payload.items, "history_items_invalid").map((item) =>
      objectValue(item, "history_item_invalid"),
    ),
    hasMore: payload.hasMore === true,
    rev: requiredText(payload.rev, "history_rev_invalid"),
    lineage: nullableText(payload.lineage),
    totalCount: nonNegativeInteger(payload.totalCount, "history_total_count_invalid"),
    latestSeq: nonNegativeInteger(payload.latestSeq, "history_latest_seq_invalid"),
    ...(throughSeq === undefined ? {} : { throughSeq }),
  };
}

function parseReportsResponse(value: unknown): SessionReportsResponse {
  const payload = objectValue(value, "reports_response_invalid");
  if (payload.eventuallyConsistent !== true) throw new Error("reports_consistency_invalid");
  const responseSessionKey = requiredText(payload.sessionKey, "reports_session_key_invalid");
  const reports: SessionCompactionReport[] = [];
  const skippedReports: SkippedSessionReport[] = [];
  arrayValue(payload.reports, "reports_invalid").forEach((entry, index) => {
    // One malformed report row must never abort a whole-corpus sweep: the
    // caller records the skip in the run summary and indexes the rest.
    try {
      reports.push(parseReportRow(entry));
    } catch (error) {
      skippedReports.push({
        ref: reportRowRef(entry, index),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  });
  return {
    sessionKey: responseSessionKey,
    reports,
    skippedReports,
    eventuallyConsistent: true,
  };
}

function parseReportRow(entry: unknown): SessionCompactionReport {
  const row = objectValue(entry, "report_invalid");
  const range =
    row.coveredRange && typeof row.coveredRange === "object" && !Array.isArray(row.coveredRange)
      ? (row.coveredRange as Record<string, unknown>)
      : {};
  return {
    sessionKey: requiredText(row.sessionKey, "report_session_key_invalid"),
    operationId: requiredText(row.operationId, "report_operation_id_invalid"),
    compactionEntryId: requiredText(
      row.compactionEntryId,
      "report_compaction_entry_id_invalid",
    ),
    coveredRange: {
      firstEntryId: nullableText(range.firstEntryId),
      lastEntryId: nullableText(range.lastEntryId),
      ...(optionalPositiveInteger(range.firstTurnNo) !== undefined
        ? { firstTurnNo: optionalPositiveInteger(range.firstTurnNo) }
        : {}),
      ...(optionalPositiveInteger(range.lastTurnNo) !== undefined
        ? { lastTurnNo: optionalPositiveInteger(range.lastTurnNo) }
        : {}),
      fromTs: nullableEpochMs(range.fromTs),
      toTs: nullableEpochMs(range.toTs),
    },
    report: requiredText(row.report, "report_body_invalid"),
    createdAt: requiredText(row.createdAt, "report_created_at_invalid"),
  };
}

function reportRowRef(entry: unknown, index: number): string {
  const operationId =
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? nullableText((entry as Record<string, unknown>).operationId)
      : null;
  return operationId ?? `#${index}`;
}

function requestJson(params: {
  endpoint: URL;
  apiKeyFile: string;
  timeoutMs: number;
}): Promise<unknown> {
  const transport = params.endpoint.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback();
    };
    let apiKey: string;
    try {
      apiKey = readGatewayApiKeyFile(params.apiKeyFile); // secret-scan-ok: runtime file read, no embedded value
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    const req = transport.request(
      params.endpoint,
      {
        method: "GET",
        headers: { authorization: `Bearer ${apiKey}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          receivedBytes += buffer.length;
          if (receivedBytes > MAX_READER_RESPONSE_BYTES) {
            finish(() => {
              req.destroy();
              reject(new Error(`gateway_reader_response_too_large:${params.endpoint.pathname}`));
            });
            return;
          }
          chunks.push(buffer);
        });
        res.on("end", () => {
          finish(() => {
            const body = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 500;
            if (status < 200 || status >= 300) {
              reject(new GatewayReaderHttpError(status, params.endpoint.pathname));
              return;
            }
            try {
              resolve(body.trim() ? JSON.parse(body) : {});
            } catch (error) {
              reject(new Error(`gateway_reader_json_invalid:${params.endpoint.pathname}`, {
                cause: error,
              }));
            }
          });
        });
      },
    );
    timer = setTimeout(() => {
      finish(() => {
        req.destroy();
        reject(new Error(`gateway_reader_timeout:${params.endpoint.pathname}`));
      });
    }, params.timeoutMs);
    req.on("error", (error) => finish(() => reject(error)));
    req.end();
  });
}

/** Read the runtime-owned credential immediately before each request so rotation is live. */
export function readGatewayApiKeyFile(filePath: string): string {
  try {
    const stat = fs.lstatSync(filePath);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size <= 0 ||
      stat.size > MAX_GATEWAY_API_KEY_FILE_BYTES
    ) {
      throw new Error("not_regular");
    }
    const apiKey = fs.readFileSync(filePath, "utf8").trim(); // secret-scan-ok: runtime file read, no embedded value
    if (!GATEWAY_API_KEY_PATTERN.test(apiKey)) throw new Error("invalid");
    return apiKey;
  } catch {
    // Do not include the configured path or secret contents in service logs.
    throw new Error("gateway_reader_credential_unavailable");
  }
}

function objectValue(value: unknown, error: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error);
  return value as Record<string, unknown>;
}

function arrayValue(value: unknown, error: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(error);
  return value;
}

function requiredText(value: unknown, error: string): string {
  const text = nullableText(value);
  if (!text) throw new Error(error);
  return text;
}

function nullableText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text || null;
}

function finiteNumber(value: unknown, error: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(error);
  return value;
}

function nonNegativeInteger(value: unknown, error: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(error);
  }
  return value;
}

function optionalNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function optionalPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function nullableEpochMs(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
