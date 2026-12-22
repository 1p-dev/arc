import { UNREADABLE_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import { redactIdentifier } from "../../logging/redact-identifier.js";
import { getUsageDb, usageStatement } from "./database.js";
import type { PromptSummary } from "./prompt-summary.js";
import { readMeteringChangedAt, USAGE_EVENT_RETENTION_DAYS, USAGE_EVENT_ROW_CEILING } from "./schema.js";

// Reads and writes over usage.db.
//
// One write path (recordUsageEvent) and three read paths: the per-call log, the
// rollup summary every preset range uses, and the retention prune. Everything
// here is bounded by construction -- reads take a hard row cap, the prune works
// in batches -- because this store must never become the reason the runtime
// holds a large result set or a long write lock.

// "system-call": model work the instance does for itself -- compaction and
// anything like it -- which bills a provider but writes no transcript message.
export type UsageEventSource = "proxy-call" | "session-turn" | "system-call";
export type UsageOutcome = "ok" | "error" | "aborted";

/** Hard ceiling on one page of events, whatever the caller asks for. */
export const USAGE_LOG_MAX_LIMIT = 200;
const USAGE_LOG_DEFAULT_LIMIT = 50;
const PRUNE_BATCH_ROWS = 5_000;

export type UsageTokens = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
};

export type UsageEventInput = {
  source: UsageEventSource;
  /** The API key id, or the agent id for a session turn. */
  subjectId: string;
  model: string;
  tokens: UsageTokens;
  outcome?: UsageOutcome;
  streaming?: boolean;
  durationMs?: number;
  sessionKey?: string;
  channel?: string;
  prompt?: PromptSummary;
  toolCalls?: number;
  /**
   * Idempotency handle. When set, a second write with the same key is dropped
   * whole -- event and rollup alike -- so a replayed transcript update or a
   * re-run backfill cannot double-count a turn.
   */
  eventKey?: string;
  /** Which account behind a CLIProxyAPI router served the call (`X-CPA-TRACE-ID`), validated by the caller. */
  routerTrace?: { authIndex: string; requestId: string };
  /** The provider (router connection) the turn went through, recorded beside `routerTrace`. */
  routerProvider?: string;
  /**
   * The model that actually served the turn on the wire (`responseModel ?? model`).
   * Stored in `usage_events.served_model` only — never rolled up into
   * `usage_rollups` and never returned by `listUsageEvents` (`usage.log`).
   */
  servedModel?: string;
  /**
   * The account pool the call was paid from (`default` for Default Pool). Absent: the pool of the turn the call is made
   * in (`currentTurnUseScope`), else none is recorded. Stored in `usage_events.pool_id` only.
   */
  poolId?: string;
  /** Upstream HTTP status on a failed call, when known. Stored in `usage_events.upstream_status` only. */
  upstreamStatus?: number;
  /** Semantic failure reason on a failed call (e.g. `rate_limit`, `quota`, `auth`, `upstream_5xx`), when known. Stored in `usage_events.error_reason` only. */
  errorReason?: string;
  /**
   * The Arc auth profile id that served the call, when Arc resolved one. Stored hashed only, as
   * `usage_events.account_ref = redactIdentifier(id)` (the hash the `[model-route]` line prints): ids can carry an
   * email address, so the raw id never reaches the store.
   */
  accountProfileId?: string;
  now?: number;
};

export type UsageEventRow = {
  id: number;
  ts: number;
  source: string;
  subjectId: string;
  sessionKey: string | null;
  model: string;
  channel: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  durationMs: number | null;
  outcome: string;
  streaming: boolean;
  toolCalls: number;
  promptChars: number | null;
  promptMsgs: number | null;
  promptSha: string | null;
  preview: string | null;
};

export type UsageRollupRow = {
  day: string;
  source: string;
  subjectId: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  toolCalls: number;
};

/** When this instance started metering system model calls, for the chart's boundary marker. */
export function meteringChangedAt(): number | null {
  return readMeteringChangedAt(getUsageDb());
}

/** UTC day bucket. Days are stored as text so a range read is a string compare. */
export function usageDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function nonNegative(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) > 0 ? (value as number) : 0;
}

function nullableText(value: string | undefined | null): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : null;
}

/**
 * Record one call: an event row always, and a rollup increment when it billed.
 *
 * Both writes are one transaction, so the log and the totals can never disagree
 * about a call. Only `ok` calls reach the rollups: a failed or aborted call is
 * worth inspecting but bills nothing, and counting it as spend would break the
 * meaning the API keys page already shows.
 *
 * Recording is best-effort by contract. Callers wrap it so a metering fault can
 * never fail the request it is metering.
 *
 * Returns whether a row was actually written: false when the input was
 * unusable, and false when the event key says this call is already recorded.
 */
/** The pool a row records: null when none is known, and null for a pool that could not be read, which says nothing of who paid. */
function poolIdForRow(poolId: string | undefined): string | null {
  const id = nullableText(poolId?.toLowerCase());
  return id === UNREADABLE_ACCOUNT_POOL_ID ? null : id;
}

function upstreamStatusForRow(outcome: UsageOutcome, status: number | undefined): number | null {
  if (outcome === "ok" || typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
    return null;
  }
  return status;
}

function errorReasonForRow(outcome: UsageOutcome, reason: string | undefined): string | null {
  if (outcome === "ok") {
    return null;
  }
  const trimmed = nullableText(reason);
  return trimmed ? trimmed.slice(0, 120) : null;
}

/** The hashed account a row records, or null when no account is known. Never the raw profile id. */
function accountRefForRow(profileId: string | undefined): string | null {
  const id = nullableText(profileId);
  return id ? redactIdentifier(id) : null;
}

export function recordUsageEvent(input: UsageEventInput): boolean {
  const subjectId = input.subjectId.trim();
  const model = input.model.trim();
  if (!subjectId || !model) {
    return false;
  }
  const ts = input.now ?? Date.now();
  const outcome: UsageOutcome = input.outcome ?? "ok";
  const billed = outcome === "ok";
  const tokens = {
    input: billed ? nonNegative(input.tokens.input) : 0,
    output: billed ? nonNegative(input.tokens.output) : 0,
    cacheRead: billed ? nonNegative(input.tokens.cacheRead) : 0,
    cacheWrite: billed ? nonNegative(input.tokens.cacheWrite) : 0,
    costUsd: billed ? nonNegative(input.tokens.costUsd) : 0,
  };

  const db = getUsageDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    // OR IGNORE rather than a prior SELECT: the unique index on event_key is the
    // one arbiter, so two concurrent writers cannot both decide they are first.
    const inserted = usageStatement(
      `INSERT OR IGNORE INTO usage_events
         (ts, source, subject_id, session_key, model, channel,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cost_usd, duration_ms, outcome, streaming, tool_calls,
          prompt_chars, prompt_msgs, prompt_sha, preview, event_key,
          router_auth_index, router_request_id, router_provider, served_model, pool_id,
          upstream_status, error_reason, account_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ts,
      input.source,
      subjectId,
      nullableText(input.sessionKey),
      model,
      nullableText(input.channel),
      tokens.input,
      tokens.output,
      tokens.cacheRead,
      tokens.cacheWrite,
      tokens.costUsd,
      typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
        ? Math.max(0, Math.round(input.durationMs))
        : null,
      outcome,
      input.streaming ? 1 : 0,
      nonNegative(input.toolCalls),
      input.prompt ? input.prompt.chars : null,
      input.prompt ? input.prompt.messages : null,
      input.prompt?.sha ?? null,
      input.prompt?.preview ?? null,
      nullableText(input.eventKey),
      nullableText(input.routerTrace?.authIndex),
      nullableText(input.routerTrace?.requestId),
      input.routerTrace ? nullableText(input.routerProvider?.trim().toLowerCase()) : null,
      nullableText(input.servedModel),
      poolIdForRow(input.poolId ?? currentTurnUseScope()?.poolId),
      upstreamStatusForRow(outcome, input.upstreamStatus),
      errorReasonForRow(outcome, input.errorReason),
      accountRefForRow(input.accountProfileId),
    );

    if (Number(inserted.changes ?? 0) === 0) {
      // Already recorded under this key. Committing an empty transaction keeps
      // the caller's contract simple: recording twice is a no-op, not an error.
      db.exec("COMMIT");
      return false;
    }

    if (billed) {
      usageStatement(
        `INSERT INTO usage_rollups
           (day, source, subject_id, model, calls, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, cost_usd, tool_calls)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, source, subject_id, model) DO UPDATE SET
           calls              = calls + 1,
           input_tokens       = input_tokens + excluded.input_tokens,
           output_tokens      = output_tokens + excluded.output_tokens,
           cache_read_tokens  = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cost_usd           = cost_usd + excluded.cost_usd,
           tool_calls         = tool_calls + excluded.tool_calls`,
      ).run(
        usageDay(ts),
        input.source,
        subjectId,
        model,
        tokens.input,
        tokens.output,
        tokens.cacheRead,
        tokens.cacheWrite,
        tokens.costUsd,
        nonNegative(input.toolCalls),
      );
    }
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Nothing to roll back.
    }
    throw error;
  }
}

type EventDbRow = {
  id: number;
  ts: number;
  source: string;
  subject_id: string;
  session_key: string | null;
  model: string;
  channel: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  duration_ms: number | null;
  outcome: string;
  streaming: number;
  tool_calls: number;
  prompt_chars: number | null;
  prompt_msgs: number | null;
  prompt_sha: string | null;
  preview: string | null;
};

function toEventRow(row: EventDbRow): UsageEventRow {
  const inputTokens = row.input_tokens;
  const outputTokens = row.output_tokens;
  const cacheReadTokens = row.cache_read_tokens;
  const cacheWriteTokens = row.cache_write_tokens;
  return {
    id: row.id,
    ts: row.ts,
    source: row.source,
    subjectId: row.subject_id,
    sessionKey: row.session_key,
    model: row.model,
    channel: row.channel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    costUsd: row.cost_usd,
    durationMs: row.duration_ms === null ? null : row.duration_ms,
    outcome: row.outcome,
    streaming: row.streaming === 1,
    toolCalls: row.tool_calls ?? 0,
    promptChars: row.prompt_chars === null ? null : row.prompt_chars,
    promptMsgs: row.prompt_msgs === null ? null : row.prompt_msgs,
    promptSha: row.prompt_sha,
    preview: row.preview,
  };
}

export type UsageLogQuery = {
  source?: UsageEventSource;
  subjectId?: string;
  model?: string;
  outcome?: UsageOutcome;
  startMs?: number;
  endMs?: number;
  limit?: number;
  skip?: number;
};

export type UsageLogPage = {
  events: UsageEventRow[];
  /** Rows matching the filter, so the UI can say how much more there is. */
  total: number;
  limit: number;
  skip: number;
};

function buildLogFilter(query: UsageLogQuery): { where: string; values: Array<string | number> } {
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  if (query.source) {
    clauses.push("source = ?");
    values.push(query.source);
  }
  const subjectId = nullableText(query.subjectId);
  if (subjectId) {
    clauses.push("subject_id = ?");
    values.push(subjectId);
  }
  const model = nullableText(query.model);
  if (model) {
    clauses.push("model = ?");
    values.push(model);
  }
  if (query.outcome) {
    clauses.push("outcome = ?");
    values.push(query.outcome);
  }
  if (typeof query.startMs === "number" && Number.isFinite(query.startMs)) {
    clauses.push("ts >= ?");
    values.push(query.startMs);
  }
  if (typeof query.endMs === "number" && Number.isFinite(query.endMs)) {
    clauses.push("ts <= ?");
    values.push(query.endMs);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", values };
}

/** One page of calls, newest first. The limit is capped here, not by the caller. */
export function listUsageEvents(query: UsageLogQuery = {}): UsageLogPage {
  const limit = Math.min(
    USAGE_LOG_MAX_LIMIT,
    Math.max(
      1,
      typeof query.limit === "number" && Number.isFinite(query.limit)
        ? Math.floor(query.limit)
        : USAGE_LOG_DEFAULT_LIMIT,
    ),
  );
  const skip = Math.max(0, typeof query.skip === "number" && Number.isFinite(query.skip) ? Math.floor(query.skip) : 0);
  const { where, values } = buildLogFilter(query);
  const totalRow = usageStatement(`SELECT COUNT(*) AS total FROM usage_events ${where}`).get(...values) as
    | { total?: number }
    | undefined;
  const rows = usageStatement(
    `SELECT id, ts, source, subject_id, session_key, model, channel,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              cost_usd, duration_ms, outcome, streaming, tool_calls,
              prompt_chars, prompt_msgs, prompt_sha, preview
         FROM usage_events
         ${where}
        ORDER BY ts DESC, id DESC
        LIMIT ? OFFSET ?`,
  ).all(...values, limit, skip) as EventDbRow[];
  return { events: rows.map(toEventRow), total: totalRow?.total ?? 0, limit, skip };
}

export type UsageEventSums = {
  /** Calls matching the filter. */
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
};

/**
 * What the calls matching a filter added up to, in one indexed read. The filter is the log's own (`UsageLogQuery`; its
 * paging fields are ignored), so a caller sums exactly the calls it could list.
 */
export function sumUsageEvents(query: UsageLogQuery = {}): UsageEventSums {
  const { where, values } = buildLogFilter(query);
  const row = usageStatement(
    `SELECT COUNT(*) AS calls,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
            COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM usage_events
       ${where}`,
  ).get(...values) as
    | {
        calls: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cost_usd: number;
      }
    | undefined;
  return {
    calls: row?.calls ?? 0,
    inputTokens: row?.input_tokens ?? 0, // secret-scan-ok: usage count
    outputTokens: row?.output_tokens ?? 0, // secret-scan-ok: usage count
    cacheReadTokens: row?.cache_read_tokens ?? 0, // secret-scan-ok: usage count
    cacheWriteTokens: row?.cache_write_tokens ?? 0, // secret-scan-ok: usage count
    costUsd: row?.cost_usd ?? 0,
  };
}

export type UsageEventLastCall = {
  outcome: UsageOutcome;
  ts: number;
  model: string;
  upstreamStatus?: number;
  errorReason?: string;
};

export type UsageEventOutcomeSummary = {
  ok: number;
  error: number;
  aborted: number;
  /** The newest matching call (`ORDER BY ts DESC, id DESC`), when any matched. */
  lastCall?: UsageEventLastCall;
  /** The newest matching failed call (`outcome = 'error'`), when any failed. */
  lastError?: {
    ts: number;
    model: string;
    upstreamStatus?: number;
    errorReason?: string;
  };
};

type OutcomeTailRow = {
  outcome: string;
  ts: number;
  model: string;
  upstream_status: number | null;
  error_reason: string | null;
};

function toOutcomeTail(row: OutcomeTailRow): UsageEventLastCall {
  const outcome: UsageOutcome = row.outcome === "error" || row.outcome === "aborted" ? row.outcome : "ok";
  return {
    outcome,
    ts: row.ts,
    model: row.model,
    ...(typeof row.upstream_status === "number" ? { upstreamStatus: row.upstream_status } : {}),
    ...(typeof row.error_reason === "string" && row.error_reason ? { errorReason: row.error_reason } : {}),
  };
}

/**
 * Counts matching calls by outcome and returns the latest call (plus the latest failed call, when any failed), in
 * bounded indexed reads over `usage_events`. Used beside `sumUsageEvents` to detect turns whose proxy calls failed.
 */
export function summarizeUsageEventOutcomes(query: UsageLogQuery = {}): UsageEventOutcomeSummary {
  const { where, values } = buildLogFilter(query);
  const counts = usageStatement(
    `SELECT COALESCE(SUM(CASE WHEN outcome = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
            COALESCE(SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
            COALESCE(SUM(CASE WHEN outcome = 'aborted' THEN 1 ELSE 0 END), 0) AS aborted_calls
       FROM usage_events
       ${where}`,
  ).get(...values) as { ok_calls: number; error_calls: number; aborted_calls: number } | undefined;
  const ok = counts?.ok_calls ?? 0;
  const error = counts?.error_calls ?? 0;
  const aborted = counts?.aborted_calls ?? 0;
  if (ok + error + aborted <= 0) {
    return { ok: 0, error: 0, aborted: 0 };
  }
  const lastRow = usageStatement(
    `SELECT outcome, ts, model, upstream_status, error_reason
       FROM usage_events
       ${where}
      ORDER BY ts DESC, id DESC
      LIMIT 1`,
  ).get(...values) as OutcomeTailRow | undefined;
  const lastCall = lastRow ? toOutcomeTail(lastRow) : undefined;
  let lastError: UsageEventOutcomeSummary["lastError"];
  if (lastCall?.outcome === "error") {
    lastError = {
      ts: lastCall.ts,
      model: lastCall.model,
      ...(lastCall.upstreamStatus !== undefined ? { upstreamStatus: lastCall.upstreamStatus } : {}),
      ...(lastCall.errorReason !== undefined ? { errorReason: lastCall.errorReason } : {}),
    };
  } else if (error > 0) {
    const errFilter = buildLogFilter({ ...query, outcome: "error" });
    const errRow = usageStatement(
      `SELECT outcome, ts, model, upstream_status, error_reason
         FROM usage_events
         ${errFilter.where}
        ORDER BY ts DESC, id DESC
        LIMIT 1`,
    ).get(...errFilter.values) as OutcomeTailRow | undefined;
    if (errRow) {
      const parsed = toOutcomeTail(errRow);
      lastError = {
        ts: parsed.ts,
        model: parsed.model,
        ...(parsed.upstreamStatus !== undefined ? { upstreamStatus: parsed.upstreamStatus } : {}),
        ...(parsed.errorReason !== undefined ? { errorReason: parsed.errorReason } : {}),
      };
    }
  }
  return {
    ok,
    error,
    aborted,
    ...(lastCall ? { lastCall } : {}),
    ...(lastError ? { lastError } : {}),
  };
}

type RollupDbRow = {
  day: string;
  source: string;
  subject_id: string;
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  tool_calls: number;
};

/** Rollup rows whose UTC day falls in the inclusive range covering both timestamps. */
/** What the turns one router account served add up to (router plan B-6). */
export type RouterAccountUsage = {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
};

/**
 * Billed turns and tokens per router account (`router_auth_index`, B-5c) since `sinceMs`, for the accounts named.
 * Only billed events count, as in spend; accounts with none are absent. The event window is the bound: rows past
 * `USAGE_EVENT_RETENTION_DAYS` are pruned, and no rollup keeps the account.
 */
export function readRouterAccountUsage(params: {
  /** The router connection (provider id) the accounts are behind: an auth index is only unique within one router. */
  provider: string;
  refs: readonly string[];
  sinceMs: number;
}): Map<string, RouterAccountUsage> {
  const provider = params.provider.trim().toLowerCase();
  const refs = [...new Set(params.refs.map((ref) => ref.trim()).filter((ref) => ref.length > 0))];
  const out = new Map<string, RouterAccountUsage>();
  if (refs.length === 0 || !provider) {
    return out;
  }
  const rows = getUsageDb()
    .prepare(
      `SELECT router_auth_index AS ref, COUNT(*) AS turns,
              SUM(input_tokens) AS input, SUM(output_tokens) AS output,
              SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write,
              SUM(cost_usd) AS cost
         FROM usage_events
        WHERE router_auth_index IN (${refs.map(() => "?").join(", ")})
          AND router_provider = ? AND ts >= ? AND outcome = 'ok'
        GROUP BY router_auth_index`,
    )
    .all(...refs, provider, params.sinceMs) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const input = Number(row.input ?? 0);
    const output = Number(row.output ?? 0);
    const cacheRead = Number(row.cache_read ?? 0);
    const cacheWrite = Number(row.cache_write ?? 0);
    out.set(String(row.ref), {
      turns: Number(row.turns ?? 0),
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
      costUsd: Number(row.cost ?? 0),
    });
  }
  return out;
}

export function listUsageRollups(params: {
  startMs: number;
  endMs: number;
  /** One source, or several: the Usage page sums the instance's own work. */
  source?: UsageEventSource | UsageEventSource[];
}): UsageRollupRow[] {
  const startDay = usageDay(Math.min(params.startMs, params.endMs));
  const endDay = usageDay(Math.max(params.startMs, params.endMs));
  const values: Array<string | number> = [startDay, endDay];
  let sourceClause = "";
  const sources = params.source ? (Array.isArray(params.source) ? params.source : [params.source]) : [];
  if (sources.length > 0) {
    sourceClause = ` AND source IN (${sources.map(() => "?").join(", ")})`;
    values.push(...sources);
  }
  const rows = usageStatement(
    `SELECT day, source, subject_id, model, calls, input_tokens, output_tokens,
              cache_read_tokens, cache_write_tokens, cost_usd, tool_calls
         FROM usage_rollups
        WHERE day >= ? AND day <= ?${sourceClause}
        ORDER BY day DESC, subject_id ASC, model ASC`,
  ).all(...values) as RollupDbRow[];
  return rows.map((row) => ({
    day: row.day,
    source: row.source,
    subjectId: row.subject_id,
    model: row.model,
    calls: row.calls,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    costUsd: row.cost_usd,
    toolCalls: row.tool_calls ?? 0,
  }));
}

export type CostUsageTotalsSnapshot = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  totalCost: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  /** Rollups do not count unpriced turns separately, so this field is omitted rather than reporting 0. */
  missingCostEntries?: number;
};

export type CostUsageDailySnapshot = CostUsageTotalsSnapshot & {
  date: string;
};

export type CostUsageSummarySnapshot = {
  updatedAt: number;
  days: number;
  daily: CostUsageDailySnapshot[];
  totals: CostUsageTotalsSnapshot;
};

const COST_SUMMARY_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Aggregate daily (UTC) and range-total cost usage from indexed rollups
 * (`session-turn` and `system-call`). Replaces the old transcript-directory
 * scan behind `usage.cost` and `/usage cost`, with no in-memory cache.
 * `missingCostEntries` is omitted because rollups do not record unpriced turns
 * separately from zero-cost turns.
 */
export function summariseCostUsageRollups(params: { startMs: number; endMs: number }): CostUsageSummarySnapshot {
  const rows = listUsageRollups({ ...params, source: ["session-turn", "system-call"] });

  const emptyTotals = (): CostUsageTotalsSnapshot => ({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    totalCost: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  });

  const add = (target: CostUsageTotalsSnapshot, row: UsageRollupRow): void => {
    target.input += row.inputTokens;
    target.output += row.outputTokens;
    target.cacheRead += row.cacheReadTokens;
    target.cacheWrite += row.cacheWriteTokens;
    target.totalTokens += row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
    target.totalCost += row.costUsd;
  };

  const totals = emptyTotals();
  const byDay = new Map<string, CostUsageTotalsSnapshot>();
  for (const row of rows) {
    add(totals, row);
    let bucket = byDay.get(row.day);
    if (!bucket) {
      bucket = emptyTotals();
      byDay.set(row.day, bucket);
    }
    add(bucket, row);
  }

  const daily: CostUsageDailySnapshot[] = [...byDay.entries()]
    .toSorted((a, b) => a[0].localeCompare(b[0]))
    .map(([date, bucket]) => ({ date, ...bucket }));

  const rangeMs = Math.max(0, Math.abs(params.endMs - params.startMs));
  const days = Math.max(1, Math.ceil(rangeMs / COST_SUMMARY_DAY_MS));

  return {
    updatedAt: Date.now(),
    days,
    daily,
    totals,
  };
}

/**
 * Drop per-call rows outside the rolling window, then oldest-first over the row
 * ceiling. Rollups are untouched, so aggregate history never shrinks: only the
 * ability to inspect individual calls ages out.
 *
 * Deletes run in bounded batches so the write lock is never held long enough to
 * stall a live call.
 */
export function pruneUsageEvents(params?: { now?: number; retentionDays?: number; rowCeiling?: number }): {
  deletedByAge: number;
  deletedByCeiling: number;
} {
  const now = params?.now ?? Date.now();
  const retentionDays = params?.retentionDays ?? USAGE_EVENT_RETENTION_DAYS;
  const rowCeiling = params?.rowCeiling ?? USAGE_EVENT_ROW_CEILING;
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;

  let deletedByAge = 0;
  for (;;) {
    const result = usageStatement(
      `DELETE FROM usage_events
          WHERE id IN (SELECT id FROM usage_events WHERE ts < ? ORDER BY ts ASC LIMIT ?)`,
    ).run(cutoff, PRUNE_BATCH_ROWS);
    const changes = Number(result.changes ?? 0);
    deletedByAge += changes;
    if (changes < PRUNE_BATCH_ROWS) {
      break;
    }
  }

  let deletedByCeiling = 0;
  const countRow = usageStatement(`SELECT COUNT(*) AS total FROM usage_events`).get() as { total?: number } | undefined;
  let excess = (countRow?.total ?? 0) - rowCeiling;
  while (excess > 0) {
    const batch = Math.min(excess, PRUNE_BATCH_ROWS);
    const result = usageStatement(
      `DELETE FROM usage_events
        WHERE id IN (SELECT id FROM usage_events ORDER BY ts ASC, id ASC LIMIT ?)`,
    ).run(batch);
    const changes = Number(result.changes ?? 0);
    deletedByCeiling += changes;
    excess -= changes;
    if (changes === 0) {
      break;
    }
  }

  return { deletedByAge, deletedByCeiling };
}
