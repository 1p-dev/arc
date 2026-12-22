import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../../player-one-db/database.js";

// Schema for usage.db: one append-only event per billable call, plus permanent
// daily rollups maintained by the same write.
//
// The two levels answer different questions and have different lifetimes.
// Rollups answer "what was spent" over a week or a month; they are tiny (a
// bounded number of days x subjects x models), never pruned, and every preset
// range in the UI reads them alone. Events answer "what were the calls behind
// that figure"; they are large, pruned on a rolling window, and read only when
// someone drills into a specific key or period.

/** Rolling window for per-call rows. Rollups outlive this and are never pruned. */
export const USAGE_EVENT_RETENTION_DAYS = 30;
/** Backstop when a single hot key outruns the window. Oldest rows go first. */
export const USAGE_EVENT_ROW_CEILING = 1_000_000;

function columnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

/**
 * Additive columns for session turns (#430 layer 2).
 *
 * `tool_calls` keeps the Usage page's tool figure answerable from rollups
 * instead of a transcript scan. `event_key` is an idempotency handle: a turn is
 * keyed by its transcript message, so replaying a transcript update or re-running
 * the backfill cannot double-count it. Proxy calls leave it null.
 */
function ensureTurnColumns(db: DatabaseSync): void {
  const events = columnNames(db, "usage_events");
  if (!events.has("tool_calls")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN tool_calls INTEGER NOT NULL DEFAULT 0");
  }
  if (!events.has("event_key")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN event_key TEXT");
  }
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_events_key
       ON usage_events(event_key) WHERE event_key IS NOT NULL`,
  );
  if (!columnNames(db, "usage_rollups").has("tool_calls")) {
    db.exec("ALTER TABLE usage_rollups ADD COLUMN tool_calls INTEGER NOT NULL DEFAULT 0");
  }
}

/**
 * Additive columns naming the router account that served a turn (router plan
 * B-5c).
 *
 * A CLIProxyAPI router answers with `X-CPA-TRACE-ID`; the auth index in it is
 * which upstream account behind the router took the call, and the request id is
 * the router's own handle for it. Both are null for every other provider, for a
 * turn on a wire that hands over no headers, and for rows written before this.
 * Events only: per-account figures are read from the 30-day event window, so no
 * rollup carries them.
 */
function ensureRouterTraceColumns(db: DatabaseSync): void {
  const events = columnNames(db, "usage_events");
  if (!events.has("router_auth_index")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN router_auth_index TEXT");
  }
  if (!events.has("router_request_id")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN router_request_id TEXT");
  }
  // Which router the auth index belongs to (full-integration S6): CLIProxyAPI's auth_index is a hash of the auth file's
  // type and path, so two routers laid out alike share one, and the per-account read filters on the provider too.
  if (!events.has("router_provider")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN router_provider TEXT");
  }
  // The per-account read on a router's window (B-6) filters by auth index over a
  // time range. Partial, so only turns a router served pay for it on insert.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_usage_events_router_account
       ON usage_events(router_auth_index, ts) WHERE router_auth_index IS NOT NULL`,
  );
}

/**
 * Additive column recording which model actually served a turn (Player One AI
 * plan §8, PR A4).
 *
 * Filled from the wire response's model name when present, else the requested
 * model id. Events only — never rolled up into `usage_rollups` and never
 * selected by `listUsageEvents` (`usage.log`) — so a Player One AI plan's real
 * model stays internal to the instance and never reaches the UI, cost rows, or
 * agent tools.
 */
function ensureServedModelColumn(db: DatabaseSync): void {
  const events = columnNames(db, "usage_events");
  if (!events.has("served_model")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN served_model TEXT");
  }
}

/**
 * Additive column recording the account pool a call was paid from (the pool the chat's turn resolved,
 * `TurnUseContext.poolId`; `default` for Default Pool).
 *
 * Null for rows written before this, for a call made with no turn behind it (the operator's own screens, proxy and
 * system calls that carry none), and for any call whose pool could not be known. Events only: per-pool figures are
 * read from the 30-day event window, so no rollup carries it. It exists so a roll can be checked from the records:
 * which pool paid for what.
 */
function ensurePoolColumn(db: DatabaseSync): void {
  if (!columnNames(db, "usage_events").has("pool_id")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN pool_id TEXT");
  }
}

/**
 * Additive column recording which Arc-resolved account served a call: `redactIdentifier(profileId)`
 * (`sha256:<12 hex>`), the same hash the `[model-route]` log line prints. A check can match a usage row to its route
 * line, and to the providers list by hashing each profile id the same way. The raw profile id is never stored, since
 * ids can carry an email address.
 *
 * Null for rows written before this, for system calls, and for turns with no Arc-resolved account (harness and CLI
 * turns). Events only: no rollup, no index, no backfill.
 */
function ensureAccountRefColumn(db: DatabaseSync): void {
  if (!columnNames(db, "usage_events").has("account_ref")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN account_ref TEXT");
  }
}

/**
 * Additive columns recording the upstream HTTP status and semantic failure reason on a failed call
 * (`outcome != 'ok'`). Nullable and events-only: never rolled up, and null for successful calls or rows written before
 * this. Used so a harness turn that ended with failed model calls surfaces why instead of reading as "done".
 */
function ensureFailureColumns(db: DatabaseSync): void {
  const events = columnNames(db, "usage_events");
  if (!events.has("upstream_status")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN upstream_status INTEGER");
  }
  if (!events.has("error_reason")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN error_reason TEXT");
  }
}

/**
 * Stamp the moment this instance started metering system model calls.
 *
 * Figures before and after are not measured the same way -- compaction and its
 * like were invisible before it -- so the Usage chart marks the boundary rather
 * than letting the step look like a spending spike. Written once, on the
 * upgrade that introduces the new sources; never moved afterwards.
 */
function ensureMeteringStamp(db: DatabaseSync, now: number): void {
  db.prepare("INSERT OR IGNORE INTO usage_meta (key, value) VALUES ('metering_changed_at', ?)").run(String(now));
}

/** Epoch ms when system-call metering began here, or null on a store predating the stamp. */
export function readMeteringChangedAt(db: DatabaseSync): number | null {
  const row = db.prepare("SELECT value FROM usage_meta WHERE key = 'metering_changed_at'").get() as
    | { value?: string }
    | undefined;
  const parsed = Number(row?.value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as
    | { name?: string }
    | undefined;
  return Boolean(row?.name);
}

function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare(`SELECT value FROM usage_meta WHERE key = ?`).get(key) as { value?: string } | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO usage_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

/**
 * Move the #427 aggregate ledger (1p.db api_key_usage) into rollups, once.
 *
 * That table aggregated on write, so it carries no per-call detail to recover;
 * its day-granular history is imported as-is and pre-cutover proxy spend stays
 * day-granular, which is honest rather than lossy. The source table is left in
 * place: it is dropped in a later release once this import is proven on real
 * tenants, so a rollback still finds its data.
 */
function importLegacyApiKeyUsage(db: DatabaseSync): void {
  if (readMeta(db, "imported_api_key_usage") === "done") {
    return;
  }
  let imported = 0;
  try {
    const mainDb = getPlayerOneDb();
    if (tableExists(mainDb, "api_key_usage")) {
      const rows = mainDb
        .prepare(
          `SELECT api_key_id, day, model, calls, input_tokens, output_tokens,
                  cache_read_tokens, cache_write_tokens, cost_usd
             FROM api_key_usage`,
        )
        .all() as Array<Record<string, unknown>>;
      const insert = db.prepare(
        `INSERT INTO usage_rollups
           (day, source, subject_id, model, calls, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, cost_usd)
         VALUES (?, 'proxy-call', ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, source, subject_id, model) DO UPDATE SET
           calls              = calls + excluded.calls,
           input_tokens       = input_tokens + excluded.input_tokens,
           output_tokens      = output_tokens + excluded.output_tokens,
           cache_read_tokens  = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cost_usd           = cost_usd + excluded.cost_usd`,
      );
      for (const row of rows) {
        insert.run(
          String(row.day),
          String(row.api_key_id),
          String(row.model),
          Number(row.calls ?? 0),
          Number(row.input_tokens ?? 0),
          Number(row.output_tokens ?? 0),
          Number(row.cache_read_tokens ?? 0),
          Number(row.cache_write_tokens ?? 0),
          Number(row.cost_usd ?? 0),
        );
        imported += 1;
      }
    }
  } catch {
    // A failed import must not stop the runtime opening usage.db. Leaving the
    // marker unset means the next open retries; recording spend from here on
    // matters more than recovering the older rows.
    return;
  }
  writeMeta(db, "imported_api_key_usage", "done");
  writeMeta(db, "imported_api_key_usage_rows", String(imported));
}

export function migrateUsageDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- One row per call. Deliberately carries no completion content and no full
    -- prompt: this is an accounting table with enough of the request to
    -- recognise it, not a transcript store. Session turns keep their prompt in
    -- the transcript and reference it by session_key instead.
    CREATE TABLE IF NOT EXISTS usage_events (
      id                 INTEGER PRIMARY KEY,
      ts                 INTEGER NOT NULL,
      source             TEXT NOT NULL,
      subject_id         TEXT NOT NULL,
      session_key        TEXT,
      model              TEXT NOT NULL,
      channel            TEXT,
      input_tokens       INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
      output_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
      cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
      cost_usd           REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      duration_ms        INTEGER,
      outcome            TEXT NOT NULL DEFAULT 'ok',
      streaming          INTEGER NOT NULL DEFAULT 0,
      prompt_chars       INTEGER,
      prompt_msgs        INTEGER,
      prompt_sha         TEXT,
      preview            TEXT
    );

    -- Exactly the two orderings the read surfaces need, and no more: every
    -- extra index taxes the hot-path insert. Model and outcome filters scan
    -- inside a time or subject slice, which is selective enough. The ts index
    -- also serves the retention prune.
    CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_events_subject
      ON usage_events(subject_id, ts DESC);

    -- Permanent daily aggregates. Only calls that billed are counted here, so
    -- 'calls' keeps the #427 meaning the API keys page already shows; failed
    -- and aborted calls exist as events but never inflate spend.
    CREATE TABLE IF NOT EXISTS usage_rollups (
      day                TEXT NOT NULL,
      source             TEXT NOT NULL,
      subject_id         TEXT NOT NULL,
      model              TEXT NOT NULL,
      calls              INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
      input_tokens       INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
      output_tokens      INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
      cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
      cost_usd           REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      PRIMARY KEY (day, source, subject_id, model)
    );

    CREATE INDEX IF NOT EXISTS idx_usage_rollups_subject
      ON usage_rollups(subject_id, day);
  `);

  ensureTurnColumns(db);
  ensureRouterTraceColumns(db);
  ensureServedModelColumn(db);
  ensurePoolColumn(db);
  ensureFailureColumns(db);
  ensureAccountRefColumn(db);
  ensureMeteringStamp(db, Date.now());
  importLegacyApiKeyUsage(db);
}
