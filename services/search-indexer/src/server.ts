import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CURRENT_INDEX_VERSION,
  readIndexVersion,
  type Database,
} from "./db.js";
import { createWorkspaceRootResolver, readJobTaskDocuments, iterateWorkspaceScopes } from "./sources/plugin-db.js";
import {
  enrichWorkspaceDocumentsWithContent,
  WORKSPACE_CONTENT_VERSION,
  WORKSPACE_CONTENT_VERSION_CURSOR,
} from "./sources/workspace-content.js";
import {
  readPlayerOneAgentDocuments,
  readPlayerOneSkillDocuments,
  type PlayerOneAgentDocuments,
  type PlayerOneSkillDocuments,
} from "./sources/player-one.js";
import type { SearchIndexerConfig } from "./config.js";
import { handleVectorRoute, readVectorRequest } from "./vector-routes.js";
import { searchVectors } from "./vectors.js";
import { SearchBusyError, SearchTimeoutError, type SearchRunner } from "./search-runner.js";
import { classifyFailure, failureCode } from "./failure-policy.js";
import {
  createGatewayHistoryReader,
  type GatewayHistoryReader,
} from "./gateway-client.js";
import {
  clearSessionScopeReindexCursor,
  finalizeFullSessionReindex,
  hasPendingFullSessionReindex,
  MAX_ERROR_SAMPLES,
  recordSyncError,
  SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE,
  streamGatewaySessions,
  syncErrorSummary,
  syncRunSummary,
  syncGatewaySessionByKey,
  type SessionSyncCounters,
} from "./session-sync.js";
import {
  beginRun,
  classifyDocumentsToUpsert,
  clearIndexFailure,
  completeRun,
  countIndexFailures,
  countScopeDocuments,
  createRunId,
  deleteScopeDocumentIds,
  deleteScopeRows,
  deleteStaleDocumentRows,
  deleteSyncCursor,
  discardRun,
  hashDocument,
  listDistinctScopeKeys,
  listIndexFailures,
  loadDocumentStatesByIds,
  loadScopeDocumentStates,
  recordRunProgress,
  upsertDocumentRows,
  writeMetaCursorValue,
  type IndexFailure,
} from "./tracking.js";
import type { SearchDocument, SearchRunStats } from "./types.js";

// ---------------------------------------------------------------------------
// Version
// ---------------------------------------------------------------------------

const BUILD_VERSION = (() => {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(process.cwd(), "build-info.json"), "utf-8"));
    const v = info?.version;
    if (v && v !== "0.0.0") return v;
  } catch { /* no build-info.json in dev */ }
  const now = new Date();
  return `${now.getMonth() + 1}.${now.getDate()}.${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
})();

// ---------------------------------------------------------------------------
// Event-loop helpers
// ---------------------------------------------------------------------------

/** Yield back to the event loop so HTTP handlers can interleave with long work. */
function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function readPositiveIntEnv(envName: string, fallback: number): number {
  const raw = process.env[envName];
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const PROFILE_SEARCH = process.env.SEARCH_INDEXER_PROFILE_SEARCH === "1";
const SLOW_SEARCH_MS = readPositiveIntEnv("SEARCH_INDEXER_SLOW_SEARCH_MS", 250);
// Disk reclaim (FTS optimize + VACUUM) after a full reindex. Off by default because it spikes
// and holds memory; opt in where disk matters more than peak memory.
const RECLAIM_ON_FULL = process.env.SEARCH_INDEXER_RECLAIM_ON_FULL === "1";
// How often a running sweep publishes its counters to its run row. Work-driven, not a timer:
// the sweep reports after a unit of work, and this only throttles how many of those reports
// reach SQLite.
const PROGRESS_INTERVAL_MS = readPositiveIntEnv("SEARCH_INDEXER_PROGRESS_INTERVAL_MS", 2_000);
// How many of a run's error samples (MAX_ERROR_SAMPLES, five) are kept for the sessions'
// own, when they have that many. Everything else a run reads (jobs, workspaces, agents,
// skills) comes first, and the samples are first come, first kept, so a few unreadable
// workspaces and bad agent files would otherwise take every one, and each session that
// failed to index would show only as "+N more". The hourly run sets the earlier samples
// aside while the sessions run and fits them around the sessions' afterwards
// (mergeEarlierErrorSamples). Capped at the sample count, so that lowering it cannot
// leave the earlier sources a negative share.
const SESSION_ERROR_SAMPLES_RESERVED = Math.min(3, MAX_ERROR_SAMPLES);

// ---------------------------------------------------------------------------
// FTS5 search helpers
// ---------------------------------------------------------------------------

/** The most terms the any-word recall fallback ORs together. */
const OR_MAX_TERMS = 8;

/**
 * Convert user input to FTS5 MATCH syntax. Splits on non-alphanumeric (so punctuation like
 * "#" can't smuggle in a bare-number token), quotes each token, and prefix-wildcards the last
 * token ONLY when it is long enough to be selective. A short or numeric last token like "1"
 * must not become "1*" -- that prefix matches every token starting with 1 (ids, dates) and
 * floods results (this was the "mission #1" garbage). `orMode` ORs the terms (recall fallback).
 */
export function toFtsQuery(raw: string, orMode = false): string {
  const all = raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  // The any-word form is capped: each OR term adds its whole posting list to the set that
  // is ranked, so short tokens and bare numbers ("4", "0", "71" from "4.0.71") are dropped,
  // repeats are dropped, and at most OR_MAX_TERMS terms are kept. With nothing left, or when
  // the query had only one distinct word (the strict form already), there is no fallback;
  // one word left from several ("4.0.71 wedged" -> "wedged"*) is a real, cheap fallback.
  const tokens = orMode
    ? [...new Set(all.filter((tok) => tok.length >= 3 && !/^\p{N}+$/u.test(tok)))].slice(0, OR_MAX_TERMS)
    : all;
  if (tokens.length === 0 || (orMode && new Set(all).size < 2)) return "";

  const parts = tokens.map((tok, i) => {
    const last = i === tokens.length - 1;
    // Prefix only the last token, and only if it is >= 3 chars (avoids near-match-all prefixes).
    return last && tok.length >= 3 ? `"${tok}"*` : `"${tok}"`;
  });

  return parts.join(orMode ? " OR " : " ");
}

/**
 * Extract type = "..." filters so they can be folded into the FTS5 MATCH expression
 * (via the tags column) instead of being applied as a slow post-filter JOIN.
 */
function extractTypeFilters(type: string | undefined, filterParam: string | undefined): {
  typeValues: string[];
  remainingFilters: string[];
} {
  const typeValues: string[] = [];
  const remainingFilters: string[] = [];

  if (type) typeValues.push(type);

  if (filterParam) {
    // Match patterns like: type = "session" OR type = "session_message"
    // and extract the type values, leaving the rest as remaining filters
    const typePattern = /\(?(?:type\s*=\s*"(\w+)"(?:\s+OR\s+type\s*=\s*"(\w+)")*)\)?/gi;
    let remaining = filterParam;
    let match: RegExpExecArray | null;

    while ((match = typePattern.exec(filterParam)) !== null) {
      // Collect all type values from the match
      const fullMatch = match[0];
      const innerTypes = [...fullMatch.matchAll(/type\s*=\s*"(\w+)"/gi)];
      for (const m of innerTypes) {
        if (m[1]) typeValues.push(m[1]);
      }
      remaining = remaining.replace(fullMatch, "").trim();
    }

    // Clean up leftover AND/OR at the start/end
    remaining = remaining.replace(/^\s*AND\s+/i, "").replace(/\s+AND\s*$/i, "").trim();
    if (remaining) remainingFilters.push(remaining);
  }

  return { typeValues, remainingFilters };
}

type ParsedFilter = { sql: string; params: unknown[] };

/**
 * Parse Meilisearch-style filter strings into parameterised SQL WHERE clauses.
 * Supports: field = "value", field >= number, field <= number, AND, OR.
 */
function parseMeiliFilter(filter: string | string[] | undefined): ParsedFilter {
  if (!filter) return { sql: "", params: [] };

  const parts = Array.isArray(filter) ? filter : [filter];
  const clauses: string[] = [];
  const params: unknown[] = [];

  for (const part of parts) {
    const { sql, params: p } = parseSingleFilter(part.trim());
    if (sql) {
      clauses.push(`(${sql})`);
      params.push(...p);
    }
  }

  if (clauses.length === 0) return { sql: "", params: [] };
  return { sql: clauses.join(" AND "), params };
}

function parseSingleFilter(filter: string): ParsedFilter {
  if (!filter) return { sql: "", params: [] };

  const params: unknown[] = [];

  // Split on top-level AND/OR while preserving them as operators
  // Handle: type = "session" OR type = "session_message"
  // Handle: updated_at_ts >= 123 AND updated_at_ts <= 456
  let sql = filter.replace(
    /(\w+)\s*(=|>=|<=|!=|>|<)\s*("([^"]*)"|\d+(?:\.\d+)?)/g,
    (_match, field: string, op: string, value: string, quoted?: string) => {
      const col = `d.${field}`;
      if (quoted !== undefined) {
        params.push(quoted);
      } else {
        params.push(Number(value));
      }
      return `${col} ${op} ?`;
    },
  );

  // Clean up any remaining quoted operators
  sql = sql.replace(/\bAND\b/gi, "AND").replace(/\bOR\b/gi, "OR");

  return { sql, params };
}

/**
 * The id sets that make up one project's membership, as the runtime knows them.
 *
 * Membership lives in the runtime's `1p.db`, changes whenever a chat moves
 * project, and is deliberately NOT a column on the indexed documents: baking it
 * into a document would mean reindexing every affected row on each move.
 */
export type SearchMembership = {
  sessions?: string[];
  workspaces?: string[];
  jobs?: string[];
  agents?: string[];
};

/**
 * Translate a project's membership into a SQL predicate, so ranking and limiting
 * happen INSIDE the authorised set.
 *
 * Callers used to fetch a globally ranked page and drop the unauthorised rows
 * afterwards. That silently loses every authorised hit ranked below the fetch
 * cutoff -- on a real runtime, a project-scoped search for a term its own chats
 * are named after returned nothing at all (issue #258).
 *
 * The per-type mapping mirrors the runtime's own `filterSearchHitsForProject`
 * exactly, including the two boundary rules: skills are always visible, and a
 * type with no matching rule is not. An absent or empty id set therefore matches
 * nothing, which is the same answer an empty `Set.has()` gives.
 */
export function buildMembershipFilter(membership: SearchMembership | undefined): ParsedFilter {
  if (!membership) return { sql: "", params: [] };

  const params: unknown[] = [];
  const branches: string[] = [];

  // One bound JSON array per id set. SQLite materialises the json_each() subquery
  // once per statement, so this stays a single ephemeral index probe per row
  // rather than a re-parse of the array for every candidate.
  const idsIn = (column: string, ids: string[] | undefined): string | null => {
    if (!ids?.length) return null;
    params.push(JSON.stringify(ids));
    return `${column} IN (SELECT value FROM json_each(?))`;
  };

  const sessions = idsIn("d.session_key", membership.sessions);
  if (sessions) {
    branches.push(`(d.type IN ('session','session_message','compaction_report') AND ${sessions})`);
  }

  const jobs = idsIn("d.job_id", membership.jobs);
  if (jobs) branches.push(`(d.type IN ('job','task') AND ${jobs})`);

  const workspaces = idsIn("d.workspace_id", membership.workspaces);
  if (workspaces) branches.push(`(d.type = 'workspace_file' AND ${workspaces})`);

  // Agent documents identify themselves by either column, so both are checked --
  // the runtime-side filter reads `agent_id || source_id` for the same reason.
  const agentsById = idsIn("d.agent_id", membership.agents);
  const agentsBySource = idsIn("d.source_id", membership.agents);
  if (agentsById && agentsBySource) {
    branches.push(`(d.type = 'agent' AND (${agentsById} OR ${agentsBySource}))`);
  }

  // Skills are global catalogue rows, visible from inside every project.
  branches.push("d.type = 'skill'");

  return { sql: branches.join(" OR "), params };
}

/**
 * Workspace-only scope for searches without project membership: leaves non-workspace
 * document types untouched while restricting `workspace_file` rows to the authorised
 * workspace ids. An empty array excludes every `workspace_file` row.
 */
export function buildWorkspaceScopeFilter(workspaceIds: string[] | undefined): ParsedFilter {
  if (workspaceIds === undefined) return { sql: "", params: [] };
  if (workspaceIds.length === 0) {
    return { sql: "d.type != 'workspace_file'", params: [] };
  }
  return {
    sql: "d.type != 'workspace_file' OR d.workspace_id IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(workspaceIds)],
  };
}

/** Parse Meilisearch-style sort strings (e.g. "updated_at_ts:desc") into SQL ORDER BY. */
function parseSortClauses(sort: string[]): string {
  return sort.map((s) => {
    const [field, dir] = s.split(":");
    const direction = dir?.toLowerCase() === "asc" ? "ASC" : "DESC";
    return `d.${field} ${direction}`;
  }).join(", ");
}

/** The columns a search hit is built from, for the keyword search and the meaning search alike. */
const SEARCH_HIT_COLUMNS = `d.doc_id, d.type, d.source_id, d.title, substr(d.body, 1, 300) AS body,
          d.scope_key, d.created_at, d.updated_at, d.created_at_ts, d.updated_at_ts,
          d.job_id, d.run_id, d.task_id, d.agent_id,
          d.workspace_id, d.workspace_path, d.skill_key,
          d.session_key, d.session_title, d.lineage, d.seq,
          d.entry_id, d.entry_ts, d.turn_no, d.chunk_no, d.chunk_count,
          d.message_role, d.message_speaker, d.public_chat, d.message_created_at, d.tags`;

/** Build a search hit from a DB row, matching Meilisearch response shape. */
function formatHit(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.doc_id,
    type: row.type,
    source_id: row.source_id,
    title: row.title,
    body: truncate(row.body, 300),
    scope_key: row.scope_key ?? undefined,
    created_at: row.created_at ?? undefined,
    updated_at: row.updated_at ?? undefined,
    created_at_ts: row.created_at_ts ?? undefined,
    updated_at_ts: row.updated_at_ts ?? undefined,
    job_id: row.job_id ?? undefined,
    run_id: row.run_id ?? undefined,
    task_id: row.task_id ?? undefined,
    agent_id: row.agent_id ?? undefined,
    workspace_id: row.workspace_id ?? undefined,
    workspace_path: row.workspace_path ?? undefined,
    skill_key: row.skill_key ?? undefined,
    session_key: row.session_key ?? undefined,
    session_title: row.session_title ?? undefined,
    lineage: row.lineage ?? undefined,
    seq: row.seq ?? undefined,
    entry_id: row.entry_id ?? undefined,
    entry_ts: row.entry_ts ?? undefined,
    turn_no: row.turn_no ?? undefined,
    chunk_no: row.chunk_no ?? undefined,
    chunk_count: row.chunk_count ?? undefined,
    message_role: row.message_role ?? undefined,
    message_speaker: row.message_speaker ?? undefined,
    public_chat: row.public_chat ?? undefined,
    message_created_at: row.message_created_at ?? undefined,
    tags: row.tags ? JSON.parse(String(row.tags)) : undefined,
    // The keyword rank (weighted bm25, lower is better) and a meaning hit's cosine,
    // so the gateway can merge the two lists by score.
    score: typeof row.score === "number" ? row.score : undefined,
    vector_score: typeof row.vector_score === "number" ? row.vector_score : undefined,
    _formatted: {
      title: row.hl_title ?? row.title,
      body: row.hl_body ?? row.body,
      session_title: row.hl_session_title ?? row.session_title,
    },
  };
}

/**
 * Collapse chunk hits: when multiple chunks of the same entry match, keep only the first
 * best-ranked hit. The durable key is session_key + lineage + seq.
 */
export function deduplicateChunkHits(hits: Record<string, unknown>[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  for (const hit of hits) {
    if (hit.type !== "session_message" || hit.lineage == null || hit.seq == null) {
      out.push(hit);
      continue;
    }
    const key = JSON.stringify([hit.session_key, hit.lineage, hit.seq]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
}

/** One search's parameters, already read from the request: what crosses into the search process. */
export type SearchRequest = {
  query: string;
  type?: string;
  filterParam?: string;
  sort?: string[];
  limit: number;
  offset: number;
  membership?: SearchMembership;
  workspaceIds?: string[];
  vector?: unknown;
};

/**
 * Run one search against `db` and return the JSON response body. Synchronous and
 * CPU-bound: the server runs it in a search process it can kill (search-runner.ts),
 * so a slow statement cannot hold the server's own thread.
 */
export function runSearchQuery(db: Database, request: SearchRequest): string {
  const { query, type, filterParam, sort, limit, offset, membership, workspaceIds } = request;
  const profile = {
    buildMs: 0,
    sqlMs: 0,
    formatMs: 0,
    dedupMs: 0,
    jsonMs: 0,
  };
  const start = performance.now();
  const hasQuery = query.trim().length > 0;

  // Extract type filters and fold them into the FTS5 MATCH expression
  // so SQLite can use the FTS5 index for type filtering (avoids slow post-filter JOIN)
  const { typeValues, remainingFilters } = extractTypeFilters(type, filterParam);
  const ftsTypeClause = typeValues.length > 0
    ? typeValues.map((t) => `tags:${t}`).join(" OR ")
    : "";
  // Build the FTS MATCH expression. orMode flips the user terms from AND to OR (recall
  // fallback). The type clause is always ANDed so type filtering still constrains.
  const buildMatch = (orMode: boolean): string => {
    const userExpr = hasQuery ? toFtsQuery(query, orMode) : "";
    // No any-word form (see toFtsQuery's cap) means no fallback, never a type-only match.
    if (orMode && !userExpr) {
      return "";
    }
    if (userExpr && ftsTypeClause) return `(${userExpr}) AND (${ftsTypeClause})`;
    return userExpr || ftsTypeClause || "";
  };
  const combinedFts = buildMatch(false);
  const tokenCount = query.trim().split(/\s+/).filter(Boolean).length;
  const userFilter = parseMeiliFilter(remainingFilters.length > 0 ? remainingFilters : undefined);
  const membershipFilter = buildMembershipFilter(membership);
  const workspaceScopeFilter = membership ? { sql: "", params: [] } : buildWorkspaceScopeFilter(workspaceIds);
  // ANDed with the caller's own filter, so ranking and limiting both run inside
  // the authorised set instead of over a global page trimmed afterwards.
  const combinedFilters = [userFilter, membershipFilter, workspaceScopeFilter].filter((f) => f.sql.length > 0);
  const parsed: ParsedFilter =
    combinedFilters.length === 0
      ? { sql: "", params: [] }
      : {
          sql: combinedFilters.map((f) => `(${f.sql})`).join(" AND "),
          params: combinedFilters.flatMap((f) => f.params),
        };
  profile.buildMs = performance.now() - start;

  const SELECT_COLS = SEARCH_HIT_COLUMNS;

  const hasFts = combinedFts.length > 0;
  // Over-fetch to absorb chunk dedup; the JS recency tiebreak runs over this set.
  const fetchLimit = limit + Math.ceil(limit * 0.5);

  // Recency tiebreak in JS over the fetched rows. The SQL orders by weighted bm25
  // (search_fts.rank) only -- adding a secondary updated_at_ts to the SQL ORDER BY would
  // force a temp-b-tree sort of EVERY match (~100ms on broad queries), so we tiebreak the
  // small fetched set here instead.
  const orderByRecency = (rows: Array<Record<string, unknown>>): void => {
    if (sort?.length) return;
    rows.sort((a, b) => {
      const ra = Number(a.score ?? 0);
      const rb = Number(b.score ?? 0);
      if (ra !== rb) return ra - rb; // bm25: lower (more negative) is better
      return Number(b.updated_at_ts ?? 0) - Number(a.updated_at_ts ?? 0);
    });
  };

  // CROSS JOIN pins the join order: the MATCH runs once over the index and each match
  // is checked against the filter by rowid, and the rank, snippet and highlights are
  // computed only for rows that pass. Left to choose, SQLite drives a session_key
  // filter from its index and re-runs the whole MATCH (prefix expansion included) once
  // per row of the session: on a 75k-message chat that held the indexer for minutes.
  const runFts = (matchExpr: string): Array<Record<string, unknown>> => {
    const p: unknown[] = [matchExpr];
    let sql = `SELECT ${SELECT_COLS},
      search_fts.rank AS score,
      highlight(search_fts, 0, '<mark>', '</mark>') AS hl_title,
      snippet(search_fts, 1, '<mark>', '</mark>', '...', 48) AS hl_body,
      highlight(search_fts, 2, '<mark>', '</mark>') AS hl_session_title
    FROM search_fts
    CROSS JOIN search_documents d ON d.rowid = search_fts.rowid
    WHERE search_fts MATCH ?`;
    if (parsed.sql) { sql += ` AND (${parsed.sql})`; p.push(...parsed.params); }
    sql += sort?.length ? ` ORDER BY ${parseSortClauses(sort)}` : " ORDER BY search_fts.rank";
    sql += " LIMIT ? OFFSET ?";
    p.push(fetchLimit, offset);
    const rows = db.prepare(sql).all(...p) as Array<Record<string, unknown>>;
    orderByRecency(rows);
    return rows;
  };

  const sqlStart = performance.now();
  let rows: Array<Record<string, unknown>>;
  let usedOr = false;
  if (hasFts) {
    rows = runFts(combinedFts);
    // Recall fallback: strict AND on a multi-word query can be too narrow. If it
    // under-fills the page, retry with OR (any term) and use it when it finds more.
    if (hasQuery && tokenCount > 1 && deduplicateChunkHits(rows.map(formatHit)).length < limit) {
      const orMatch = buildMatch(true);
      if (orMatch && orMatch !== combinedFts) {
        const orRows = runFts(orMatch);
        if (orRows.length > rows.length) { rows = orRows; usedOr = true; }
      }
    }
  } else {
    const p: unknown[] = [];
    let sql = `SELECT ${SELECT_COLS}, NULL AS score, NULL AS hl_title, NULL AS hl_body, NULL AS hl_session_title FROM search_documents d WHERE 1=1`;
    if (parsed.sql) { sql += ` AND (${parsed.sql})`; p.push(...parsed.params); }
    sql += sort?.length ? ` ORDER BY ${parseSortClauses(sort)}` : " ORDER BY d.updated_at_ts DESC";
    sql += " LIMIT ? OFFSET ?";
    p.push(fetchLimit, offset);
    rows = db.prepare(sql).all(...p) as Array<Record<string, unknown>>;
  }
  profile.sqlMs = performance.now() - sqlStart;
  const formatStart = performance.now();
  const allHits = rows.map(formatHit);
  profile.formatMs = performance.now() - formatStart;
  const dedupStart = performance.now();
  const deduped = deduplicateChunkHits(allHits).slice(0, limit);
  profile.dedupMs = performance.now() - dedupStart;
  const processingTimeMs = Math.round(performance.now() - start);

  // Meaning search: the units nearest the query's vector, inside the same filter.
  // The gateway sends the vector only when the operator switched it on.
  let vectorHits: Array<Record<string, unknown>> | undefined;
  const vectorRequest = readVectorRequest(request.vector);
  if (vectorRequest) {
    try {
      vectorHits = searchVectors(db, {
        ...vectorRequest,
        columns: SELECT_COLS,
        filter: parsed,
        typeValues,
      }).map(formatHit);
    } catch (error) {
      console.error(`[search] meaning search failed: ${error instanceof Error ? error.message : String(error)}`);
      vectorHits = [];
    }
  }

  const jsonStart = performance.now();
  const result = {
    // The keyword rank goes out only beside meaning hits, for the gateway's merge: no other reader asks for it.
    hits: vectorRequest ? deduped : deduped.map(({ score: _score, ...hit }) => hit),
    ...(vectorHits ? { vectorHits } : {}),
    query,
    processingTimeMs,
    estimatedTotalHits: deduped.length,
    offset,
    limit,
  };
  const responseBody = JSON.stringify(result);
  profile.jsonMs = performance.now() - jsonStart;

  if (PROFILE_SEARCH || processingTimeMs >= SLOW_SEARCH_MS) {
    console.log(
      `[search-profile] total=${processingTimeMs}ms build=${Math.round(profile.buildMs)}ms `
        + `sql=${Math.round(profile.sqlMs)}ms format=${Math.round(profile.formatMs)}ms `
        + `dedup=${Math.round(profile.dedupMs)}ms json=${Math.round(profile.jsonMs)}ms `
        + `rows=${rows.length} hits=${deduped.length} fetchLimit=${fetchLimit} `
        + `fts=${hasFts ? "yes" : "no"} or=${usedOr} q=${JSON.stringify(query).slice(0, 120)}`,
    );
  }

  return responseBody;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

type ReindexResultPublic = {
  ok: boolean;
  indexed: number;
  deleted: number;
  /** Nothing changed and nothing failed. */
  skipped?: boolean;
  /** Non-fatal failures the run moved past (failed sessions, sources, scopes). */
  errors?: number;
  /** Sessions not read because an earlier failure's backoff has not run out. */
  heldBack?: number;
  /** The run's one-line summary of what it skipped, when it skipped anything. */
  summary?: string;
};

export function createServer(params: {
  config: SearchIndexerConfig;
  db: Database;
  gatewayReader?: GatewayHistoryReader;
  /** Called once per reindex run from the active-run slot, with the run's
   *  effective mode and outcome. Feeds the full-sweep retry scheduler (#424). */
  onReindexRunFinished?: (outcome: { runId: string; mode: "full" | "delta"; ok: boolean }) => void;
  /** Runs searches in a process it can kill at a deadline. Without one, searches run
   *  inline on this thread, unbounded (tests and tools only). */
  searchRunner?: Pick<SearchRunner, "run">;
}): http.Server & {
  runFullReindex: () => Promise<ReindexResultPublic>;
  runDeltaReindex: () => Promise<ReindexResultPublic>;
  runWorkspacesReindex: () => Promise<ReindexResultPublic>;
  isReindexRunning: () => boolean;
} {
  const gatewayReader = params.gatewayReader ?? createGatewayHistoryReader({
    baseUrl: params.config.gatewayUrl,
    apiKeyFile: params.config.gatewayApiKeyFile,
    timeoutMs: params.config.gatewayRequestTimeoutMs,
  });

  const resolveWorkspaceRoot = createWorkspaceRootResolver({
    pluginDbPath: params.config.pluginDbPath,
    workspaceBasePath: params.config.workspaceBasePath,
  });

  /** Enrich the workspace_file docs actually being upserted with bounded file content. */
  const enrichWorkspaceUpserts = (documents: SearchDocument[]): Promise<void> =>
    enrichWorkspaceDocumentsWithContent({
      documents,
      resolveRoot: resolveWorkspaceRoot,
      hashBaseDocument: hashDocument,
      log: (message) => console.log(message),
    });

  type ReindexMode = "full" | "delta";

  type ReindexResult = ReindexResultPublic & { runId: string };

  type ActiveReindex = {
    runId: string;
    mode: ReindexMode;
    promise: Promise<ReindexResult>;
  };

  type Counters = SessionSyncCounters;

  const newCounters = (): Counters => ({
    processed: 0,
    upserted: 0,
    deleted: 0,
    errors: 0,
    errorSamples: [],
    heldBack: 0,
  });

  const runStats = (counters: Counters): SearchRunStats => ({
    processed: counters.processed,
    upserted: counters.upserted,
    deleted: counters.deleted,
    errors: counters.errors,
    heldBack: counters.heldBack,
  });

  /**
   * A throttled publisher of a running sweep's counters. Long sweeps would otherwise leave
   * their run row on its opening zeros until completion, making a healthy multi-minute run
   * indistinguishable from a wedged one (issue #402). Each reporter is bound to one run.
   */
  function createProgressReporter(runId: string, counters: Counters): () => void {
    let lastProgressAt = 0;
    return () => {
      const now = Date.now();
      if (now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
      lastProgressAt = now;
      recordRunProgress({ db: params.db, runId, stats: runStats(counters) });
    };
  }

  let activeReindex: ActiveReindex | null = null;
  let sessionCatalogueSweepTail: Promise<void> = Promise.resolve();

  function serializeSessionCatalogueSweep<T>(task: () => Promise<T>): Promise<T> {
    const result = sessionCatalogueSweepTail.then(task);
    sessionCatalogueSweepTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Apply one complete scope: diff the produced documents against what is currently
   * indexed for that scope_key, upsert only the changed ones, and delete any that
   * disappeared. The whole scope is committed before the caller moves on, so peak memory
   * is one scope and a crash leaves all earlier scopes durably indexed.
   */
  async function applyScope(scopeKey: string, docs: SearchDocument[], counters: Counters, live: Set<string>, force = false, onProgress?: () => void): Promise<void> {
    live.add(scopeKey);
    normalizeDocumentsInPlace(docs);
    const existing = loadScopeDocumentStates(params.db, scopeKey);
    // A full rebuild forces re-upsert of every produced doc: it is the operation that
    // applies a new document shape (titles, fields, what's indexed), and those changes are
    // NOT reflected in the staleness_key (updated_at/rev), so the normal skip would wrongly
    // keep stale rows. Delta sweeps keep the staleness skip (fast). Either way activeIds is
    // the full produced set, so docs the new logic no longer emits are deleted as stale.
    const { activeIds, documentsToUpsert } = force
      ? { activeIds: new Set(docs.map((d) => d.id)), documentsToUpsert: docs }
      : classifyDocumentsToUpsert({ documents: docs, existingStates: existing });
    const staleIds = await deleteStaleDocumentRows({ db: params.db, activeIds, existingIds: existing });
    if (documentsToUpsert.length > 0) {
      // Content is read only for docs that are actually being written (post-classify), so
      // an unchanged workspace flush costs zero file reads.
      // Content is read only for docs that are actually being written (post-classify), so
      // an unchanged workspace flush costs zero file reads.
      if (scopeKey.startsWith("workspace_files:")) {
        await enrichWorkspaceUpserts(documentsToUpsert);
      }
      await upsertDocumentRows({ db: params.db, documents: documentsToUpsert });
    }
    counters.processed += docs.length;
    counters.upserted += documentsToUpsert.length;
    counters.deleted += staleIds.length;
    onProgress?.();
    await yieldEventLoop();
  }

  /**
   * {@link applyScope}, where a failure belongs to the scope: it is named in the
   * run summary, stays live so the orphan sweep keeps its documents, and the
   * run moves on. Only a failure of the index database itself ends the run.
   * Returns false when the scope failed, so a caller that vouches for every
   * scope it wrote (the workspace content marker) can hold back.
   */
  async function applyScopeIsolated(scopeKey: string, docs: SearchDocument[], counters: Counters, live: Set<string>, force = false, onProgress?: () => void): Promise<boolean> {
    try {
      await applyScope(scopeKey, docs, counters, live, force, onProgress);
      return true;
    } catch (error) {
      if (classifyFailure(error) === "run") throw error;
      live.add(scopeKey);
      recordSyncError(counters, `${failureCode(error)}:${scopeKey}`);
      return false;
    }
  }

  /** Close a scope run that threw, so its row does not sit at 'running' until the next restart. */
  function failScopeRun(runId: string, counters: Counters, error: unknown): void {
    completeRun({
      db: params.db,
      runId,
      status: "failed",
      stats: { ...runStats(counters), errors: counters.errors + 1 },
      errorText: error instanceof Error ? error.message : String(error),
    });
    invalidateAdminStatusCache();
  }

  /**
   * Record that a whole source could not be read (a broken plugin DB, a missing
   * 1p.json) and keep every scope it indexed before: the orphan sweep would
   * otherwise read the silence as "all of these were deleted".
   */
  function keepFailedSource(source: string, scopePrefixes: string[], counters: Counters, live: Set<string>): (error: unknown) => void {
    return (error) => {
      recordSyncError(counters, `source_failed:${source}:${failureCode(error)}`);
      for (const scopeKey of listDistinctScopeKeys(params.db)) {
        if (scopePrefixes.some((prefix) => scopeKey.startsWith(prefix))) live.add(scopeKey);
      }
    };
  }

  /** Delete whole scopes that are indexed but no longer produced by the crawl. */
  async function sweepOrphanScopes(
    live: Set<string>,
    counters: Counters,
    prefix?: string,
    excludedPrefix?: string,
    onProgress?: () => void,
  ): Promise<void> {
    for (const scopeKey of listDistinctScopeKeys(params.db)) {
      if (prefix && !scopeKey.startsWith(prefix)) continue;
      if (excludedPrefix && scopeKey.startsWith(excludedPrefix)) continue;
      if (live.has(scopeKey)) continue;
      counters.deleted += await deleteScopeRows({ db: params.db, scopeKey });
      onProgress?.();
      await yieldEventLoop();
    }
  }

  /** Mark every indexed scope under `prefix` live, so the orphan sweep leaves it as it is. */
  function keepScopes(live: Set<string>, prefix: string): void {
    for (const scopeKey of listDistinctScopeKeys(params.db)) {
      if (scopeKey.startsWith(prefix)) live.add(scopeKey);
    }
  }

  /** Count one error per bad agent file. The hourly run leaves the sessions their samples itself. */
  function recordAgentFileIssues(counters: Counters, issues: string[]): void {
    for (const issue of issues) recordSyncError(counters, issue);
  }

  /**
   * Put back the error samples recorded before the sessions (`earlier`), set aside
   * while the sessions ran, ahead of the sessions' own. The sessions keep up to
   * SESSION_ERROR_SAMPLES_RESERVED places and the earlier samples take the rest, so a
   * run whose sessions all indexed still names every earlier failure that fits. What
   * does not fit is still counted, in the summary's "+N more".
   */
  function mergeEarlierErrorSamples(counters: Counters, earlier: string[]): void {
    const sessions = counters.errorSamples;
    const sessionPlaces = Math.min(sessions.length, SESSION_ERROR_SAMPLES_RESERVED);
    const earlierKept = earlier.slice(0, MAX_ERROR_SAMPLES - sessionPlaces);
    sessions.splice(0, sessions.length, ...[...earlierKept, ...sessions].slice(0, MAX_ERROR_SAMPLES));
  }

  /**
   * Apply one `agent:<id>` scope per registered agent, without ever throwing for the
   * source. An agent whose file is there but unusable is named in the run summary and
   * keeps its last good document; a roster that cannot be read at all is named and keeps
   * every agent document; an agent whose document cannot be written is named and keeps
   * what it had. A deleted agent is simply not produced, and the caller's orphan sweep
   * removes its document. Only a failure of the index database itself is thrown.
   */
  async function applyAgentScopes(counters: Counters, live: Set<string>, force: boolean, onProgress?: () => void): Promise<void> {
    let agents: PlayerOneAgentDocuments;
    try {
      agents = readPlayerOneAgentDocuments({
        configPath: params.config.playerOneConfigPath,
        stateDir: params.config.playerOneStateDir,
      });
    } catch (error) {
      keepFailedSource("agents", ["agent:"], counters, live)(error);
      return;
    }
    recordAgentFileIssues(counters, agents.issues);
    for (const id of agents.keepIds) live.add(`agent:${id}`);
    for (const [scopeKey, docs] of groupByScope(agents.documents)) {
      await applyScopeIsolated(scopeKey, docs, counters, live, force, onProgress);
    }
  }

  /**
   * Apply one `skill:<name>` scope per skill found, without ever throwing for the
   * source, and keep every skill document the caller's sweep could otherwise delete
   * while the set found is not the whole set: when the source cannot be read at all,
   * and while any agent's file is unusable, because that agent's workspace (and the
   * skills only it holds) cannot be located. New and changed skills still apply, and
   * one that cannot be written is named and keeps what it had, as for agents.
   *
   * `reportAgentIssues` is for a caller that has not read the agents itself, so that
   * its run says why nothing was deleted; the hourly run has already named them.
   */
  async function applySkillScopes(
    counters: Counters,
    live: Set<string>,
    force: boolean,
    options: { onProgress?: () => void; reportAgentIssues?: boolean } = {},
  ): Promise<void> {
    let skills: PlayerOneSkillDocuments;
    try {
      skills = readPlayerOneSkillDocuments({
        configPath: params.config.playerOneConfigPath,
        stateDir: params.config.playerOneStateDir,
        configHome: params.config.playerOneConfigHome,
        homeDir: params.config.homeDir,
      });
    } catch (error) {
      keepFailedSource("skills", ["skill:"], counters, live)(error);
      return;
    }
    if (options.reportAgentIssues) recordAgentFileIssues(counters, skills.agentIssues);
    if (skills.failedAgentIds.length > 0) keepScopes(live, "skill:");
    for (const [scopeKey, docs] of groupByScope(skills.documents)) {
      await applyScopeIsolated(scopeKey, docs, counters, live, force, options.onProgress);
    }
  }

  /**
   * Streaming reindex. Processes sources scope-by-scope so the whole corpus is never held
   * in memory at once. `full` reprocesses every scope; `delta` skips sessions whose `rev`
   * is unchanged (the cheap periodic reconciliation).
   */
  async function runReindexTask(runId: string, mode: ReindexMode): Promise<ReindexResult> {
    const counters = newCounters();
    const live = new Set<string>();
    const force = mode === "full";
    beginRun({ db: params.db, runId, runType: mode === "delta" ? "incremental" : "full", source: "all" });
    invalidateAdminStatusCache();

    const reportProgress = createProgressReporter(runId, counters);

    // Every source and every scope fails on its own: it is named in the run
    // summary, keeps what it indexed before, and the run moves on to the next.
    // One unreadable directory or a plugin DB without its tasks table used to
    // end the run before a single session was read.
    let workspaceFailed = false;
    try {
      // Jobs + tasks: bounded metadata, grouped by scope_key.
      for (const [scopeKey, docs] of guardedSource(
        () => groupByScope(readJobTaskDocuments(params.config.pluginDbPath)),
        keepFailedSource("jobs", ["job:", "job_tasks:"], counters, live),
      )) {
        await applyScopeIsolated(scopeKey, docs, counters, live, force, reportProgress);
      }
      // Workspace files: streamed one workspace at a time.
      //
      // Since #535 this pass is load-bearing for workspace CORRECTNESS, not just
      // freshness. The plugin ships per-file patches (/ingest/patch), which cannot
      // vouch for the rows they do not carry, and relies on this hourly re-crawl of
      // every workspace from disk -- same documents as the plugin builds, applied
      // with stale delete and an orphan-scope sweep -- to heal whatever a patch
      // protocol can miss (a delete racing this very pass, a lost row). Nobody
      // lengthens the reconcile interval to save cost without replacing that net.
      const keepWorkspaces = keepFailedSource("workspaces", ["workspace_files:"], counters, live);
      for (const { scopeKey, documents, error } of guardedSource(
        () => iterateWorkspaceScopes(params.config.pluginDbPath, params.config.workspaceBasePath),
        (sourceError) => {
          workspaceFailed = true;
          keepWorkspaces(sourceError);
        },
      )) {
        if (error !== undefined) {
          workspaceFailed = true;
          live.add(scopeKey);
          recordSyncError(counters, `${failureCode(error)}:${scopeKey}`);
          continue;
        }
        if (!(await applyScopeIsolated(scopeKey, documents, counters, live, force, reportProgress))) {
          workspaceFailed = true;
        }
      }
      // Agents + skills: bounded, grouped by scope_key. Neither can fail the run, and a
      // source that cannot be read in full is named and deletes nothing it cannot see.
      await applyAgentScopes(counters, live, force, reportProgress);
      await applySkillScopes(counters, live, force, { onProgress: reportProgress });
      // Whole non-session scopes that vanished entirely, swept now, while `live` is still
      // what the sources say. After the sessions it would be minutes old (about three on
      // mai), and a scope the runtime pushed in the meantime -- an agent created during
      // the run, indexed by its own scope=agents post -- would be deleted as an orphan and
      // stay out of search until the next hourly run. Session orphan convergence is
      // handled by the complete catalogue sweep without keeping an O(N) in-memory set.
      await sweepOrphanScopes(live, counters, undefined, "session:", reportProgress);
      // Sessions: streamed per session, delta-aware (the memory-critical source).
      const earlierErrorSamples = counters.errorSamples.splice(0);
      await serializeSessionCatalogueSweep(
        () => streamGatewaySessions({
          db: params.db,
          reader: gatewayReader,
          mode,
          runId,
          paceMs: params.config.sessionPaceMs,
          counters,
          onProgress: reportProgress,
        }),
      );
      mergeEarlierErrorSamples(counters, earlierErrorSamples);

      completeRun({
        db: params.db,
        runId,
        status: "done",
        stats: runStats(counters),
        errorText: syncErrorSummary(counters),
      });
      if (force) finalizeFullSessionReindex(params.db);
      // A forced sweep rewrote every workspace_file doc through enrichment, so the
      // content-migration marker is satisfied without a separate workspaces sweep --
      // unless a workspace could not be crawled, whose docs were not rewritten.
      if (force && !workspaceFailed) writeMetaCursorValue(params.db, WORKSPACE_CONTENT_VERSION_CURSOR, String(WORKSPACE_CONTENT_VERSION));
      // Disk reclaim (FTS optimize + VACUUM) is OFF by default: it briefly spikes and holds
      // memory (~+120MB) and memory is the priority here. SQLite reuses freed pages internally
      // so the file plateaus rather than growing unbounded. Opt in with SEARCH_INDEXER_RECLAIM_ON_FULL=1
      // on hosts where reclaiming disk matters more than peak memory.
      if (force && RECLAIM_ON_FULL) reclaimDiskAfterFullReindex(params.db);
      invalidateAdminStatusCache();
      const summary = syncRunSummary(counters);
      return {
        ok: true,
        runId,
        indexed: counters.upserted,
        deleted: counters.deleted,
        // A run whose every read failed changed nothing either; it is not a quiet run.
        skipped: counters.upserted === 0 && counters.deleted === 0 && counters.errors === 0 && counters.heldBack === 0,
        errors: counters.errors,
        heldBack: counters.heldBack,
        ...(summary ? { summary } : {}),
      };
    } catch (error) {
      completeRun({
        db: params.db,
        runId,
        status: "failed",
        stats: { ...runStats(counters), errors: counters.errors + 1 },
        errorText: error instanceof Error ? error.message : String(error),
      });
      invalidateAdminStatusCache();
      throw error;
    }
  }

  function notifyRunFinished(outcome: { runId: string; mode: ReindexMode; ok: boolean }): void {
    // A faulty observer must degrade observation, never the indexer.
    try {
      params.onReindexRunFinished?.(outcome);
    } catch (error) {
      console.error(
        `[reindex] run-finished observer failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function ensureReindexRunning(mode: ReindexMode): ActiveReindex & { alreadyRunning: boolean } {
    if (activeReindex) {
      return { ...activeReindex, alreadyRunning: true };
    }

    const effectiveMode = mode === "delta" && (
      readIndexVersion(params.db) < CURRENT_INDEX_VERSION
      || hasPendingFullSessionReindex(params.db)
    )
      ? "full"
      : mode;
    const runId = createRunId();
    const promise = runReindexTask(runId, effectiveMode).finally(() => {
      if (activeReindex?.runId === runId) {
        activeReindex = null;
      }
    });
    // The HTTP trigger replies 202 and detaches from this promise, so without
    // a handler here a failed run is an unhandled rejection that kills the
    // whole service (observed on mai 2026-08-16: a mid-run runtime restart
    // aborted the run and the crash took the indexer down with it). The
    // failure is already recorded on the run row; awaiting callers still see
    // the rejection through their own await.
    promise.then(
      () => notifyRunFinished({ runId, mode: effectiveMode, ok: true }),
      (error) => {
        console.error(
          `[reindex] ${effectiveMode} run ${runId} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        notifyRunFinished({ runId, mode: effectiveMode, ok: false });
      },
    );
    activeReindex = { runId, mode: effectiveMode, promise };
    return { runId, mode: effectiveMode, promise, alreadyRunning: false };
  }

  async function runReindex(mode: ReindexMode): Promise<ReindexResultPublic> {
    const { promise } = ensureReindexRunning(mode);
    const { runId: _runId, ...result } = await promise;
    return result;
  }

  const runFullReindex = (): Promise<ReindexResultPublic> => runReindex("full");
  const runDeltaReindex = (): Promise<ReindexResultPublic> => runReindex("delta");

  let activeWorkspacesSweep: Promise<ReindexResultPublic> | null = null;

  /**
   * Forced sweep over workspace_file scopes only: re-crawls every workspace from local
   * disk, enriches with bounded content, and deletes orphaned workspace scopes. Never
   * touches session, job, agent or skill documents, and never talks to the runtime --
   * this is the content-migration path for indexes whose workspace docs predate content
   * indexing (see WORKSPACE_CONTENT_VERSION).
   */
  async function runWorkspacesReindexTask(runId: string): Promise<ReindexResultPublic> {
    const counters = newCounters();
    const live = new Set<string>();
    beginRun({ db: params.db, runId, runType: "scope", source: "workspaces" });
    invalidateAdminStatusCache();
    const reportProgress = createProgressReporter(runId, counters);

    try {
      let workspaceFailed = false;
      for (const { scopeKey, documents, error } of iterateWorkspaceScopes(params.config.pluginDbPath, params.config.workspaceBasePath)) {
        if (error !== undefined) {
          workspaceFailed = true;
          live.add(scopeKey);
          recordSyncError(counters, `${failureCode(error)}:${scopeKey}`);
          continue;
        }
        if (!(await applyScopeIsolated(scopeKey, documents, counters, live, true, reportProgress))) {
          workspaceFailed = true;
        }
      }
      await sweepOrphanScopes(live, counters, "workspace_files:", undefined, reportProgress);
      completeRun({
        db: params.db,
        runId,
        status: "done",
        stats: runStats(counters),
        errorText: syncErrorSummary(counters),
      });
      // A workspace that could not be crawled still holds pre-content docs, so
      // leave the marker unset and let the next boot run this sweep again.
      if (!workspaceFailed) {
        writeMetaCursorValue(params.db, WORKSPACE_CONTENT_VERSION_CURSOR, String(WORKSPACE_CONTENT_VERSION));
      }
      invalidateAdminStatusCache();
      return { ok: true, indexed: counters.upserted, deleted: counters.deleted };
    } catch (error) {
      completeRun({
        db: params.db,
        runId,
        status: "failed",
        stats: { ...runStats(counters), errors: counters.errors + 1 },
        errorText: error instanceof Error ? error.message : String(error),
      });
      invalidateAdminStatusCache();
      throw error;
    }
  }

  async function runWorkspacesReindex(): Promise<ReindexResultPublic> {
    if (activeWorkspacesSweep) return activeWorkspacesSweep;
    const task = (async () => {
      // A concurrent full/delta sweep writes the same scopes; run after it settles. If it
      // was a full sweep it also satisfied the content marker itself.
      if (activeReindex) await activeReindex.promise.catch(() => undefined);
      return runWorkspacesReindexTask(createRunId());
    })().finally(() => {
      activeWorkspacesSweep = null;
    });
    activeWorkspacesSweep = task;
    return task;
  }

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname !== "/admin/status") {
      console.log(`[http] ${req.method} ${url.pathname}${url.search}`);
    }

    if (req.method === "GET" && url.pathname === "/admin/status") {
      const status = getAdminStatus(params.db);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(status));
      return;
    }

    if (req.method === "POST" && url.pathname === "/admin/reindex/full") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        const { runId, alreadyRunning } = ensureReindexRunning("full");
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          accepted: true,
          alreadyRunning,
          runId,
        }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/replace") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        const body = await readJsonBody(req) as { scopeKey?: string; documents?: SearchDocument[] };
        const scopeKey = typeof body.scopeKey === "string" ? body.scopeKey.trim() : "";
        const documents = normalizeDocuments(Array.isArray(body.documents) ? body.documents : []);
        if (!scopeKey) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "scopeKey required" }));
          return;
        }

        const runId = createRunId();
        beginRun({ db: params.db, runId, runType: "replace", source: "replace" });

        for (const doc of documents) {
          doc.scope_key = scopeKey;
        }

        const existingStates = loadScopeDocumentStates(params.db, scopeKey);
        const { activeIds, documentsToUpsert } = classifyDocumentsToUpsert({
          documents,
          existingStates,
        });
        const staleIds = await deleteStaleDocumentRows({
          db: params.db,
          activeIds,
          existingIds: existingStates,
        });
        if (documentsToUpsert.length > 0) {
          if (scopeKey.startsWith("workspace_files:")) {
            await enrichWorkspaceUpserts(documentsToUpsert);
          }
          await upsertDocumentRows({ db: params.db, documents: documentsToUpsert });
        }
        if (documents.length === 0 && scopeKey.startsWith("session:")) {
          deleteSyncCursor(params.db, scopeKey);
          // A trashed session starts over: a same-rev restore is read in full,
          // not held back by a failure from before the trash.
          clearIndexFailure(params.db, scopeKey);
        }

        completeRun({
          db: params.db,
          runId,
          status: "done",
          stats: { processed: documents.length, upserted: documentsToUpsert.length, deleted: staleIds.length, errors: 0 },
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, scopeKey, indexed: documentsToUpsert.length, deleted: staleIds.length }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    // The partial verb (#535). /ingest/replace treats absence from the payload as
    // the deletion signal, so it can only ever carry a WHOLE scope: one changed file
    // in a 2,350-file workspace re-shipped all 2,350 documents to upsert one. Here
    // absence means nothing -- upserts are applied, deletes are explicit and scoped,
    // and the rest of the scope is left exactly as it was. No stale sweep, no orphan
    // sweep: a partial payload cannot vouch for what it does not carry. Do NOT route
    // this through deleteStaleDocumentRows when tidying "duplicate" code; that is
    // the whole difference between the two verbs, and the ingest-delta test's
    // intact-siblings assertion is the line that goes red.
    //
    // The response carries the scope's row count after applying, which the sender
    // compares against its own crawl: a disagreement is the cheap signal that the
    // indexer's copy has drifted and the whole scope should be re-asserted.
    if (req.method === "POST" && url.pathname === "/ingest/patch") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        const body = await readJsonBody(req) as { scopeKey?: string; upserts?: SearchDocument[]; deletes?: string[] };
        const scopeKey = typeof body.scopeKey === "string" ? body.scopeKey.trim() : "";
        if (!scopeKey) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "scopeKey required" }));
          return;
        }
        const upserts = normalizeDocuments(Array.isArray(body.upserts) ? body.upserts : []);
        // Delete ids go through the same normalisation as stored ids, or a workspace
        // path id (which is hashed on the way in) would never match its row.
        const deletes = (Array.isArray(body.deletes) ? body.deletes : [])
          .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          .map((id) => normalizeDocumentId(id.trim()));

        const runId = createRunId();
        beginRun({ db: params.db, runId, runType: "patch", source: "replace" });

        for (const doc of upserts) {
          doc.scope_key = scopeKey;
        }

        // Compare the documents we were given against THEIR stored state, not the
        // whole scope's: O(change), not O(scope). A re-sent unchanged document costs
        // nothing, so a conservative sender can over-send safely.
        const existingStates = loadDocumentStatesByIds(params.db, upserts.map((doc) => doc.id));
        const { documentsToUpsert } = classifyDocumentsToUpsert({ documents: upserts, existingStates });
        const deleted = await deleteScopeDocumentIds({ db: params.db, scopeKey, docIds: deletes });
        if (documentsToUpsert.length > 0) {
          if (scopeKey.startsWith("workspace_files:")) {
            await enrichWorkspaceUpserts(documentsToUpsert);
          }
          await upsertDocumentRows({ db: params.db, documents: documentsToUpsert });
        }
        const scopeCount = countScopeDocuments(params.db, scopeKey);

        completeRun({
          db: params.db,
          runId,
          status: "done",
          stats: { processed: upserts.length + deletes.length, upserted: documentsToUpsert.length, deleted, errors: 0 },
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, scopeKey, indexed: documentsToUpsert.length, deleted, scopeCount }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/ingest/reindex-scope") {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      try {
        const body = await readJsonBody(req) as {
          scope?: string;
          sessionKey?: string;
          agentId?: string;
        };
        const scope = typeof body.scope === "string" ? body.scope.trim() : "";
        if (!scope) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "scope required (session, agents, skills, sessions)" }));
          return;
        }

        const runId = createRunId();

        switch (scope) {
          case "session": {
            const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
            if (!sessionKey) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "sessionKey required for scope=session" }));
              return;
            }
            beginRun({ db: params.db, runId, runType: "scope", source: "session" });
            const counters = newCounters();
            let outcome: Awaited<ReturnType<typeof syncGatewaySessionByKey>>;
            try {
              // A session that fails to index is marked and this run is still
              // done; one whose earlier failure is still inside its backoff is held back.
              outcome = await syncGatewaySessionByKey({
                db: params.db,
                reader: gatewayReader,
                sessionKey,
                counters,
              });
              if (outcome === "held_back" || outcome === "still_failing") {
                // The runtime asks after every turn of an active chat. A held
                // back session did nothing, nor did one whose catalogue row
                // fails as it did last time (its mark already says so), and a
                // run row for each ask would push the hourly runs out of the
                // run history.
                discardRun(params.db, runId);
              } else {
                completeRun({
                  db: params.db,
                  runId,
                  status: "done",
                  stats: runStats(counters),
                  errorText: syncErrorSummary(counters),
                });
              }
            } catch (error) {
              completeRun({
                db: params.db,
                runId,
                status: "failed",
                stats: { ...runStats(counters), errors: counters.errors + 1 },
                errorText: error instanceof Error ? error.message : String(error),
              });
              throw error;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              ok: true,
              scope,
              scopeKey: `session:${sessionKey}`,
              outcome,
              indexed: counters.upserted,
              deleted: counters.deleted,
            }));
            return;
          }
          case "sessions": {
            beginRun({ db: params.db, runId, runType: "scope", source: "sessions" });
            const counters = newCounters();
            try {
              await serializeSessionCatalogueSweep(async () => {
                await streamGatewaySessions({
                  db: params.db,
                  reader: gatewayReader,
                  mode: "full",
                  runId,
                  paceMs: params.config.sessionPaceMs,
                  counters,
                  fullCursorSource: SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE,
                  onProgress: createProgressReporter(runId, counters),
                });
                clearSessionScopeReindexCursor(params.db);
              });
              completeRun({
                db: params.db,
                runId,
                status: "done",
                stats: runStats(counters),
                errorText: syncErrorSummary(counters),
              });
            } catch (error) {
              completeRun({
                db: params.db,
                runId,
                status: "failed",
                stats: { ...runStats(counters), errors: counters.errors + 1 },
                errorText: error instanceof Error ? error.message : String(error),
              });
              throw error;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, scope, indexed: counters.upserted, deleted: counters.deleted }));
            return;
          }
          case "agents": {
            // The hourly sweep's rules, not delete-all-then-insert: a bad agent file
            // keeps its document and an unreadable roster deletes none.
            beginRun({ db: params.db, runId, runType: "scope", source: "agents" });
            const counters = newCounters();
            const live = new Set<string>();
            try {
              await applyAgentScopes(counters, live, true);
              await sweepOrphanScopes(live, counters, "agent:");
              completeRun({
                db: params.db,
                runId,
                status: "done",
                stats: runStats(counters),
                errorText: syncErrorSummary(counters),
              });
            } catch (error) {
              failScopeRun(runId, counters, error);
              throw error;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, scope, indexed: counters.upserted, deleted: counters.deleted, errors: counters.errors }));
            return;
          }
          case "skills": {
            // The hourly sweep's rules, as for agents: an unreadable source or an agent
            // whose workspace cannot be located deletes no skill.
            beginRun({ db: params.db, runId, runType: "scope", source: "skills" });
            const counters = newCounters();
            const live = new Set<string>();
            try {
              await applySkillScopes(counters, live, true, { reportAgentIssues: true });
              await sweepOrphanScopes(live, counters, "skill:");
              completeRun({
                db: params.db,
                runId,
                status: "done",
                stats: runStats(counters),
                errorText: syncErrorSummary(counters),
              });
            } catch (error) {
              failScopeRun(runId, counters, error);
              throw error;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, scope, indexed: counters.upserted, deleted: counters.deleted, errors: counters.errors }));
            return;
          }
          case "workspaces": {
            // Single-flighted force sweep over workspace_file scopes only (local disk, no
            // runtime). Also the manual trigger for the content migration.
            const result = await runWorkspacesReindex();
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: result.ok, scope, indexed: result.indexed, deleted: result.deleted }));
            return;
          }
          default:
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `unknown scope: ${scope}` }));
            return;
        }
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }

    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/search") {
      // POST takes the same parameters as GET in a JSON body, and is the only way to
      // send a project's membership: a real project (549 sessions on the developer's
      // own runtime) serialises to ~41KB of ids, far past the header budget a GET
      // query string lives within.
      const body = (req.method === "POST" ? await readJsonBody(req) : {}) as Record<string, unknown>;
      const str = (key: string, param: string): string | undefined => {
        if (req.method === "POST") return typeof body[key] === "string" ? body[key] as string : undefined;
        return url.searchParams.get(param) ?? undefined;
      };
      const num = (key: string, param: string): number | undefined => {
        const raw = req.method === "POST" ? body[key] : url.searchParams.get(param);
        if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
        if (typeof raw === "string" && raw.trim()) return parseInt(raw, 10) || 0;
        return undefined;
      };

      const query = str("q", "q") ?? "";
      const type = str("type", "type");
      const filterParam = str("filter", "filter");
      const sortRaw = req.method === "POST" ? body.sort : url.searchParams.get("sort");

      const limitValue = num("limit", "limit");
      const limit = limitValue === undefined ? 25 : Math.min(Math.max(limitValue || 25, 1), 100);
      const offsetValue = num("offset", "offset");
      const offset = offsetValue === undefined ? 0 : Math.max(offsetValue, 0);
      const sortList = Array.isArray(sortRaw)
        ? sortRaw.filter((s): s is string => typeof s === "string")
        : typeof sortRaw === "string" ? sortRaw.split(",") : [];
      const sort = sortList.length
        ? sortList.map((s: string) => s.trim()).filter(Boolean)
        : undefined;

      const membershipRaw = req.method === "POST" ? body.membership : undefined;
      const membership = membershipRaw && typeof membershipRaw === "object"
        ? membershipRaw as SearchMembership
        : undefined;
      const workspaceIdsRaw = req.method === "POST" ? body.workspaceIds : undefined;
      const workspaceIds = Array.isArray(workspaceIdsRaw)
        ? workspaceIdsRaw.filter((id): id is string => typeof id === "string")
        : undefined;

      const request: SearchRequest = {
        query,
        type,
        filterParam,
        sort,
        limit,
        offset,
        membership,
        workspaceIds,
        vector: req.method === "POST" ? body.vector : undefined,
      };
      let responseBody: string;
      try {
        responseBody = params.searchRunner
          ? await params.searchRunner.run(request)
          : runSearchQuery(params.db, request);
      } catch (error) {
        // A search that ran out of time, or failed, answers an error; it never takes
        // the server down or holds the next request.
        const timedOut = error instanceof SearchTimeoutError;
        const busy = error instanceof SearchBusyError;
        console.error(`[search] ${timedOut ? "timed out" : busy ? "refused, busy" : "failed"}: ${error instanceof Error ? error.message : String(error)}`);
        res.writeHead(timedOut ? 504 : busy ? 503 : 500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: timedOut ? "search_timeout" : busy ? "search_busy" : "search_failed" }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(responseBody);
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/vectors/")) {
      if (!isAuthorized(req, params.config)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      await handleVectorRoute(url.pathname, await readJsonBody(req), params.db, res);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "not_found" }));
  };

  const server = http.createServer((req, res) => {
    // One bad request (an unparseable body, a failing statement) answers 500; it never
    // becomes an unhandled rejection that takes the process and every other caller down.
    handleRequest(req, res).catch((error: unknown) => {
      console.error(`[http] ${req.method} ${req.url?.split("?")[0]} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (res.writableEnded) {
        return;
      }
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "internal_error" }));
    });
  });

  return Object.assign(server, {
    runFullReindex,
    runDeltaReindex,
    runWorkspacesReindex,
    isReindexRunning: () => activeReindex !== null,
  });
}

/**
 * Reclaim disk and tighten the index after a full rebuild. A big delete (e.g. dropping all
 * tool-result rows) only frees pages *inside* the SQLite file; VACUUM returns them to the OS,
 * the FTS5 'optimize' merges index segments (clears delete tombstones, speeds queries), and a
 * truncating WAL checkpoint shrinks the -wal sidecar. Best-effort: failures are logged, never
 * fatal to the reindex. VACUUM briefly takes an exclusive lock, acceptable post-rebuild.
 */
function reclaimDiskAfterFullReindex(db: Database): void {
  try {
    db.exec("INSERT INTO search_fts(search_fts) VALUES('optimize')");
  } catch (err) {
    console.error(`[reindex] FTS optimize failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (err) {
    console.error(`[reindex] VACUUM failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Iterate a source, handing a failure to READ it to `onError` and ending
 * there. A failure in the caller's loop body is not caught: it is the
 * caller's to classify.
 */
function* guardedSource<T>(open: () => Iterable<T>, onError: (error: unknown) => void): Generator<T> {
  let iterator: Iterator<T>;
  try {
    iterator = open()[Symbol.iterator]();
  } catch (error) {
    onError(error);
    return;
  }
  try {
    for (;;) {
      let step: IteratorResult<T>;
      try {
        step = iterator.next();
      } catch (error) {
        onError(error);
        return;
      }
      if (step.done) return;
      yield step.value;
    }
  } finally {
    // Close the source (the plugin DB handle) when the caller stops early.
    iterator.return?.();
  }
}

/** Group documents by their scope_key so each scope can be diffed and applied independently. */
function groupByScope(docs: SearchDocument[]): Map<string, SearchDocument[]> {
  const groups = new Map<string, SearchDocument[]>();
  for (const doc of docs) {
    const key = doc.scope_key ?? `doc:${doc.id}`;
    const group = groups.get(key);
    if (group) group.push(doc);
    else groups.set(key, [doc]);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Admin status (cached to avoid COUNT(*) scans on every request)
// ---------------------------------------------------------------------------

const ADMIN_STATUS_CACHE_MS = 5_000;
const MAX_ADMIN_FAILURES = 100;
const FAILURE_RETRY_POLICY =
  "a failed session is not read again until nextRetryAt passes, even if it changes (1h after the first failure, "
  + "doubling to a day); a forced full or sessions reindex that starts a new sweep clears every mark and reads "
  + "them all again, but one that resumes an unfinished sweep (one a gateway outage ended, say) keeps the marks, "
  + "as does the hourly run that finishes such a sweep, so force it again once that sweep has finished; "
  + "kind catalog is the session catalogue, retried every run until a walk completes";
let adminStatusCache: { at: number; value: Record<string, unknown> } | null = null;

function invalidateAdminStatusCache(): void {
  adminStatusCache = null;
}

function getAdminStatus(db: Database): Record<string, unknown> {
  if (adminStatusCache && Date.now() - adminStatusCache.at < ADMIN_STATUS_CACHE_MS) {
    return adminStatusCache.value;
  }
  const value = computeAdminStatus(db);
  adminStatusCache = { at: Date.now(), value };
  return value;
}

function computeAdminStatus(db: Database): Record<string, unknown> {
  const documentsRow = db.prepare(`
    SELECT COUNT(*) AS total_documents, MAX(indexed_at) AS last_indexed_at
    FROM search_documents
  `).get();

  const runsRow = db.prepare(`
    SELECT
      COUNT(*) AS total_runs,
      SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS successful_runs,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_runs,
      MAX(finished_at) AS last_finished_at
    FROM search_sync_runs
  `).get();

  const lastRunRow = db.prepare(`
    SELECT id, run_type, source, status, started_at, finished_at, progress_at,
      processed_count, upserted_count, deleted_count, error_count, held_back_count, error_text
    FROM search_sync_runs ORDER BY started_at DESC LIMIT 1
  `).get();

  const typeRows = db.prepare(`
    SELECT type, COUNT(*) AS total FROM search_documents GROUP BY type ORDER BY type ASC
  `).all();

  // Matches what the pruner keeps (pruneOldRuns holds the latest 50), so the
  // page can show every run that still exists rather than an arbitrary subset
  // of them.
  const recentRunRows = db.prepare(`
    SELECT id, run_type, source, status, started_at, finished_at, progress_at,
      processed_count, upserted_count, deleted_count, error_count, held_back_count, error_text
    FROM search_sync_runs ORDER BY started_at DESC LIMIT 50
  `).all();

  const documentsByType = Object.fromEntries(
    typeRows.map((row) => [stringValue(row.type) ?? "unknown", numberValue(row.total)]),
  );

  return {
    ok: true,
    version: BUILD_VERSION,
    indexName: "fts5",
    documents: {
      total: numberValue(documentsRow?.total_documents),
      lastIndexedAt: stringValue(documentsRow?.last_indexed_at),
      byType: documentsByType,
    },
    runs: {
      total: numberValue(runsRow?.total_runs),
      successful: numberValue(runsRow?.successful_runs),
      failed: numberValue(runsRow?.failed_runs),
      lastFinishedAt: stringValue(runsRow?.last_finished_at),
      latest: lastRunRow ? mapRunRow(lastRunRow) : null,
      recent: recentRunRows.map(mapRunRow),
    },
    // Items the sweeps could not index. Keys, codes and times only: this page
    // is unauthenticated, so no titles, message text or paths.
    failures: {
      total: countIndexFailures(db),
      retryPolicy: FAILURE_RETRY_POLICY,
      items: listIndexFailures(db, MAX_ADMIN_FAILURES).map(mapIndexFailure),
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mapRunRow(row: Record<string, unknown>) {
  return {
    id: stringValue(row.id),
    runType: stringValue(row.run_type),
    source: stringValue(row.source),
    status: stringValue(row.status),
    startedAt: stringValue(row.started_at),
    finishedAt: stringValue(row.finished_at),
    // When the counters below last moved. On a `running` run this is the difference between
    // "still working" and "wedged"; the counters alone cannot say (issue #402).
    progressAt: stringValue(row.progress_at),
    processedCount: numberValue(row.processed_count),
    upsertedCount: numberValue(row.upserted_count),
    deletedCount: numberValue(row.deleted_count),
    errorCount: numberValue(row.error_count),
    // Sessions the run did not read because an earlier failure's backoff had not run out.
    heldBackCount: numberValue(row.held_back_count),
    errorText: stringValue(row.error_text),
  };
}

function mapIndexFailure(failure: IndexFailure) {
  const separator = failure.scopeKey.indexOf(":");
  return {
    kind: separator > 0 ? failure.scopeKey.slice(0, separator) : "unknown",
    key: separator > 0 ? failure.scopeKey.slice(separator + 1) : failure.scopeKey,
    code: failure.errorCode,
    rev: failure.itemRev,
    attempts: failure.attempts,
    firstFailedAt: failure.firstFailedAt,
    lastFailedAt: failure.lastFailedAt,
    nextRetryAt: failure.nextRetryAt,
  };
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function truncate(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  if (value.length <= maxLen) return value;
  return value.slice(0, maxLen);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (value instanceof Date) return value.toISOString();
  return undefined;
}

function isoToEpoch(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function normalizeDocuments(documents: SearchDocument[]): SearchDocument[] {
  return documents.map((doc) => ({
    ...doc,
    id: normalizeDocumentId(doc.id),
    created_at_ts: doc.created_at_ts ?? isoToEpoch(doc.created_at),
    updated_at_ts: doc.updated_at_ts ?? isoToEpoch(doc.updated_at ?? doc.message_created_at),
  }));
}

export function normalizeDocumentsInPlace(documents: SearchDocument[]): void {
  for (const doc of documents) {
    doc.id = normalizeDocumentId(doc.id);
    doc.created_at_ts = doc.created_at_ts ?? isoToEpoch(doc.created_at);
    doc.updated_at_ts = doc.updated_at_ts ?? isoToEpoch(doc.updated_at ?? doc.message_created_at);
  }
}

function normalizeDocumentId(value: string): string {
  if (/^[A-Za-z0-9_-]{1,511}$/.test(value)) {
    return value;
  }
  return `doc_${crypto.createHash("sha256").update(value).digest("hex")}`;
}

function isAuthorized(req: http.IncomingMessage, config: SearchIndexerConfig): boolean {
  if (!config.apiKey) return true;
  const header = req.headers.authorization;
  return header === `Bearer ${config.apiKey}`;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : {};
}
