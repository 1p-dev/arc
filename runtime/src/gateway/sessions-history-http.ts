import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { listAgentIds } from "../agents/agent-scope.js";
import { isInternalPassthroughSessionKey } from "../agents/policy/system-agents.js";
import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { toAgentStoreSessionKey } from "../routing/session-key.js";
import { redactRunNoticeMessage, redactRunNoticeUrlInText } from "../run-notice/redact.js";
import { messageSpeakerKind } from "../sessions/message-speaker.js";
import {
  filterTranscriptMessageForNonOwner,
  filterTranscriptMessagesForNonOwner,
} from "../sessions/owner-failure-redaction.js";
import { isRecordedPublicChat } from "../sessions/public-chat.js";
import { isSystemEntryKeptInMemory } from "../sessions/system-entry-reader.js";
import { onSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { chatsWithCalls } from "../voice/telephony/line-store.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import { getIndexHeadersBySessionIds, missingHistoryRev, readHistoryPageAsync } from "./chat-history-index.js";
import { stripEnvelopeFromMessage } from "./chat-sanitize.js";
import {
  EMPTY_REPORT_REV,
  getReportRevsBySessionKeys,
  listSessionCompactionReports,
} from "./compaction-reports-store.js";
import {
  sendGatewayAuthFailure,
  sendInvalidRequest,
  sendJson,
  sendMethodNotAllowed,
  setSseHeaders,
} from "./http-common.js";
import { getBearerToken, getHeader } from "./http-utils.js";
import { READ_SCOPE } from "./method-scopes.js";
import { isOwnerVisibilityHttpAuth } from "./owner-failure-visibility.js";
import { checkPlatformCallerSessionReadAccess, sendPlatformCallerManageHttpError } from "./platform-caller.js";
import {
  attachPlayerOneTranscriptMeta,
  resolveGatewaySessionStoreTarget,
  resolveSessionTranscriptCandidates,
} from "./session-utils.js";

const log = createSubsystemLogger("sessions-history-http");
const MAX_SESSION_HISTORY_LIMIT = 1000;
const DEFAULT_SESSION_CATALOG_LIMIT = 100;
const MAX_SESSION_CATALOG_LIMIT = 200;
const MAX_SESSION_CATALOG_SCAN_MULTIPLIER = 4;
const MAX_SESSION_CATALOG_AGENT_SCANS = 64;

type SessionReaderRoute =
  | { kind: "catalog" }
  | { kind: "history"; sessionKey: string }
  | { kind: "reports"; sessionKey: string };

type SessionCatalogCursor = {
  version: 1;
  agentId: string;
  offset: number;
};

type SessionCatalogCandidate = {
  sessionKey: string;
  sessionId: string;
  updatedAt: number;
  title: string | null;
  excluded: boolean;
  storePath: string;
  agentId: string;
  sessionFile?: string;
};

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value).trim();
  } catch {
    return "";
  }
}

function resolveSessionReaderRoute(req: IncomingMessage): SessionReaderRoute | null {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (url.pathname === "/sessions/catalog") {
    return { kind: "catalog" };
  }
  const match = url.pathname.match(/^\/sessions\/([^/]+)\/(history|reports)$/);
  if (!match) {
    return null;
  }
  return {
    kind: match[2] === "reports" ? "reports" : "history",
    sessionKey: decodePathSegment(match[1] ?? ""),
  };
}

function canonicalSessionKey(agentId: string, storeKey: string, mainKey?: string): string {
  const normalized = storeKey.trim().toLowerCase();
  if (normalized === "global" || normalized === "unknown") {
    return normalized;
  }
  return toAgentStoreSessionKey({ agentId, requestKey: normalized, mainKey });
}

function encodeSessionCatalogCursor(cursor: SessionCatalogCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeSessionCatalogCursor(value: string | undefined): SessionCatalogCursor | null {
  if (value === undefined) {
    return { version: 1, agentId: "", offset: 0 };
  }
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<SessionCatalogCursor>;
    if (
      parsed.version !== 1 ||
      typeof parsed.agentId !== "string" ||
      !Number.isSafeInteger(parsed.offset) ||
      (parsed.offset ?? -1) < 0
    ) {
      return null;
    }
    return { version: 1, agentId: parsed.agentId, offset: parsed.offset! };
  } catch {
    return null;
  }
}

function shouldStreamSse(req: IncomingMessage): boolean {
  const accept = getHeader(req, "accept")?.toLowerCase() ?? "";
  return accept.includes("text/event-stream");
}

function getRequestUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
}

function resolveLimit(req: IncomingMessage, maximum = MAX_SESSION_HISTORY_LIMIT): number | undefined {
  const raw = getRequestUrl(req).searchParams.get("limit");
  if (raw == null || raw.trim() === "") {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.min(maximum, Math.max(1, value));
}

function resolveCursor(req: IncomingMessage): string | undefined {
  const raw = getRequestUrl(req).searchParams.get("cursor");
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

type PaginatedSessionHistory = {
  items: unknown[];
  messages: unknown[];
  nextCursor?: string;
  hasMore: boolean;
  rev: string;
  lineage: string | null;
  totalCount: number;
  latestSeq: number;
  /**
   * Forward (`after`) reads only: the highest seq this page inspected,
   * including rows it read but did not render. A forward reader continues
   * from here; item seqs alone cannot carry it past a window of suppressed
   * markers, which comes back empty with `hasMore`.
   */
  throughSeq?: number;
  resolvedEntryId?: string;
};

function resolveCursorSeq(cursor: string | undefined): number | undefined {
  if (!cursor) {
    return undefined;
  }
  const normalized = cursor.startsWith("seq:") ? cursor.slice(4) : cursor;
  const value = Number.parseInt(normalized, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

async function paginateSessionMessages(
  sessionId: string,
  transcriptPath: string | undefined,
  limit: number,
  cursor: string | undefined,
  after: number | undefined,
  /** The entry's version, the index's authority over the transcript header. */
  playerOneSessionVersion?: number,
  includeOwnerOnlyFailures = true,
): Promise<PaginatedSessionHistory> {
  if (!transcriptPath) {
    return {
      items: [],
      messages: [],
      hasMore: false,
      // Must be the identical string the catalog serves for this session: the
      // indexer compares the two for equality (#522).
      rev: missingHistoryRev(sessionId),
      lineage: null,
      totalCount: 0,
      latestSeq: 0,
    };
  }
  const before = resolveCursorSeq(cursor);
  const page = await readHistoryPageAsync(sessionId, transcriptPath, {
    limit,
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...(playerOneSessionVersion === undefined ? {} : { playerOneSessionVersion }),
  });
  const visibleMessages = includeOwnerOnlyFailures ? page.messages : filterTranscriptMessagesForNonOwner(page.messages);
  const items = visibleMessages.map(withSpeakerKind);
  return {
    items,
    messages: items,
    hasMore: page.hasMore,
    rev: page.rev,
    lineage: page.lineage,
    totalCount: page.totalCount,
    latestSeq: page.latestSeq,
    ...(after === undefined ? {} : { throughSeq: page.throughSeq }),
    ...(page.resolvedEntryId ? { resolvedEntryId: page.resolvedEntryId } : {}),
    ...(after === undefined && page.hasMore && page.oldestSeq !== null ? { nextCursor: String(page.oldestSeq) } : {}),
  };
}

/**
 * The row with who wrote it beside its locator, `__playerOne.speaker`
 * (`messageSpeakerKind`): read off the message's provenance here, where the
 * whole message is, because the search index keeps only the text and the
 * role (review of audit item A3, S4). A row that is no message is left as it is.
 *
 * A system row no memory keeps (`SYSTEM_ENTRY_MEMORY_POLICY`) is also marked
 * `searchable: false`, and the indexer leaves it out: the per-turn context
 * block and the save-your-learning reminder filled the Search page with
 * copies, and a hit on one opened a chat that cannot show it. The policy's
 * `keep` rows (a worker's task, a voice request, a job's result) stay findable.
 */
function withSpeakerKind(message: unknown): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return message;
  }
  const record = message as Record<string, unknown>;
  const meta = record.__playerOne;
  const speaker = messageSpeakerKind(record);
  if (!speaker || !meta || typeof meta !== "object" || Array.isArray(meta)) {
    return message;
  }
  const searchable = speaker !== "system" || isSystemEntryKeptInMemory(record);
  return {
    ...record,
    __playerOne: {
      ...(meta as Record<string, unknown>),
      speaker,
      ...(searchable ? {} : { searchable: false }),
    },
  };
}

function canonicalizePath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveAfter(req: IncomingMessage): number | undefined | null {
  const raw = getRequestUrl(req).searchParams.get("after");
  if (raw == null || raw.trim() === "") {
    return undefined;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function statDerivedHistoryRev(params: {
  sessionId: string;
  storePath: string;
  sessionFile?: string;
  agentId: string;
}): string {
  const transcriptPath = resolveSessionTranscriptCandidates(
    params.sessionId,
    params.storePath,
    params.sessionFile,
    params.agentId,
  ).find((candidate) => fs.existsSync(candidate));
  if (!transcriptPath) {
    return missingHistoryRev(params.sessionId);
  }
  try {
    const stat = fs.statSync(transcriptPath, { bigint: true });
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      return `oversized:${params.sessionId}`;
    }
    return [
      Number(stat.size),
      stat.mtimeNs.toString(),
      stat.ctimeNs.toString(),
      stat.birthtimeNs.toString(),
      stat.dev.toString(),
      stat.ino.toString(),
      "",
    ].join(":");
  } catch {
    return missingHistoryRev(params.sessionId);
  }
}

function isCurrentGenerationTrashed(sessionKey: string, sessionId: string): boolean {
  try {
    return isChatGenerationTrashed(sessionKey, sessionId);
  } catch {
    return false;
  }
}

/**
 * Left out of search, and removed from it on the next sync: a trashed
 * generation, and any chat that is Player One's own passthrough
 * infrastructure (Fold's file summaries and the like), which nobody had.
 */
function isExcludedFromSearch(sessionKey: string, sessionId: string): boolean {
  return isInternalPassthroughSessionKey(sessionKey) || isCurrentGenerationTrashed(sessionKey, sessionId);
}

function buildSessionCatalogRows(candidates: readonly SessionCatalogCandidate[]): unknown[] {
  const storedHeaders = new Map(
    getIndexHeadersBySessionIds(candidates.map((candidate) => candidate.sessionId)).map((header) => [
      header.sessionId,
      header,
    ]),
  );
  // One grouped query for the whole page, so a consumer can decide per session
  // whether the reports are worth fetching. Without it the indexer must GET
  // /sessions/<key>/reports for every session on every pass (#518).
  const reportRevs = getReportRevsBySessionKeys(candidates.map((candidate) => candidate.sessionKey));
  const callChats = chatsWithCalls(candidates.map((candidate) => candidate.sessionKey));
  return candidates.map((candidate) => {
    const header = storedHeaders.get(candidate.sessionId);
    return {
      sessionKey: candidate.sessionKey,
      sessionId: candidate.sessionId,
      updatedAt: candidate.updatedAt,
      rev:
        header?.rev ??
        statDerivedHistoryRev({
          sessionId: candidate.sessionId,
          storePath: candidate.storePath,
          agentId: candidate.agentId,
          ...(candidate.sessionFile ? { sessionFile: candidate.sessionFile } : {}),
        }),
      reportsRev: reportRevs.get(candidate.sessionKey) ?? EMPTY_REPORT_REV,
      lineage: header?.lineage ?? null,
      title: candidate.title,
      excluded: candidate.excluded,
      // A public sandboxed agent's chat, now or ever (`public-chat-marks.ts`):
      // the index records it on every row of the chat (review of A3, S5).
      publicChat: isRecordedPublicChat(candidate.sessionKey),
      // A chat phone calls were held in: the index reads it once in full, so the callers' rows name the caller. Left
      // out for any other chat, and for every chat while the call records cannot be read.
      ...(callChats?.has(candidate.sessionKey) ? { phoneCalls: true } : {}),
    };
  });
}

function readExactSessionCatalog(sessionKey: string): { sessions: unknown[] } {
  const cfg = loadConfig();
  const target = resolveGatewaySessionStoreTarget({
    cfg,
    key: sessionKey,
    scanLegacyKeys: false,
  });
  const entry = target.storeKeys.map((key) => SessionStore.get(target.storePath, key)).find(Boolean);
  const sessionId = entry?.sessionId?.trim();
  if (!entry || !sessionId) {
    return { sessions: [] };
  }
  const candidate: SessionCatalogCandidate = {
    sessionKey: target.canonicalKey,
    sessionId,
    updatedAt: entry.updatedAt ?? 0,
    title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : null,
    excluded: isExcludedFromSearch(target.canonicalKey, sessionId),
    storePath: target.storePath,
    agentId: target.agentId,
    ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
  };
  return { sessions: buildSessionCatalogRows([candidate]) };
}

function readSessionCatalog(
  req: IncomingMessage,
): { ok: true; payload: { sessions: unknown[]; nextCursor?: string } } | { ok: false; message: string } {
  const requestUrl = getRequestUrl(req);
  const exactSessionKey = requestUrl.searchParams.get("sessionKey");
  if (exactSessionKey !== null) {
    const sessionKey = exactSessionKey.trim();
    if (!sessionKey) {
      return { ok: false, message: "sessionKey must be a non-empty string" };
    }
    return { ok: true, payload: readExactSessionCatalog(sessionKey) };
  }
  const cfg = loadConfig();
  const agentIds = listAgentIds(cfg);
  const requestedCursor = resolveCursor(req);
  const cursor = decodeSessionCatalogCursor(requestedCursor);
  if (!cursor) {
    return { ok: false, message: "invalid catalog cursor" };
  }
  let agentIndex = cursor.agentId ? agentIds.indexOf(cursor.agentId) : 0;
  if (agentIndex < 0) {
    return { ok: false, message: "catalog cursor no longer matches an agent" };
  }
  let offset = cursor.offset;
  const limit = resolveLimit(req, MAX_SESSION_CATALOG_LIMIT) ?? DEFAULT_SESSION_CATALOG_LIMIT;
  const maxRowsScanned = limit * MAX_SESSION_CATALOG_SCAN_MULTIPLIER;
  const candidates: SessionCatalogCandidate[] = [];
  let rowsScanned = 0;
  let agentsScanned = 0;

  while (
    candidates.length < limit &&
    agentIndex < agentIds.length &&
    rowsScanned < maxRowsScanned &&
    agentsScanned < MAX_SESSION_CATALOG_AGENT_SCANS
  ) {
    const agentId = agentIds[agentIndex];
    const storePath = resolveStorePath(cfg.session?.store, { agentId });
    const batchLimit = Math.min(limit - candidates.length + 1, maxRowsScanned - rowsScanned);
    const rows = SessionStore.list(storePath, { limit: batchLimit, offset });
    agentsScanned += 1;
    if (rows.length === 0) {
      agentIndex += 1;
      offset = 0;
      continue;
    }
    for (const row of rows) {
      offset += 1;
      rowsScanned += 1;
      const sessionId = row.entry.sessionId?.trim();
      if (!sessionId) {
        continue;
      }
      const sessionKey = canonicalSessionKey(agentId, row.sessionKey, cfg.session?.mainKey);
      candidates.push({
        sessionKey,
        sessionId,
        updatedAt: row.entry.updatedAt ?? 0,
        title: typeof row.entry.title === "string" && row.entry.title.trim() ? row.entry.title.trim() : null,
        excluded: isExcludedFromSearch(sessionKey, sessionId),
        storePath,
        agentId,
        ...(row.entry.sessionFile ? { sessionFile: row.entry.sessionFile } : {}),
      });
      if (candidates.length >= limit) {
        break;
      }
    }
    if (rows.length < batchLimit) {
      agentIndex += 1;
      offset = 0;
    }
  }

  const nextCursor =
    agentIndex < agentIds.length
      ? encodeSessionCatalogCursor({ version: 1, agentId: agentIds[agentIndex], offset })
      : undefined;
  const sessions = buildSessionCatalogRows(candidates);
  return {
    ok: true,
    payload: { sessions, ...(nextCursor ? { nextCursor } : {}) },
  };
}

async function authorizeSessionReaderRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  opts: {
    auth: ResolvedGatewayAuth;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
  };
  allowGatewayAuth: boolean;
}): Promise<{ ok: true; isOwner: boolean; platformCaller?: Readonly<{ actor: string }> } | { ok: false }> {
  const cfg = loadConfig();
  const token = getBearerToken(params.req); // secret-scan-ok: request reference only
  const authResult = await authorizeHttpGatewayConnect({
    auth: params.opts.auth,
    connectAuth: token ? { token, password: token } : null,
    req: params.req,
    trustedProxies: params.opts.trustedProxies ?? cfg.gateway?.trustedProxies,
    allowRealIpFallback: params.opts.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
    rateLimiter: params.opts.rateLimiter,
    requiredApiKeyScope: "history.read",
    allowGatewayAuth: params.allowGatewayAuth,
    ...(params.allowGatewayAuth
      ? {
          platformCallerScope: READ_SCOPE,
          platformCallerRoute: "GET /sessions/:sessionKey/history",
        }
      : {}),
  });
  if (authResult.ok) {
    return {
      ok: true,
      isOwner: isOwnerVisibilityHttpAuth(authResult),
      ...(authResult.method === "platform-caller" ? { platformCaller: { actor: authResult.user ?? "" } } : {}),
    };
  }
  sendGatewayAuthFailure(params.res, authResult);
  return { ok: false };
}

function sseWrite(res: ServerResponse, event: string, payload: unknown): void {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export async function handleSessionHistoryHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    auth: ResolvedGatewayAuth;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
  },
): Promise<boolean> {
  const route = resolveSessionReaderRoute(req);
  if (route === null) {
    return false;
  }
  if ("sessionKey" in route && !route.sessionKey) {
    sendInvalidRequest(res, "invalid session key");
    return true;
  }
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, "GET");
    return true;
  }

  const authorized = await authorizeSessionReaderRequest({
    req,
    res,
    opts,
    allowGatewayAuth: route.kind === "history",
  });
  if (!authorized.ok) {
    return true;
  }

  if (route.kind === "catalog") {
    const catalog = readSessionCatalog(req);
    if (!catalog.ok) {
      sendInvalidRequest(res, catalog.message);
    } else {
      // Tells the indexer this gateway marks the rows search leaves out
      // (`searchable: false`, `withSpeakerKind`), so its index-version 6
      // rebuild runs only against a gateway that does, whichever rolls first.
      sendJson(res, 200, { ...catalog.payload, searchableMarks: true });
    }
    return true;
  }

  const cfg = loadConfig();
  const sessionKey = route.sessionKey;

  const target = resolveGatewaySessionStoreTarget({ cfg, key: sessionKey });
  const entry = target.storeKeys.map((key) => SessionStore.get(target.storePath, key)).find(Boolean);
  // Software platform callers (D-1126): own conversations only, checked BEFORE the 404 branch so
  // missing, operator-owned, and other-actor sessions return the exact same 403 manage-is-a-persons.
  if (authorized.platformCaller) {
    const access = checkPlatformCallerSessionReadAccess({
      cfg,
      actor: authorized.platformCaller.actor,
      sessionKey,
      canonicalKey: target.canonicalKey,
      entry,
    });
    if (!access.ok) {
      sendPlatformCallerManageHttpError(res, access.message);
      return true;
    }
  }
  if (!entry?.sessionId) {
    sendJson(res, 404, {
      ok: false,
      error: {
        type: "not_found",
        message: `Session not found: ${sessionKey}`,
      },
    });
    return true;
  }
  if (route.kind === "reports") {
    const reports = listSessionCompactionReports(target.canonicalKey).map((report) => {
      const redacted = redactRunNoticeUrlInText(report.report);
      return redacted === report.report ? report : { ...report, report: redacted };
    });
    sendJson(res, 200, {
      sessionKey: target.canonicalKey,
      reports,
      eventuallyConsistent: true,
    });
    return true;
  }
  const requestedLimit = resolveLimit(req);
  const limit = requestedLimit ?? MAX_SESSION_HISTORY_LIMIT;
  const cursor = resolveCursor(req);
  const after = resolveAfter(req);
  if (after === null) {
    sendInvalidRequest(res, "after must be a non-negative integer");
    return true;
  }
  if (after !== undefined && cursor !== undefined) {
    sendInvalidRequest(res, "after and cursor are mutually exclusive");
    return true;
  }
  const resolveTranscriptPath = () =>
    resolveSessionTranscriptCandidates(entry.sessionId, target.storePath, entry.sessionFile, target.agentId).find(
      (candidate) => fs.existsSync(candidate),
    );
  const readCurrentHistory = () =>
    paginateSessionMessages(
      entry.sessionId,
      resolveTranscriptPath(),
      limit,
      cursor,
      after,
      entry.playerOneSessionVersion,
      authorized.isOwner,
    );
  const history = await readCurrentHistory();

  const transcriptCandidates = new Set(
    resolveSessionTranscriptCandidates(entry.sessionId, target.storePath, entry.sessionFile, target.agentId)
      .map((candidate) => canonicalizePath(candidate))
      .filter((candidate): candidate is string => typeof candidate === "string"),
  );

  if (!shouldStreamSse(req)) {
    sendJson(res, 200, {
      sessionKey: target.canonicalKey,
      ...history,
    });
    return true;
  }

  let sentHistory = history;
  setSseHeaders(res);
  res.write("retry: 1000\n\n");
  sseWrite(res, "history", {
    sessionKey: target.canonicalKey,
    ...sentHistory,
  });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": keepalive\n\n");
    }
  }, 15_000);

  let sseClosed = false;
  let sseRefreshing = false;
  let sseRefreshPending = false;
  const triggerSseHistoryRefresh = () => {
    if (sseClosed || res.writableEnded) {
      return;
    }
    if (sseRefreshing) {
      sseRefreshPending = true;
      return;
    }
    sseRefreshing = true;
    void (async () => {
      try {
        do {
          sseRefreshPending = false;
          if (sseClosed || res.writableEnded) {
            return;
          }
          sentHistory = await readCurrentHistory();
          if (sseClosed || res.writableEnded) {
            return;
          }
          sseWrite(res, "history", {
            sessionKey: target.canonicalKey,
            ...sentHistory,
          });
        } while (sseRefreshPending && !sseClosed && !res.writableEnded);
      } catch (error) {
        // Transcript vanished or changed while the SSE client disconnected.
        if (!sseClosed && !res.writableEnded) {
          log.warn(
            `evt=sessions_history_sse_refresh_failed sessionKey=${target.canonicalKey} error=${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        sseRefreshing = false;
      }
    })();
  };

  const unsubscribe = onSessionTranscriptUpdate((update) => {
    if (sseClosed || res.writableEnded) {
      return;
    }
    const updatePath = canonicalizePath(update.sessionFile);
    if (!updatePath || !transcriptCandidates.has(updatePath)) {
      return;
    }
    if (update.message !== undefined && typeof update.messageId === "string" && update.messageId.trim()) {
      const messageSeq =
        typeof update.messageSeq === "number" && Number.isSafeInteger(update.messageSeq) && update.messageSeq > 0
          ? update.messageSeq
          : undefined;
      const rawNextMessage = redactRunNoticeMessage(
        attachPlayerOneTranscriptMeta(stripEnvelopeFromMessage(update.message), {
          ...(typeof update.messageId === "string" ? { id: update.messageId } : {}),
          ...(messageSeq === undefined ? {} : { seq: messageSeq }),
        }),
      );
      let nextMessage = rawNextMessage;
      if (!authorized.isOwner) {
        const filtered = filterTranscriptMessageForNonOwner(rawNextMessage);
        if (filtered.drop) {
          return;
        }
        nextMessage = filtered.message;
      }
      if (requestedLimit === undefined && cursor === undefined) {
        sseWrite(res, "message", {
          sessionKey: target.canonicalKey,
          message: nextMessage,
          ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
          ...(messageSeq === undefined ? {} : { messageSeq }),
        });
        return;
      }
    }
    triggerSseHistoryRefresh();
  });

  const cleanup = () => {
    sseClosed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("finish", cleanup);
  return true;
}
