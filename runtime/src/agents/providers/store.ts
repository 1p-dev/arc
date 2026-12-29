import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../../config/paths.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { copyStoreBeforeMigration, readSettingsSchema } from "../../player-one-db/store-pre-migration-copy.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { emitStoreOpenFailure, emitStoreSchemaUnknown } from "../store-open-events.js";

const log = createSubsystemLogger("providers-store");

/**
 * The providers store -- ALL provider CONNECTION lives here as rows, none of it
 * in 1p.json (model-system v2; see private-repo/1p/plans/providers/sections/01-providers-store.md):
 * endpoint, api type, enabled, the discovery flag (custom-URL providers only),
 * ordering, and non-secret display metadata. SQLite via node:sqlite (sync, fast
 * point queries), file `<state>/providers.db`, runtime process the single
 * writer. Mirrors the Model Router store (agents/routing/store.ts).
 *
 * CREDENTIALS NEVER LIVE HERE. Keys stay in auth-profiles / the credentials-file
 * pattern; this store holds connection only.
 *
 * Every mutation bumps `revision`; the config-resolution overlay's cache keys on
 * it. Deliberately fail-open: if SQLite is unavailable or the file is corrupt,
 * reads behave as empty (no overlaid connections -> 1p.json behaves as it
 * does today) and writes throw -- the runtime must never crash-loop over
 * provider connection data.
 */

// 2 adds updated_at / updated_by for #507.
// 3 adds idx_providers_router_mgmt_key for indexed Vault deletion checks (#806).
// Bumping this is what makes the migrations below run on an existing store (and
// triggers the pre-migration copy under D-687ad6f74548): a migration whose
// version does not move never executes and ships as a fix that does nothing.
const SCHEMA_VERSION = 3;
export const PROVIDERS_SCHEMA_VERSION = SCHEMA_VERSION;
const readProvidersSchema = readSettingsSchema("providers_settings", "value_json");

/** On a row that exists only to hold the switch (`provider-switch.ts`). A connect or an edit writes its own meta over it. */
export const SWITCH_ONLY_META_KEY = "switchOnly";

export interface ProviderRecord {
  id: string;
  /** Provider type: anthropic / openai / openai-codex / google / cloud-ollama /
   *  xai / bedrock / openrouter / ollama / openai_compat / vllm / sglang / ... */
  type: string;
  /** Endpoint; undefined = use the type's default. */
  baseUrl?: string;
  /** Dispatch api; undefined = type default. */
  api?: string;
  enabled: boolean;
  /** Live-discover models from baseUrl (custom-URL providers only). */
  discovery: boolean;
  /** Non-secret display/connection metadata (labels, default ctx, headers). */
  meta?: Record<string, unknown>;
  /**
   * The order the row was added in, kept so a read lists providers the same way
   * every time. NOT an operator order, and nothing writes it after the insert:
   * the operator's provider order is the routing store's `providerOrder`.
   */
  position: number;
  /**
   * When the row last changed, epoch ms. **NULL means "changed before this was
   * recorded"** -- providers.db carried no timestamp until schema 2 (#507), and
   * pre-existing rows are deliberately not backfilled: a made-up date would be
   * a lie about an operator decision, which is exactly what this column exists
   * to stop. Readers must treat undefined as unknown, not as "never changed".
   */
  updatedAt?: number;
  /** Which path last wrote the row: `operator`, `seed`, `connect`, ... Same
   *  NULL meaning as `updatedAt`. */
  updatedBy?: string;
}

/**
 * Who is writing a provider row. `enabled` is operator intent, and the store
 * has TWO writers -- the operator's switch and `upsertProvider`, which the
 * automatic seeder also calls and which overwrites `enabled` wholesale. An
 * unattributed write from the automatic path is precisely the case "who
 * switched this off" needs answered (#507), so the source is required rather
 * than optional: a default would silently attribute the seeder to whatever the
 * default said.
 */
export type ProviderWriteSource = "operator" | "seed" | "connect" | "migration" | "import" | "plan-check";
// `plan-check`: the Player One AI plan check writing its marker (`agents/providers/player-one-plans.ts`) on a row no
// operator wrote. Like `seed` and `migration` it is the platform's write, so the backup fresh check does not count it
// as a connection the operator made.

type StoreState = {
  db: DatabaseSync;
  revision: number;
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

let state: StoreState | null = null;
let openFailed = false;
// Process-wide so a re-entrant loadConfig() via createRequire (CJS) sees an
// in-flight ESM open() and fails open instead of reopening an unmigrated DB.
const openingGuard = resolveGlobalSingleton(Symbol.for("player-one.agents.providers.store-opening"), () => ({
  opening: false,
}));
let dbPathOverride: string | null = null;

/** Test hook: point the store at a temp file (null = default state dir). */
export function setProvidersDbPathForTests(p: string | null): void {
  closeProvidersStore();
  dbPathOverride = p;
  openFailed = false;
}

export function closeProvidersStore(): void {
  try {
    state?.db.close();
  } catch {
    // already closed
  }
  state = null;
}

function providersDbPath(): string {
  if (dbPathOverride) {
    return dbPathOverride;
  }
  // Hermetic tests that don't seed a store get an empty in-memory db, never a
  // developer's real providers.db.
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "providers.db");
}

/** ALTER TABLE ... ADD COLUMN is not idempotent, and a fresh store already has
 *  the column from CREATE TABLE, so adding it twice would throw on boot. */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, decl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === column)) {
    return;
  }
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS providers (
      id        TEXT PRIMARY KEY,
      type      TEXT NOT NULL,
      base_url  TEXT,
      api       TEXT,
      enabled   INTEGER NOT NULL DEFAULT 1,
      discovery INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT,
      position  INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER,
      updated_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_providers_position ON providers(position);
    CREATE TABLE IF NOT EXISTS providers_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `);
  const row = db.prepare(`SELECT value_json FROM providers_settings WHERE key = 'schema_version'`).get() as
    | { value_json: string }
    | undefined;
  const current = row ? Number(JSON.parse(row.value_json)) : 0;
  if (!Number.isFinite(current) || current > SCHEMA_VERSION) {
    // Every migration block below is `current < N`, so a version at or above the
    // newest one skips them all and `migrate()` returns normally. The store then
    // opens and is read against a schema this build does not know (#560). That is
    // unreachable through a normal release -- deploys go forward and migrations
    // are one-way -- but a hand-installed build, a misdelivered artefact or a
    // volume restored from a later one all produce it, and the failure notice
    // cannot speak because there is no failure to catch.
    emitStoreSchemaUnknown({
      store: "providers",
      recorded: row?.value_json ?? null,
      expected: SCHEMA_VERSION,
      readable: Number.isFinite(current),
    });
  }
  if (current < 2) {
    // #507: the enabled bit was unattributable -- no timestamp, no source, no
    // audit. Existing rows keep NULL in both, which honestly means "changed
    // before we recorded this"; they are not backfilled.
    addColumnIfMissing(db, "providers", "updated_at", "INTEGER");
    addColumnIfMissing(db, "providers", "updated_by", "TEXT");
  }
  if (current < 3) {
    // #806: targeted lookup for Vault deletion checks so deleting a linked router
    // management key finds its provider without scanning every row.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_providers_router_mgmt_key
        ON providers(json_extract(meta_json, '$.routerPanel.managementKeyVaultItemId'))
        WHERE meta_json IS NOT NULL
          AND json_valid(meta_json)
          AND json_extract(meta_json, '$.routerPanel.managementKeyVaultItemId') IS NOT NULL;
    `);
  }
  if (current < SCHEMA_VERSION) {
    // Forward-only migrations land here as `if (current < N) { ... }` blocks.
    db.prepare(
      `INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(JSON.stringify(SCHEMA_VERSION));
  }
}

function open(): StoreState | null {
  if (state) {
    return state;
  }
  if (openFailed || openingGuard.opening) {
    return null;
  }
  openingGuard.opening = true;
  try {
    const sqlite = requireNodeSqlite();
    const file = providersDbPath();
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const db = new sqlite.DatabaseSync(file);
    // Wait for a lock rather than failing on it (#563). Every statement in
    // migrate() is a write, so any other connection holding one -- an
    // in-process restart overlapping the old process's last writes, a CLI
    // command against a running runtime, a backup tool -- otherwise threw
    // SQLITE_BUSY on the spot, and the fail-open catch turned a lock held for
    // a moment into a surface degraded for the life of the process.
    //
    // Set BEFORE journal_mode: it is per-connection and applies only to
    // statements that follow it, and the WAL pragma is itself a write on a
    // database that is not already in WAL. 5000 matches the value the sessions,
    // usage and player-one-db stores already use.
    db.exec("PRAGMA busy_timeout = 5000;");
    // A file this build would migrate is copied first, before the WAL pragma
    // writes to it; a copy that cannot be made leaves it unmigrated and the
    // store unavailable, as any failed open does.
    try {
      copyStoreBeforeMigration({ db, file, codeVersion: SCHEMA_VERSION, readStoredVersion: readProvidersSchema });
    } catch (error) {
      db.close();
      throw error;
    }
    db.exec("PRAGMA journal_mode = WAL;");
    migrate(db);
    state = { db, revision: 1, statements: new Map() };
    return state;
  } catch (err) {
    // Fail-open: provider connection degrades to whatever 1p.json carries;
    // the runtime must keep booting.
    openFailed = true;
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(`providers store unavailable: ${detail}`);
    // A warn in the middle of a boot is not a signal anyone sees, and the
    // instance is now serving a provider list the operator did not choose
    // (#558). `retries: true` since #561 wired resetProvidersStoreFailure into
    // flushModelProviderCaches; before that it was false, and honestly so.
    emitStoreOpenFailure({ store: "providers", error: detail, retries: true });
    return null;
  } finally {
    openingGuard.opening = false;
  }
}

/**
 * Allow a retry after a failed open. Called from `flushModelProviderCaches`
 * (#561), which is the provider-side equivalent of the `flushRouterCaches`
 * call that clears the routing store's identical latch. It clears the latch
 * only: the next read re-opens, so a still-broken store simply latches again.
 */
export function resetProvidersStoreFailure(): void {
  openFailed = false;
}

/**
 * Whether the store is open: false while an open has failed, when every read
 * answers empty. For a one-time job that must not take "no row" from a store
 * it could not read.
 */
export function providersStoreAvailable(): boolean {
  return open() !== null;
}

/** Prepared-statement cache: point queries run per message for weeks. */
function stmt(s: StoreState, sql: string): ReturnType<DatabaseSync["prepare"]> {
  let prepared = s.statements.get(sql);
  if (!prepared) {
    prepared = s.db.prepare(sql);
    s.statements.set(sql, prepared);
  }
  return prepared;
}

/** Monotonic in-process revision; the overlay's compiled cache keys on it. */
export function providersStoreRevision(): number {
  return state?.revision ?? 0;
}

function bump(s: StoreState): void {
  s.revision += 1;
}

function parseMeta(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

type ProviderRow = {
  id: string;
  type: string;
  base_url: string | null;
  api: string | null;
  enabled: number;
  discovery: number;
  meta_json: string | null;
  updated_at: number | null;
  updated_by: string | null;
  position: number;
};

function rowToRecord(row: ProviderRow): ProviderRecord {
  return {
    id: row.id,
    type: row.type,
    baseUrl: row.base_url ?? undefined,
    api: row.api ?? undefined,
    enabled: row.enabled !== 0,
    discovery: row.discovery !== 0,
    meta: parseMeta(row.meta_json),
    position: row.position,
    // NULL stays undefined rather than becoming 0 or "unknown": the caller must
    // be able to tell "changed before we recorded this" from a real value.
    ...(row.updated_at === null ? {} : { updatedAt: row.updated_at }),
    ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
  };
}

/** Read every provider, ordered (overlay reads this once per revision). */
export function readProviders(): ProviderRecord[] {
  const s = open();
  if (!s) {
    return [];
  }
  const rows = s.db
    .prepare(
      `SELECT id, type, base_url, api, enabled, discovery, meta_json, position, updated_at, updated_by
         FROM providers ORDER BY position, id`,
    )
    .all() as ProviderRow[];
  return rows.map(rowToRecord);
}

/** Point lookup by id (cached prepared SELECT). */
export function getProvider(id: string): ProviderRecord | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  const row = stmt(
    s,
    `SELECT id, type, base_url, api, enabled, discovery, meta_json, position, updated_at, updated_by
       FROM providers WHERE id = ?`,
  ).get(id) as ProviderRow | undefined;
  return row ? rowToRecord(row) : undefined;
}

/** Exported so plan tests check the exact statement executed at runtime. */
export const FIND_PROVIDERS_BY_ROUTER_MANAGEMENT_KEY_SQL = `SELECT id, type, base_url, api, enabled, discovery, meta_json, position, updated_at, updated_by
   FROM providers
  WHERE meta_json IS NOT NULL
    AND json_valid(meta_json)
    AND json_extract(meta_json, '$.routerPanel.managementKeyVaultItemId') = ?
  ORDER BY position, id`;

/**
 * Targeted indexed lookup of providers whose server-owned router management key
 * names `vaultItemId` (uses `idx_providers_router_mgmt_key`). Throws when the
 * store cannot open so deletion checks fail closed instead of reading "unused".
 */
export function findProvidersByRouterManagementKey(vaultItemId: string): ProviderRecord[] {
  const s = open();
  if (!s) {
    throw new Error("providers store unavailable");
  }
  const rows = stmt(s, FIND_PROVIDERS_BY_ROUTER_MANAGEMENT_KEY_SQL).all(vaultItemId) as ProviderRow[];
  return rows.map(rowToRecord);
}

/**
 * Create or replace one provider. Throws on store failure -- writes must never
 * silently no-op. A new provider is appended last; an existing one keeps its place.
 */
export function upsertProvider(
  rec: Omit<ProviderRecord, "position" | "updatedAt" | "updatedBy">,
  source: ProviderWriteSource,
): void {
  const s = open();
  if (!s) {
    throw new Error("providers store unavailable");
  }
  const position = nextPosition(s);
  s.db
    .prepare(
      // `enabled` is operator intent (the provider arm of the three-level
      // disable family). This upsert overwrites it wholesale, so every
      // AUTOMATIC caller must skip existing rows the way seedProvidersStore
      // does -- seed.operator-enabled-pin.test.ts is that contract's guard.
      `INSERT INTO providers (id, type, base_url, api, enabled, discovery, meta_json, position,
                              updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         type = excluded.type, base_url = excluded.base_url, api = excluded.api,
         enabled = excluded.enabled, discovery = excluded.discovery,
         meta_json = excluded.meta_json,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    )
    .run(
      rec.id,
      rec.type,
      rec.baseUrl ?? null,
      rec.api ?? null,
      rec.enabled ? 1 : 0,
      rec.discovery ? 1 : 0,
      rec.meta ? JSON.stringify(rec.meta) : null,
      position,
      Date.now(),
      source,
    );
  bump(s);
}

function nextPosition(s: StoreState): number {
  const row = s.db.prepare(`SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM providers`).get() as {
    pos: number;
  };
  return row.pos;
}

export function deleteProvider(id: string): void {
  const s = open();
  if (!s) {
    throw new Error("providers store unavailable");
  }
  s.db.prepare(`DELETE FROM providers WHERE id = ?`).run(id);
  bump(s);
}

/** Throws when `id` has no row: a switch that changed nothing must never read as saved (`provider-switch.ts` makes one). */
export function setProviderEnabled(id: string, enabled: boolean, source: ProviderWriteSource): void {
  const s = open();
  if (!s) {
    throw new Error("providers store unavailable");
  }
  const { changes } = s.db
    .prepare(`UPDATE providers SET enabled = ?, updated_at = ?, updated_by = ? WHERE id = ?`)
    .run(enabled ? 1 : 0, Date.now(), source, id);
  if (Number(changes) === 0) {
    throw new Error(`provider "${id}" has no record to switch`);
  }
  bump(s);
}

/**
 * A full restore's staged copy of providers.db takes THIS install's `meta[metaKey]` on row `providerId`, not the
 * source's: the target's own value from `liveFile` replaces the staged one, or is dropped when the target has none.
 * When the staged copy has no such row and the target's carries the key, the target's row is added as it is. Opens the
 * staged copy (which nothing else has open) and the live file read-only; both are closed before it returns.
 */
export function keepTargetProviderMetaKey(
  stagedFile: string,
  liveFile: string,
  providerId: string,
  metaKey: string,
): void {
  const sqlite = requireNodeSqlite();
  // Either file may come from another schema version: read whole rows, and write only columns the staged copy has.
  const columnsOf = (db: DatabaseSync): Set<string> =>
    new Set((db.prepare(`PRAGMA table_info(providers)`).all() as Array<{ name: string }>).map((c) => c.name));
  let liveRow: Record<string, unknown> | undefined;
  if (fs.existsSync(liveFile)) {
    const live = new sqlite.DatabaseSync(liveFile, { readOnly: true });
    try {
      if (columnsOf(live).has("meta_json")) {
        liveRow = live.prepare(`SELECT * FROM providers WHERE id = ?`).get(providerId) as
          | Record<string, unknown>
          | undefined;
      }
    } finally {
      live.close();
    }
  }
  const liveMeta = parseMeta(typeof liveRow?.meta_json === "string" ? liveRow.meta_json : null);
  const liveValue = liveMeta && Object.hasOwn(liveMeta, metaKey) ? liveMeta[metaKey] : undefined;
  const staged = new sqlite.DatabaseSync(stagedFile);
  try {
    const columns = columnsOf(staged);
    if (!columns.has("meta_json")) {
      return;
    }
    const stagedRow = staged.prepare(`SELECT meta_json FROM providers WHERE id = ?`).get(providerId) as
      | { meta_json: string | null }
      | undefined;
    if (stagedRow) {
      const meta = { ...parseMeta(stagedRow.meta_json) };
      delete meta[metaKey];
      if (liveValue !== undefined) {
        meta[metaKey] = liveValue;
      }
      const metaJson = Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;
      if (metaJson !== stagedRow.meta_json) {
        staged.prepare(`UPDATE providers SET meta_json = ? WHERE id = ?`).run(metaJson, providerId);
      }
      return;
    }
    if (!liveRow || liveValue === undefined) {
      return;
    }
    const position = (
      staged.prepare(`SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM providers`).get() as { pos: number }
    ).pos;
    const row: Record<string, unknown> = { ...liveRow, position };
    const names = Object.keys(row).filter((name) => columns.has(name));
    const values = names.map((name) => {
      const value = row[name];
      return typeof value === "string" || typeof value === "number" || typeof value === "bigint" ? value : null;
    });
    staged
      .prepare(
        `INSERT INTO providers (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      )
      .run(...values);
  } finally {
    staged.close();
  }
}

export function countProviders(): number {
  const s = open();
  if (!s) {
    return 0;
  }
  return (s.db.prepare(`SELECT COUNT(*) AS n FROM providers`).get() as { n: number }).n;
}

/**
 * The seeding-migration marker: the value the store was seeded from
 * (`models.providers`), or undefined if it has never been migrated. It is the
 * seed's own run-once gate, so a boot that has already seeded does not re-check
 * every provider. Fail-open: undefined on any error.
 */
export function providersStoreMigratedFrom(): string | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  try {
    const row = stmt(s, `SELECT value_json FROM providers_settings WHERE key = 'migratedFrom'`).get() as
      | { value_json: string }
      | undefined;
    return row ? (JSON.parse(row.value_json) as string) : undefined;
  } catch {
    return undefined;
  }
}

/** Stamp the seeding-migration marker (the seed's own run-once gate). */
export function markProvidersStoreMigrated(from: string): void {
  const s = open();
  if (!s) {
    throw new Error("providers store unavailable");
  }
  s.db
    .prepare(
      `INSERT INTO providers_settings (key, value_json) VALUES ('migratedFrom', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(JSON.stringify(from));
  bump(s);
}
