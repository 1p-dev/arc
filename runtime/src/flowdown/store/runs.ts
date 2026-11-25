/**
 * Flowdown compiled-artifact runtime -- registry layer.
 *
 * Owns CRUD on the `flow_runs` and `flow_events` tables, plus the
 * transactional `applyTransition` helper that is the safe way to mutate a run.
 *
 * The old FLOW.md interpreter has been removed; these tables now back the v2
 * compiled-artifact runtime.
 */

import { randomUUID, randomBytes } from "crypto";
import type { SQLInputValue } from "node:sqlite";
import { emitFlowRunCancelled, emitFlowRunUpdated } from "../../infra/domain-events/publishers.js";
import { logWarn } from "../../logger.js";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  DEFAULT_FLOW_SHAPE,
  type FlowRun,
  type FlowRunStatus,
  type FlowShape,
  type FlowStepState,
  type FlowWaitState,
  type FlowRunTrigger,
  type FlowEvent,
  type FlowEventKind,
} from "../lib/types.js";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sql(value: unknown): SQLInputValue {
  return (value === undefined ? null : value) as SQLInputValue;
}

function nowIso(): string {
  return new Date().toISOString();
}

function nowMs(): number {
  return Date.now();
}

/**
 * ULID-like id generator. Node has no built-in ULID and we do not want
 * another dependency. This is a time-prefixed random id that sorts by
 * insertion time and is collision-resistant enough for our volume.
 */
export function newId(): string {
  const ts = Date.now().toString(36).padStart(10, "0");
  const rand = randomUUID().replace(/-/g, "").slice(0, 16);
  return `${ts}${rand}`;
}

/**
 * Mint a run's private key — an api-key-like secret that authenticates
 * anything acting AS or reporting TO the run from outside (flow_response,
 * one-shot webhooks, the run's capability). NEVER placed in a human channel.
 */
export function newRunKey(): string {
  return `frk_${randomBytes(24).toString("hex")}`;
}

/**
 * Mint a run's short, human-quotable code (e.g. "FL2483") for correlation —
 * safe to put in an email subject or quote to a person. It is a REFERENCE,
 * not an auth token. Digits only after the "FL" prefix so no random letters
 * can ever spell something offensive (operator constraint). Best-effort
 * uniqueness against currently-open runs; the matcher disambiguates the rest
 * by channel + sender. Generalises the concierge's FL#### scheme.
 */
export function newRunCode(): string {
  const db = getDb();
  const openClause = "status IN ('running','suspended','awaiting_child')";
  for (let attempt = 0; attempt < 12; attempt++) {
    const code = `FL${1000 + Math.floor(Math.random() * 9000)}`;
    const clash = db.prepare(`SELECT 1 FROM flow_runs WHERE runCode = ? AND ${openClause} LIMIT 1`).get(code);
    if (!clash) {
      return code;
    }
  }
  // Fallback: a wider 6-digit space, effectively collision-free at our volume.
  return `FL${100000 + Math.floor(Math.random() * 900000)}`;
}

// ---------------------------------------------------------------------------
// Row <-> object converters
// ---------------------------------------------------------------------------

function rowToRun(row: Record<string, unknown>): FlowRun {
  return {
    id: row.id as string,
    flowName: row.flowName as string,
    flowPath: row.flowPath as string,
    status: row.status as FlowRunStatus,
    parentRunId: (row.parentRunId as string) ?? null,
    callerStep: (row.callerStep as string) ?? null,
    depth: Number(row.depth ?? 0),
    currentStep: (row.currentStep as string) ?? null,
    activeDispatchId: (row.activeDispatchId as string) ?? null,
    currentAttempt: Number(row.currentAttempt ?? 0),
    inputs: JSON.parse((row.inputs as string) || "{}") as Record<string, unknown>,
    steps: JSON.parse((row.steps as string) || "{}") as Record<string, FlowStepState>,
    waitState: row.waitState ? (JSON.parse(row.waitState as string) as FlowWaitState) : null,
    triggeredBy: JSON.parse((row.triggeredBy as string) || "{}") as FlowRunTrigger,
    agentId: row.agentId as string,
    sessionId: row.sessionId as string,
    workspaceId: row.workspaceId as string,
    projectId: row.projectId as string,
    mode: ((row.mode as string) || "live") as FlowRun["mode"],
    shape: ((row.shape as string) || DEFAULT_FLOW_SHAPE) as FlowShape,
    // runKey is the run's PRIVATE secret. It is deliberately NOT hydrated onto
    // the FlowRun object so it can never ride along into a runtime / UI
    // response. Read it explicitly via getRunKey() when an auth check needs it.
    runCode: (row.runCode as string) ?? null,
    buildId: (row.buildId as string) ?? null,
    sourceHash: (row.sourceHash as string) ?? null,
    artifactSnapshot: row.artifactSnapshot ? JSON.parse(row.artifactSnapshot as string) : undefined,
    startedAt: row.startedAt as string,
    updatedAt: row.updatedAt as string,
    completedAt: (row.completedAt as string) ?? null,
    output: row.output ? JSON.parse(row.output as string) : undefined,
    terminalReason: (row.terminalReason as string) || undefined,
    eventCount: Number(row.eventCount ?? 0),
    errorCount: Number(row.errorCount ?? 0),
    retryCount: Number(row.retryCount ?? 0),
  };
}

function rowToEvent(row: Record<string, unknown>): FlowEvent {
  return {
    id: row.id as string,
    runId: row.runId as string,
    parentRunId: (row.parentRunId as string) ?? null,
    dispatchId: (row.dispatchId as string) ?? null,
    ts: Number(row.ts),
    kind: row.kind as FlowEventKind,
    step: (row.step as string) ?? null,
    attemptNo: row.attemptNo == null ? null : Number(row.attemptNo),
    payload: row.payload ? JSON.parse(row.payload as string) : {},
    triggeredBy: (row.triggeredBy as string) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Read queries
// ---------------------------------------------------------------------------

export function getRun(runId: string): FlowRun | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM flow_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
  return row ? rowToRun(row) : null;
}

export function getRunBySession(sessionId: string): FlowRun | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM flow_runs WHERE sessionId = ?").get(sessionId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRun(row) : null;
}

/**
 * Read a run's PRIVATE key (the api-key-like secret). Kept off the FlowRun
 * object on purpose (see rowToRun) so it cannot leak through list/get
 * responses. Use only where authenticating an inbound action AS this run
 * (flow_response / one-shot webhook). Never return the result to a human
 * channel. Returns null if the run is unknown or predates run identity.
 */
export function getRunKey(runId: string): string | null {
  const db = getDb();
  const row = db.prepare("SELECT runKey FROM flow_runs WHERE id = ?").get(runId) as
    | { runKey?: string | null }
    | undefined;
  return row?.runKey ?? null;
}

/** Look up a run by its short, human-quotable code (correlation, not auth). */
export function getRunByCode(runCode: string): FlowRun | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM flow_runs WHERE runCode = ? ORDER BY startedAt DESC LIMIT 1").get(runCode) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToRun(row) : null;
}

export interface ListRunsParams {
  workspaceId?: string;
  flowName?: string;
  /** Single status or list of statuses (OR'd together). */
  status?: FlowRunStatus | FlowRunStatus[];
  limit?: number;
  offset?: number;
  /**
   * Ordering. Default is startedAt DESC (newest first). "active-order" puts
   * live runs (NON_TERMINAL_RUN_STATUSES) first, then startedAt DESC -- the
   * server-owned ordering the Automations Hub aggregates across sources, so a
   * long-running run can never be paged below freshly-started terminal runs.
   */
  order?: "active-order";
  /** Canonical `<workspaceId>::<flowName>` identities allowed by project scope. */
  projectEntityIds?: readonly string[];
  /**
   * Called once for each stored row on this page that could not be read. The
   * row is skipped and the rest of the page is served; pass a collector when
   * the caller has somewhere to report the loss (`flow_runs_list` returns the
   * count). Every skip is also a warn log line naming the run.
   */
  onUnreadableRun?: (skipped: UnreadableRun) => void;
}

/** One stored row that could not be turned back into a `FlowRun`. */
export interface UnreadableRun {
  runId: string;
  error: string;
}

function buildListRunsWhere(params: ListRunsParams): { where: string; args: SQLInputValue[] } {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (params.workspaceId) {
    clauses.push("workspaceId = ?");
    args.push(params.workspaceId);
  }
  if (params.flowName) {
    clauses.push("flowName = ?");
    args.push(params.flowName);
  }
  if (params.status) {
    const statuses = Array.isArray(params.status) ? params.status : [params.status];
    if (statuses.length === 1) {
      clauses.push("status = ?");
      args.push(statuses[0]);
    } else if (statuses.length > 1) {
      const placeholders = statuses.map(() => "?").join(",");
      clauses.push(`status IN (${placeholders})`);
      args.push(...statuses);
    }
  }
  if (params.projectEntityIds) {
    if (params.projectEntityIds.length === 0) {
      clauses.push("1 = 0");
    } else {
      const placeholders = params.projectEntityIds.map(() => "?").join(",");
      clauses.push(`(workspaceId || '::' || flowName) IN (${placeholders})`);
      args.push(...params.projectEntityIds);
    }
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", args };
}

/**
 * Turn one page of rows back into runs, skipping any row that cannot be read.
 *
 * The int-9 probe of 0.3.211 (abnormality 4) found `flow_runs_list` on mai
 * answering `list_failed: Unterminated string in JSON at position 4497` for
 * every page of 400 rows or more, and `offset=200 limit=50` reproducing it
 * while `offset=250 limit=50` was clean: ONE stored run in the 200-250 band has
 * a truncated payload, `rowToRun` threw on it, and `rows.map(rowToRun)` lost
 * the entire page with it. A page of 400 could never be served again.
 *
 * One unreadable row costs that row. The reader gets everything it can read,
 * the skip is a warn line naming the run so the bad row can be found, and the
 * caller is told how many rows it is missing rather than left to assume the
 * page was complete -- silently short-changing a caller is the fault this whole
 * surface was fixed for once already.
 */
function readRunRows(rows: Record<string, unknown>[], onUnreadable?: (skipped: UnreadableRun) => void): FlowRun[] {
  const runs: FlowRun[] = [];
  for (const row of rows) {
    try {
      runs.push(rowToRun(row));
    } catch (e) {
      const runId = typeof row.id === "string" ? row.id : "<unknown>";
      const error = e instanceof Error ? e.message : String(e);
      logWarn(`flow-runs: skipped unreadable run ${runId}: ${error}`);
      onUnreadable?.({ runId, error });
    }
  }
  return runs;
}

export function listRuns(params: ListRunsParams = {}): FlowRun[] {
  const db = getDb();
  const { where, args } = buildListRunsWhere(params);
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);
  // active-order: live runs first (CASE on the status column), then startedAt
  // DESC. The status list is the same fixed set used everywhere else, inlined
  // as safe literals.
  const liveList = NON_TERMINAL_RUN_STATUSES.map((s) => `'${s}'`).join(",");
  const orderBy =
    params.order === "active-order"
      ? `ORDER BY (CASE WHEN status IN (${liveList}) THEN 0 ELSE 1 END), startedAt DESC`
      : "ORDER BY startedAt DESC";
  const rows = db
    .prepare(`SELECT * FROM flow_runs ${where} ${orderBy} LIMIT ${limit} OFFSET ${offset}`)
    .all(...args) as Record<string, unknown>[];
  return readRunRows(rows, params.onUnreadableRun);
}

export function countRuns(params: ListRunsParams = {}): number {
  const db = getDb();
  const { where, args } = buildListRunsWhere(params);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM flow_runs ${where}`).get(...args) as
    | { n: number | bigint }
    | undefined;
  return row ? Number(row.n) : 0;
}

/** Run statuses that are NOT terminal -- a run in one of these is still live. */
export const NON_TERMINAL_RUN_STATUSES = ["running", "suspended", "awaiting_child"] as const;

export interface ClearRunsParams {
  workspaceId?: string;
  flowName?: string;
  /** Restrict to these statuses. Non-terminal statuses are ignored (never cleared). */
  status?: FlowRunStatus | FlowRunStatus[];
  /** Only clear terminal runs whose completedAt (fallback startedAt) is older than now - olderThanMs. */
  olderThanMs?: number;
  /**
   * Explicit opt-in to clear EVERY terminal run on the instance. Required when
   * no other scope is given: an unscoped clear used to be the silent default,
   * and one unscoped call deleted 1,109 runs of history on mai (#548). Never
   * inferred; a caller that means "everything" says so.
   */
  all?: boolean;
}

/** The scoping arguments `clearRuns` understands, in the order a message should name them. */
export const CLEAR_RUNS_SCOPES = ["workspaceId", "flowName", "status", "olderThanMs"] as const;

/**
 * The refusal an unscoped clear gets. Exported so the RPC handler and the
 * agent tool say the same sentence, and so a test can pin it.
 */
export const CLEAR_RUNS_UNSCOPED_MESSAGE =
  "flow.runs.clear: no scope given. Pass workspaceId, flowName, status or olderThanMs to say which terminal runs to clear, " +
  "or all: true to clear every terminal run on this instance. Nothing was deleted.";

export interface ClearRunsResult {
  /** flow_runs rows deleted. */
  deleted: number;
  /** Non-terminal runs that matched the filter and were protected (not deleted). */
  skipped: number;
  eventsDeleted: number;
  waitsDeleted: number;
}

/**
 * Clear terminal flow-run history (#81). Deletes the matching `flow_runs` rows
 * together with their `flow_events` and `flow_run_waits` in a single
 * transaction. NEVER deletes a non-terminal run (running/suspended/
 * awaiting_child); those are counted in `skipped`. This is the single source of
 * truth -- the `flow.runs.clear` runtime method AND the `flow_runs_clear` agent
 * tool both call it.
 */
export function clearRuns(params: ClearRunsParams = {}): ClearRunsResult {
  // Scope first, before touching the database: with no scope and no explicit
  // `all`, refuse. "Clear everything" is a valid request, but only when it is
  // the request that was made (#548).
  const scoped =
    Boolean(params.workspaceId) ||
    Boolean(params.flowName) ||
    params.status != null ||
    (typeof params.olderThanMs === "number" && Number.isFinite(params.olderThanMs));
  if (!scoped && params.all !== true) {
    throw new Error(CLEAR_RUNS_UNSCOPED_MESSAGE);
  }
  const db = getDb();
  const nt = NON_TERMINAL_RUN_STATUSES as readonly string[];
  const ntPlaceholders = nt.map(() => "?").join(",");

  // Shared filter: workspace / flow / age. (Never an empty WHERE on its own --
  // the status guard below is always appended, so we can't wipe live runs.)
  const filter: string[] = [];
  const fargs: SQLInputValue[] = [];
  if (params.workspaceId) {
    filter.push("workspaceId = ?");
    fargs.push(params.workspaceId);
  }
  if (params.flowName) {
    filter.push("flowName = ?");
    fargs.push(params.flowName);
  }
  if (typeof params.olderThanMs === "number" && Number.isFinite(params.olderThanMs)) {
    const cutoff = new Date(Date.now() - Math.max(0, params.olderThanMs)).toISOString();
    filter.push("COALESCE(completedAt, startedAt) < ?");
    fargs.push(cutoff);
  }

  // Optional caller-requested status restriction -- terminal subset only.
  let requestedTerminal: string[] | null = null;
  if (params.status) {
    const arr = (Array.isArray(params.status) ? params.status : [params.status]).filter(Boolean) as string[];
    requestedTerminal = arr.filter((s) => !nt.includes(s));
  }

  // `skipped`: non-terminal runs that matched the filter (protected).
  const skipWhere = [...filter, `status IN (${ntPlaceholders})`].join(" AND ");
  const skipRow = db.prepare(`SELECT COUNT(*) AS n FROM flow_runs WHERE ${skipWhere}`).get(...fargs, ...nt) as
    | { n: number | bigint }
    | undefined;
  const skipped = skipRow ? Number(skipRow.n) : 0;

  // Terminal selection to delete.
  const termClauses = [...filter, `status NOT IN (${ntPlaceholders})`];
  const termArgs: SQLInputValue[] = [...fargs, ...nt];
  if (requestedTerminal) {
    if (requestedTerminal.length === 0) {
      return { deleted: 0, skipped, eventsDeleted: 0, waitsDeleted: 0 };
    }
    termClauses.push(`status IN (${requestedTerminal.map(() => "?").join(",")})`);
    termArgs.push(...requestedTerminal);
  }
  const termWhere = `WHERE ${termClauses.join(" AND ")}`;
  const subSelect = `SELECT id FROM flow_runs ${termWhere}`;

  db.exec("BEGIN IMMEDIATE");
  try {
    const ev = db.prepare(`DELETE FROM flow_events WHERE runId IN (${subSelect})`).run(...termArgs);
    const wt = db.prepare(`DELETE FROM flow_run_waits WHERE runId IN (${subSelect})`).run(...termArgs);
    const rn = db.prepare(`DELETE FROM flow_runs ${termWhere}`).run(...termArgs);
    db.exec("COMMIT");
    return {
      deleted: Number(rn.changes ?? 0),
      skipped,
      eventsDeleted: Number(ev.changes ?? 0),
      waitsDeleted: Number(wt.changes ?? 0),
    };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function getActiveRuns(workspaceId?: string): FlowRun[] {
  const db = getDb();
  const active = [...NON_TERMINAL_RUN_STATUSES];
  const placeholders = active.map(() => "?").join(",");
  const args: SQLInputValue[] = [...active];
  let sqlStr = `SELECT * FROM flow_runs WHERE status IN (${placeholders})`;
  if (workspaceId) {
    sqlStr += " AND workspaceId = ?";
    args.push(workspaceId);
  }
  sqlStr += " ORDER BY startedAt ASC";
  const rows = db.prepare(sqlStr).all(...args) as Record<string, unknown>[];
  return rows.map(rowToRun);
}

export function getChildRunIds(parentRunId: string): string[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT id FROM flow_runs WHERE parentRunId = ? ORDER BY startedAt ASC")
    .all(parentRunId) as Record<string, unknown>[];
  return rows.map((r) => r.id as string);
}

export interface ListEventsParams {
  runId: string;
  since?: number;
  kinds?: FlowEventKind[];
  limit?: number;
}

export function listEvents(params: ListEventsParams): FlowEvent[] {
  const db = getDb();
  const clauses: string[] = ["runId = ?"];
  const args: SQLInputValue[] = [params.runId];
  if (params.since != null) {
    clauses.push("ts >= ?");
    args.push(params.since);
  }
  if (params.kinds && params.kinds.length > 0) {
    const placeholders = params.kinds.map(() => "?").join(",");
    clauses.push(`kind IN (${placeholders})`);
    args.push(...params.kinds);
  }
  const limit = Math.min(Math.max(params.limit ?? 1000, 1), 10_000);
  const rows = db
    .prepare(`SELECT * FROM flow_events WHERE ${clauses.join(" AND ")} ORDER BY ts ASC LIMIT ${limit}`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToEvent);
}

/**
 * The MOST RECENT events of a run, newest first.
 *
 * `listEvents` is oldest-first with a limit, which answers "how did this run
 * begin"; a guard that has to know what happened LAST needs the other end, and
 * on a long-lived campaign asking for it by fetching the whole history and
 * taking the tail is the difference between reading a handful of rows and
 * reading ten thousand. Index-driven either way -- idx_flow_events_run is
 * (runId, ts) -- and the limit is hard-bounded, because every caller of this is
 * on a hot path by definition.
 *
 * `rowid` breaks ties. `ts` is millisecond-resolution, so two events written
 * inside one millisecond are ordered arbitrarily by `ts` alone, and "the most
 * recent one" is then whichever SQLite happened to return -- a guard that reads
 * the latest record would be reading a coin toss. flow_events has an ordinary
 * rowid (its primary key is TEXT and the table is not WITHOUT ROWID), so it is
 * exactly insertion order.
 */
export function listRecentEvents(params: ListEventsParams): FlowEvent[] {
  const db = getDb();
  const clauses: string[] = ["runId = ?"];
  const args: SQLInputValue[] = [params.runId];
  if (params.since != null) {
    clauses.push("ts >= ?");
    args.push(params.since);
  }
  if (params.kinds && params.kinds.length > 0) {
    const placeholders = params.kinds.map(() => "?").join(",");
    clauses.push(`kind IN (${placeholders})`);
    args.push(...params.kinds);
  }
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 1000);
  const rows = db
    .prepare(`SELECT * FROM flow_events WHERE ${clauses.join(" AND ")} ORDER BY ts DESC, rowid DESC LIMIT ${limit}`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToEvent);
}

export function getRunTree(rootRunId: string): { runs: FlowRun[]; events: FlowEvent[] } {
  const db = getDb();
  // BFS through parentRunId relationships
  const collected: FlowRun[] = [];
  const queue = [rootRunId];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const run = getRun(id);
    if (!run) {
      continue;
    }
    collected.push(run);
    const children = db.prepare("SELECT id FROM flow_runs WHERE parentRunId = ?").all(id) as Record<string, unknown>[];
    for (const child of children) {
      queue.push(child.id as string);
    }
  }
  // Merge events from all runs in the tree, ordered by ts
  const ids = collected.map((r) => r.id);
  if (ids.length === 0) {
    return { runs: [], events: [] };
  }
  const placeholders = ids.map(() => "?").join(",");
  const eventRows = db
    .prepare(`SELECT * FROM flow_events WHERE runId IN (${placeholders}) ORDER BY ts ASC`)
    .all(...ids) as Record<string, unknown>[];
  return { runs: collected, events: eventRows.map(rowToEvent) };
}

// ---------------------------------------------------------------------------
// Insert run
// ---------------------------------------------------------------------------

export interface CreateRunParams {
  flowName: string;
  flowPath: string;
  inputs: Record<string, unknown>;
  triggeredBy: FlowRunTrigger;
  agentId: string;
  sessionId: string;
  workspaceId: string;
  projectId: string;
  /** v6 shape (defaults to state-machine). Propagated from the build. */
  shape?: FlowShape;
  buildId?: string | null;
  sourceHash?: string | null;
  artifactSnapshot?: unknown;
  parentRunId?: string | null;
  callerStep?: string | null;
  depth?: number;
  mode?: "live" | "dry-run";
  /**
   * The origin of whoever started the run, when it caps the build's maker (`flowdown/builds/maker-origin.ts`): an
   * app's start is `api` whatever build it names. Written by the runtime only; absent, the build's maker alone counts.
   */
  starterOrigin?: MessageOrigin | null;
}

export function createRun(params: CreateRunParams): FlowRun {
  const db = getDb();
  const id = newId();
  const now = nowIso();
  // The run's private secret. Held as a local, never as a field on the object
  // this function returns: `rowToRun` keeps it off every run read back from the
  // store, and a returned object that carried it would be the one way it could
  // still ride into a runtime or UI payload. Read it with getRunKey().
  const runKey = newRunKey();
  const run: FlowRun = {
    id,
    flowName: params.flowName,
    flowPath: params.flowPath,
    status: "running",
    parentRunId: params.parentRunId ?? null,
    callerStep: params.callerStep ?? null,
    depth: params.depth ?? 0,
    currentStep: null,
    activeDispatchId: null,
    currentAttempt: 0,
    inputs: params.inputs ?? {},
    steps: {},
    waitState: null,
    triggeredBy: params.triggeredBy,
    agentId: params.agentId,
    sessionId: params.sessionId,
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    mode: params.mode ?? "live",
    shape: params.shape ?? DEFAULT_FLOW_SHAPE,
    // runKey is deliberately absent: it is the local minted above, so the
    // secret reaches the INSERT and nothing else.
    runCode: newRunCode(),
    buildId: params.buildId ?? null,
    sourceHash: params.sourceHash ?? null,
    artifactSnapshot: params.artifactSnapshot,
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    output: undefined,
    terminalReason: undefined,
    eventCount: 0,
    errorCount: 0,
    retryCount: 0,
  };
  db.prepare(
    `INSERT INTO flow_runs (
      id, flowName, flowPath, status,
      parentRunId, callerStep, depth,
      currentStep, activeDispatchId, currentAttempt,
      inputs, steps, waitState,
      triggeredBy, agentId, sessionId, workspaceId, projectId, mode,
      shape, runKey, runCode,
      buildId, sourceHash, artifactSnapshot,
      startedAt, updatedAt, completedAt,
      output, terminalReason,
      eventCount, errorCount, retryCount,
      starterOrigin
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?
    )`,
  ).run(
    sql(run.id),
    sql(run.flowName),
    sql(run.flowPath),
    sql(run.status),
    sql(run.parentRunId),
    sql(run.callerStep),
    sql(run.depth),
    sql(run.currentStep),
    sql(run.activeDispatchId),
    sql(run.currentAttempt),
    JSON.stringify(run.inputs),
    JSON.stringify(run.steps),
    sql(null),
    JSON.stringify(run.triggeredBy),
    sql(run.agentId),
    sql(run.sessionId),
    sql(run.workspaceId),
    sql(run.projectId),
    sql(run.mode),
    sql(run.shape),
    sql(runKey),
    sql(run.runCode ?? null),
    sql(run.buildId ?? null),
    sql(run.sourceHash ?? null),
    run.artifactSnapshot === undefined ? null : JSON.stringify(run.artifactSnapshot),
    sql(run.startedAt),
    sql(run.updatedAt),
    sql(run.completedAt),
    sql(null),
    sql(null),
    sql(run.eventCount),
    sql(run.errorCount),
    sql(run.retryCount),
    sql(params.starterOrigin ?? null),
  );
  return run;
}

// ---------------------------------------------------------------------------
// Transactional transition
// ---------------------------------------------------------------------------

/** A single event to append as part of one transition. */
export interface PendingEvent {
  kind: FlowEventKind;
  step?: string | null;
  attemptNo?: number | null;
  dispatchId?: string | null;
  payload?: unknown;
  triggeredBy?: string | null;
}

/**
 * A planned transition: the mutated run snapshot plus the audit events to
 * append as part of the same SQLite transaction.
 *
 * This is what compiled-artifact runtime code returns to `applyTransition`.
 */
export interface PlannedTransition {
  runAfter: FlowRun;
  events: PendingEvent[];
  /** If true, also emit flow.run.cancelled (otherwise flow.run.updated). */
  cancelled?: boolean;
}

// ---------------------------------------------------------------------------
// Per-run mutex
// ---------------------------------------------------------------------------

/**
 * The per-run mutex, held on a global slot rather than at module scope.
 *
 * `applyTransition` is documented as the ONLY way to mutate a run, and this map
 * is what makes that true under concurrency: two transitions on one run
 * serialise through it. The module is evaluated TWICE -- once in the runtime's
 * graph, once in the plugin loader's, which reaches it through
 * `player-one/plugin-sdk/player-one-flowdown` -- and the two sides genuinely both apply
 * transitions today: the artifact runner and the healing sweep are plugin code
 * while the runtime's own callers arrive as the rest of chunk 17 lands.
 *
 * Two maps means two mutexes over one SQLite row. Nothing throws: the second
 * writer simply does not wait, both read the same `current`, and the later
 * snapshot silently overwrites the earlier one -- a lost step transition, which
 * looks like a run that skipped a step rather than like a bug in a lock.
 */
const RUN_LOCKS_KEY = Symbol.for("player-one.flowdown.store.run-locks");

function runLockMap(): Map<string, Promise<unknown>> {
  return resolveGlobalSingleton(RUN_LOCKS_KEY, () => new Map<string, Promise<unknown>>());
}

async function withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  const runLocks = runLockMap();
  const previous = runLocks.get(runId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  runLocks.set(
    runId,
    previous.then(() => next),
  );
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (runLocks.get(runId) === previous.then(() => next)) {
      runLocks.delete(runId);
    }
  }
}

// ---------------------------------------------------------------------------
// applyTransition -- the ONLY way to mutate a run
// ---------------------------------------------------------------------------

/**
 * Apply a planned transition to a run under the per-run mutex, in one
 * SQLite transaction. Writes events first, then the snapshot, then emits
 * the domain event. Returns the post-transition snapshot.
 *
 * The caller is responsible for producing `runAfter` from the latest state,
 * listing the events that describe the transition, and not writing to
 * flow_runs / flow_events directly.
 */
export async function applyTransition(runId: string, plan: (current: FlowRun) => PlannedTransition): Promise<FlowRun> {
  return withRunLock(runId, async () => {
    const db = getDb();

    // Reload latest snapshot under the lock, inside the transaction
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT * FROM flow_runs WHERE id = ?").get(runId) as Record<string, unknown> | undefined;
      if (!row) {
        db.exec("ROLLBACK");
        throw new Error(`flow run not found: ${runId}`);
      }
      const current = rowToRun(row);

      const transition = plan(current);
      const after = transition.runAfter;

      // Append events
      if (transition.events.length > 0) {
        const ts = nowMs();
        const insert = db.prepare(
          `INSERT INTO flow_events (
            id, runId, parentRunId, dispatchId, ts, kind, step, attemptNo, payload, triggeredBy
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const ev of transition.events) {
          insert.run(
            sql(newId()),
            sql(after.id),
            sql(after.parentRunId),
            sql(ev.dispatchId ?? after.activeDispatchId ?? null),
            sql(ts),
            sql(ev.kind),
            sql(ev.step ?? null),
            sql(ev.attemptNo ?? null),
            JSON.stringify(ev.payload ?? {}),
            sql(ev.triggeredBy ?? "engine"),
          );
        }
        after.eventCount = current.eventCount + transition.events.length;
      }

      // Update snapshot
      after.updatedAt = nowIso();
      db.prepare(
        `UPDATE flow_runs SET
          status            = ?,
          currentStep       = ?,
          activeDispatchId  = ?,
          currentAttempt    = ?,
          steps             = ?,
          waitState         = ?,
          updatedAt         = ?,
          completedAt       = ?,
          output            = ?,
          terminalReason    = ?,
          eventCount        = ?,
          errorCount        = ?,
          retryCount        = ?
        WHERE id = ?`,
      ).run(
        sql(after.status),
        sql(after.currentStep),
        sql(after.activeDispatchId),
        sql(after.currentAttempt),
        JSON.stringify(after.steps),
        after.waitState ? JSON.stringify(after.waitState) : null,
        sql(after.updatedAt),
        sql(after.completedAt),
        after.output === undefined ? null : JSON.stringify(after.output),
        sql(after.terminalReason ?? null),
        sql(after.eventCount),
        sql(after.errorCount),
        sql(after.retryCount),
        sql(after.id),
      );

      db.exec("COMMIT");

      // Emit coarse invalidation event OUTSIDE the transaction
      if (transition.cancelled) {
        emitFlowRunCancelled(after.id, after.workspaceId, {
          status: after.status,
          flowName: after.flowName,
        });
      } else {
        emitFlowRunUpdated(after.id, after.workspaceId, {
          status: after.status,
          currentStep: after.currentStep,
          flowName: after.flowName,
        });
      }

      return after;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  });
}

// ---------------------------------------------------------------------------
// Direct event append (used during run_started before the run exists in
// applyTransition form, and for engine_log that does not mutate state)
// ---------------------------------------------------------------------------

export function appendEvent(
  runId: string,
  kind: FlowEventKind,
  opts: {
    parentRunId?: string | null;
    dispatchId?: string | null;
    step?: string | null;
    attemptNo?: number | null;
    payload?: unknown;
    triggeredBy?: string | null;
  } = {},
): FlowEvent {
  const db = getDb();
  const id = newId();
  const ts = nowMs();
  db.prepare(
    `INSERT INTO flow_events (
      id, runId, parentRunId, dispatchId, ts, kind, step, attemptNo, payload, triggeredBy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sql(id),
    sql(runId),
    sql(opts.parentRunId ?? null),
    sql(opts.dispatchId ?? null),
    sql(ts),
    sql(kind),
    sql(opts.step ?? null),
    sql(opts.attemptNo ?? null),
    JSON.stringify(opts.payload ?? {}),
    sql(opts.triggeredBy ?? "engine"),
  );
  // Bump eventCount on the run (best-effort; outside a transaction, but
  // harmless -- the counter is advisory).
  db.prepare("UPDATE flow_runs SET eventCount = eventCount + 1 WHERE id = ?").run(runId);
  return {
    id,
    runId,
    parentRunId: opts.parentRunId ?? null,
    dispatchId: opts.dispatchId ?? null,
    ts,
    kind,
    step: opts.step ?? null,
    attemptNo: opts.attemptNo ?? null,
    payload: opts.payload ?? {},
    triggeredBy: opts.triggeredBy ?? "engine",
  };
}

/**
 * The run this append was for is not in the store.
 *
 * Named because one caller has to tell it apart from a real failure: the
 * artifact runner appends the child's output from a stream `data` handler,
 * where a throw is an uncaught exception, and a child outlives its run row
 * whenever the row goes while its pipes are still flushing. The message is
 * unchanged, so anything reading the text still reads the same sentence.
 */
export class FlowRunNotFoundError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super(`flow run not found: ${runId}`);
    this.name = "FlowRunNotFoundError";
    this.runId = runId;
  }
}

/**
 * Append a runtime-visible event and publish the coarse run update event that
 * the UI already listens for. This is for compiled-artifact runtime calls
 * such as log/status/progress that do not otherwise mutate the run snapshot.
 */
export function appendRuntimeEvent(
  runId: string,
  kind: FlowEventKind,
  payload: unknown,
  triggeredBy = "runtime",
): FlowEvent {
  const run = getRun(runId);
  if (!run) {
    throw new FlowRunNotFoundError(runId);
  }
  const event = appendEvent(runId, kind, {
    parentRunId: run.parentRunId,
    payload,
    triggeredBy,
  });
  emitFlowRunUpdated(run.id, run.workspaceId, {
    status: run.status,
    flowName: run.flowName,
    eventKind: kind,
  });
  return event;
}

/**
 * Replace the run's latest output/result. The event log records every save,
 * while flow_runs.output stores the latest value for fast run-detail reads.
 */
export async function saveRunResult(runId: string, result: unknown, triggeredBy = "runtime"): Promise<FlowRun> {
  return applyTransition(runId, (current) => ({
    runAfter: {
      ...current,
      output: result,
    },
    events: [
      {
        kind: "result_saved",
        payload: { result },
        triggeredBy,
      },
    ],
  }));
}
