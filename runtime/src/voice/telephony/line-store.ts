/**
 * The phone line registry: one row per line in `<state>/phone-lines.db`.
 *
 * A line is a key (private-repo/1p/plans/voice/sections/03-telephony-bridge.md): the `ek_` key the
 * provider presents lives in the api-keys store; this store holds what the
 * key means -- the agent it is scoped to, the provider, the numbers, which
 * numbers are the operator's, the control recipe and the webhook secret.
 *
 * Mirrors agents/providers/store.ts: node:sqlite, the runtime process the
 * single writer, deliberately fail-open. If the file cannot be opened, reads
 * answer "no lines" and writes throw; the runtime must never crash-loop over
 * telephony data.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { copyStoreBeforeMigration, readSettingsSchema } from "../../player-one-db/store-pre-migration-copy.js";
import { normalizeControlRecipe, type PhoneLineControlRecipe } from "./control.js";

const log = createSubsystemLogger("phone-lines-store");

// 2 adds the vault item ids; `webhook_secret` stays only so a pre-vault row can be recognised and refused.
// 3 adds the flush token. 4 adds the caller-chat policy and the number bindings. 5 adds the provider's end reason on a call.
// 6 adds `held_at`: a line a full restore brought, paused until Go live.
// 7 adds `pin_attempts`: outcomes of spoken/keypad PIN checks for per-call and hourly lockouts (never digits).
const SCHEMA_VERSION = 8;
const readPhoneLinesSchema = readSettingsSchema("phone_lines_settings", "value_json");

export const PHONE_LINE_MODES = ["brain", "consult"] as const;
export type PhoneLineMode = (typeof PHONE_LINE_MODES)[number];
export const DEFAULT_PHONE_LINE_MODE: PhoneLineMode = "brain";

export function isPhoneLineMode(value: unknown): value is PhoneLineMode {
  return typeof value === "string" && (PHONE_LINE_MODES as readonly string[]).includes(value);
}

/**
 * Where an unbound inbound caller's words go (operator ruling, 2026-09-04):
 * `per-caller` gives each number one chat that every call from it continues,
 * the way channels give each sender one chat since #437; `per-call` gives
 * every call a chat of its own.
 */
export const PHONE_LINE_CALLER_CHATS = ["per-caller", "per-call"] as const;
export type PhoneLineCallerChats = (typeof PHONE_LINE_CALLER_CHATS)[number];
export const DEFAULT_PHONE_LINE_CALLER_CHATS: PhoneLineCallerChats = "per-caller";

export function isPhoneLineCallerChats(value: unknown): value is PhoneLineCallerChats {
  return typeof value === "string" && (PHONE_LINE_CALLER_CHATS as readonly string[]).includes(value);
}

/** One number-to-chat rule, checked before the policy: `chat` is a session key of the line's agent, `main`, or `per-call`. */
export type PhoneLineBinding = { number: string; chat: string };
export const PHONE_LINE_BINDING_MAIN = "main";
export const PHONE_LINE_BINDING_PER_CALL = "per-call";

export type PhoneLineRecord = {
  lineId: string;
  /** The agent every call on this line is answered by. */
  agentId: string;
  name?: string;
  /** An open string: `vapi` first; any platform that takes a custom-LLM URL, posts webhook events and exposes say and end controls. */
  provider: string;
  /** `brain`: the provider calls our /v1 every turn (v1, the only mode implemented). `consult` is reserved for v2. */
  mode: PhoneLineMode;
  /** The line's own numbers. */
  numbers: string[];
  /** Numbers that belong to the operator: calls from them join the agent's main chat. */
  operatorNumbers: string[];
  control?: PhoneLineControlRecipe;
  /**
   * The provider's token for "speak the buffered text now", written after each
   * closed say block on the call's stream (voice/telephony/spoken-stream.ts).
   * Vapi's is `<flush />`; a provider without one leaves it unset.
   */
  flushToken?: string;
  /** Where an unbound caller's words go; absent means the default, `per-caller`. */
  callerChats?: PhoneLineCallerChats;
  /** Number-to-chat rules (E.164 numbers), checked before the policy; absent means none. */
  bindings?: PhoneLineBinding[];
  /**
   * The project the line was registered in: the chats its calls open are filed there before their first turn, so the
   * calls pay from that project's pool. Absent on a line registered before this was kept; its chats stay in Default.
   */
  projectId?: string;
  /** The api-keys row holding the line key's hash. */
  apiKeyId: string;
  keyPrefix: string;
  /** The vault item holding the line key's value; the provider is given it through the vault, never through us. */
  keyVaultItemId?: string;
  /** The vault item holding the webhook secret the provider presents on end-of-call events. */
  webhookSecretVaultItemId?: string;
  /**
   * True for a row written before the secrets moved to the vault: its webhook
   * secret sat in plaintext here and in the receipt that showed it. Such a
   * line is refused everywhere and must be removed and registered again; the
   * value itself is never read back.
   */
  legacyPlaintextSecret: boolean;
  /**
   * When a full restore brought this line, paused until the operator presses
   * Go live (backup/restore-hold.ts). A held line is refused on the auth path,
   * so the old instance and this one never answer the same number.
   */
  heldAt?: number;
  createdAt: number;
  updatedAt: number;
};

/** A line the runtime will not serve: registered before its secrets lived in the vault. */
export function needsReregistration(
  line: Pick<PhoneLineRecord, "legacyPlaintextSecret" | "keyVaultItemId" | "webhookSecretVaultItemId">,
): boolean {
  return line.legacyPlaintextSecret || !line.keyVaultItemId || !line.webhookSecretVaultItemId;
}

export const REREGISTER_MESSAGE =
  "This line was registered before its secrets moved to the vault, so its webhook secret was shown in plain text. Remove the line and register it again; the new receipt carries vault references only.";

type StoreState = {
  db: DatabaseSync;
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

let state: StoreState | null = null;
let openFailed = false;
let dbPathOverride: string | null = null;

/** Test hook: point the store at a temp file (null = default state dir). */
export function setPhoneLinesDbPathForTests(p: string | null): void {
  closePhoneLinesStore();
  dbPathOverride = p;
  openFailed = false;
}

export function closePhoneLinesStore(): void {
  try {
    state?.db.close();
  } catch {
    // already closed
  }
  state = null;
}

function phoneLinesDbPath(): string {
  if (dbPathOverride) {
    return dbPathOverride;
  }
  // Hermetic tests that do not point the store anywhere get an empty
  // in-memory db, never a developer's real registry.
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolvePlayerOneStateDir(), "phone-lines.db");
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS phone_lines (
      line_id               TEXT PRIMARY KEY,
      agent_id              TEXT NOT NULL,
      name                  TEXT,
      provider              TEXT NOT NULL,
      mode                  TEXT NOT NULL DEFAULT 'brain',
      numbers_json          TEXT NOT NULL,
      operator_numbers_json TEXT NOT NULL,
      control_json          TEXT,
      flush_token           TEXT,
      caller_chats          TEXT,
      bindings_json         TEXT,
      api_key_id            TEXT NOT NULL,
      key_prefix            TEXT NOT NULL,
      webhook_secret        TEXT,
      key_vault_item_id     TEXT,
      webhook_secret_vault_item_id TEXT,
      held_at               INTEGER,
      project_id            TEXT,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_phone_lines_agent ON phone_lines(agent_id);
    CREATE INDEX IF NOT EXISTS idx_phone_lines_api_key ON phone_lines(api_key_id);
    CREATE TABLE IF NOT EXISTS calls (
      id               TEXT PRIMARY KEY,
      provider_call_id TEXT,
      call_token       TEXT,
      line_id          TEXT NOT NULL,
      session_key      TEXT NOT NULL,
      transport        TEXT NOT NULL,
      direction        TEXT NOT NULL,
      from_number      TEXT,
      to_number        TEXT,
      started_at       INTEGER NOT NULL,
      last_turn_at     INTEGER NOT NULL,
      ended_at         INTEGER,
      outcome          TEXT,
      provider_reason  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_calls_provider ON calls(provider_call_id);
    CREATE INDEX IF NOT EXISTS idx_calls_token ON calls(call_token);
    CREATE INDEX IF NOT EXISTS idx_calls_open ON calls(ended_at);
    CREATE INDEX IF NOT EXISTS idx_calls_chat_nocase ON calls(session_key COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_calls_provider_nocase ON calls(provider_call_id COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_calls_token_nocase ON calls(call_token COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS phone_lines_settings (
      key        TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pin_attempts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      attempted_at  INTEGER NOT NULL,
      line_id       TEXT NOT NULL,
      caller_number TEXT,
      call_id       TEXT NOT NULL,
      outcome       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pin_attempts_time ON pin_attempts(attempted_at);
    CREATE INDEX IF NOT EXISTS idx_pin_attempts_call ON pin_attempts(call_id);
  `);
  const row = db.prepare(`SELECT value_json FROM phone_lines_settings WHERE key = 'schema_version'`).get() as
    | { value_json: string }
    | undefined;
  const current = row ? Number(JSON.parse(row.value_json)) : 0;
  if (!Number.isFinite(current) || current > SCHEMA_VERSION) {
    // The store-open notices (agents/store-open-events.ts) word each store
    // for the operator and know only providers and routing; a telephony
    // registry is not worth a third wording yet, so this one logs.
    log.warn(
      `phone lines store schema ${row?.value_json ?? "unreadable"} is newer than this build's ${SCHEMA_VERSION}`,
    );
  }
  if (current < 2) {
    addColumnIfMissing(db, "phone_lines", "key_vault_item_id", "TEXT");
    addColumnIfMissing(db, "phone_lines", "webhook_secret_vault_item_id", "TEXT");
  }
  if (current < 3) {
    addColumnIfMissing(db, "phone_lines", "flush_token", "TEXT");
  }
  if (current < 4) {
    addColumnIfMissing(db, "phone_lines", "caller_chats", "TEXT");
    addColumnIfMissing(db, "phone_lines", "bindings_json", "TEXT");
  }
  if (current < 5) {
    addColumnIfMissing(db, "calls", "provider_reason", "TEXT");
  }
  if (current < 6) {
    addColumnIfMissing(db, "phone_lines", "held_at", "INTEGER");
  }
  if (current < 8) {
    // The project the line was registered in. A line registered before this has none and its chats stay in Default.
    addColumnIfMissing(db, "phone_lines", "project_id", "TEXT");
  }
  if (current < SCHEMA_VERSION) {
    db.prepare(
      `INSERT INTO phone_lines_settings (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(JSON.stringify(SCHEMA_VERSION));
  }
}

/** ALTER TABLE ... ADD COLUMN is not idempotent, and a fresh store already has the column from CREATE TABLE. */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, decl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === column)) {
    return;
  }
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

function open(): StoreState | null {
  if (state) {
    return state;
  }
  if (openFailed) {
    return null;
  }
  try {
    const sqlite = requireNodeSqlite();
    const file = phoneLinesDbPath();
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const db = new sqlite.DatabaseSync(file);
    // Same order and value as the providers store (#563): busy_timeout first,
    // because the WAL pragma is itself a write on a database not yet in WAL.
    db.exec("PRAGMA busy_timeout = 5000;");
    // A file this build would migrate is copied first, before the WAL pragma
    // writes to it; a copy that cannot be made leaves it unmigrated and the
    // store unavailable, as any failed open does.
    try {
      copyStoreBeforeMigration({ db, file, codeVersion: SCHEMA_VERSION, readStoredVersion: readPhoneLinesSchema });
    } catch (error) {
      db.close();
      throw error;
    }
    db.exec("PRAGMA journal_mode = WAL;");
    migrate(db);
    state = { db, statements: new Map() };
    return state;
  } catch (err) {
    openFailed = true;
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(`phone lines store unavailable: ${detail}; lines read as none until restart`);
    return null;
  }
}

function stmt(s: StoreState, sql: string): ReturnType<DatabaseSync["prepare"]> {
  let prepared = s.statements.get(sql);
  if (!prepared) {
    prepared = s.db.prepare(sql);
    s.statements.set(sql, prepared);
  }
  return prepared;
}

function requireStore(): StoreState {
  const s = open();
  if (!s) {
    throw new Error("phone line store unavailable");
  }
  return s;
}

type PhoneLineRow = {
  line_id: string;
  agent_id: string;
  name: string | null;
  provider: string;
  mode: string;
  numbers_json: string;
  operator_numbers_json: string;
  control_json: string | null;
  flush_token: string | null;
  caller_chats: string | null;
  bindings_json: string | null;
  api_key_id: string;
  key_prefix: string;
  webhook_secret: string | null;
  key_vault_item_id: string | null;
  webhook_secret_vault_item_id: string | null;
  held_at: number | null;
  project_id: string | null;
  created_at: number;
  updated_at: number;
};

function parseStringList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseControl(raw: string | null): PhoneLineControlRecipe | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return normalizeControlRecipe(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

function parseBindings(raw: string | null): PhoneLineBinding[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (item): item is PhoneLineBinding =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as PhoneLineBinding).number === "string" &&
        typeof (item as PhoneLineBinding).chat === "string",
    );
  } catch {
    return [];
  }
}

function rowToRecord(row: PhoneLineRow): PhoneLineRecord {
  const control = parseControl(row.control_json);
  const bindings = parseBindings(row.bindings_json);
  return {
    lineId: row.line_id,
    agentId: row.agent_id,
    ...(row.name ? { name: row.name } : {}),
    provider: row.provider,
    mode: isPhoneLineMode(row.mode) ? row.mode : DEFAULT_PHONE_LINE_MODE,
    numbers: parseStringList(row.numbers_json),
    operatorNumbers: parseStringList(row.operator_numbers_json),
    ...(control ? { control } : {}),
    ...(row.flush_token ? { flushToken: row.flush_token } : {}),
    ...(isPhoneLineCallerChats(row.caller_chats) ? { callerChats: row.caller_chats } : {}),
    ...(bindings.length ? { bindings } : {}),
    apiKeyId: row.api_key_id,
    keyPrefix: row.key_prefix,
    ...(row.key_vault_item_id ? { keyVaultItemId: row.key_vault_item_id } : {}),
    ...(row.webhook_secret_vault_item_id ? { webhookSecretVaultItemId: row.webhook_secret_vault_item_id } : {}),
    // The plaintext column is read for its presence only; its value never leaves the store.
    legacyPlaintextSecret: row.webhook_secret !== null,
    ...(row.held_at !== null && row.held_at !== undefined ? { heldAt: row.held_at } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_COLUMNS = `line_id, agent_id, name, provider, mode, numbers_json, operator_numbers_json, control_json,
  flush_token, caller_chats, bindings_json, api_key_id, key_prefix, webhook_secret, key_vault_item_id,
  webhook_secret_vault_item_id, held_at, project_id, created_at, updated_at`;

/** Every line, oldest first; a line for one agent when `agentId` is given. Fail-open: empty when the store is unavailable. */
export function listPhoneLines(filter?: { agentId?: string }): PhoneLineRecord[] {
  const s = open();
  if (!s) {
    return [];
  }
  try {
    const rows = filter?.agentId
      ? (stmt(s, `SELECT ${SELECT_COLUMNS} FROM phone_lines WHERE agent_id = ? ORDER BY created_at ASC`).all(
          filter.agentId,
        ) as PhoneLineRow[])
      : (stmt(s, `SELECT ${SELECT_COLUMNS} FROM phone_lines ORDER BY created_at ASC`).all() as PhoneLineRow[]);
    return rows.map(rowToRecord);
  } catch (err) {
    log.warn(`phone lines read failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * The project each of one agent's lines files its calls' chats in, undefined for a line with none. Throws when the
 * store can't be read, for a caller that must not take that for "no lines".
 */
export function listPhoneLineProjectsStrict(agentId: string): Array<string | undefined> {
  const rows = stmt(
    requireStore(),
    `SELECT project_id FROM phone_lines WHERE lower(trim(agent_id)) = ? ORDER BY created_at ASC`,
  ).all(agentId.trim().toLowerCase()) as Array<{ project_id: string | null }>;
  return rows.map((row) => row.project_id?.trim() || undefined);
}

export function getPhoneLine(lineId: string): PhoneLineRecord | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  try {
    const row = stmt(s, `SELECT ${SELECT_COLUMNS} FROM phone_lines WHERE line_id = ?`).get(lineId) as
      | PhoneLineRow
      | undefined;
    return row ? rowToRecord(row) : undefined;
  } catch (err) {
    log.warn(`phone line read failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** The line a presented key belongs to: the auth path's lookup, so it fails closed on any error. */
export function getPhoneLineByApiKeyId(apiKeyId: string): PhoneLineRecord | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  try {
    const row = stmt(s, `SELECT ${SELECT_COLUMNS} FROM phone_lines WHERE api_key_id = ?`).get(apiKeyId) as
      | PhoneLineRow
      | undefined;
    return row ? rowToRecord(row) : undefined;
  } catch {
    return undefined;
  }
}

/** Insert a line. Throws when the store is unavailable or the id exists: registration must not half-succeed silently. */
export function insertPhoneLine(record: PhoneLineRecord): void {
  const s = requireStore();
  stmt(
    s,
    `INSERT INTO phone_lines
       (line_id, agent_id, name, provider, mode, numbers_json, operator_numbers_json, control_json, flush_token,
        caller_chats, bindings_json, api_key_id, key_prefix, webhook_secret, key_vault_item_id,
        webhook_secret_vault_item_id, project_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
  ).run(
    record.lineId,
    record.agentId,
    record.name ?? null,
    record.provider,
    record.mode,
    JSON.stringify(record.numbers),
    JSON.stringify(record.operatorNumbers),
    record.control ? JSON.stringify(record.control) : null,
    record.flushToken ?? null,
    record.callerChats ?? null,
    record.bindings?.length ? JSON.stringify(record.bindings) : null,
    record.apiKeyId,
    record.keyPrefix,
    record.keyVaultItemId ?? null,
    record.webhookSecretVaultItemId ?? null,
    record.projectId ?? null,
    record.createdAt,
    record.updatedAt,
  );
}

/** Give a line its project when it has none. False when the line has one already, or there is no such line. */
export function setPhoneLineProjectIfUnset(lineId: string, projectId: string): boolean {
  const s = requireStore();
  const result = stmt(s, `UPDATE phone_lines SET project_id = ? WHERE line_id = ? AND project_id IS NULL`).run(
    projectId,
    lineId,
  );
  return Number(result.changes ?? 0) > 0;
}

const PROJECT_BACKFILL_KEY = "project_backfill_done";

/** Whether the one-time fill of the lines registered before they kept a project has finished. */
export function phoneLineProjectBackfillDone(): boolean {
  const s = requireStore();
  return Boolean(stmt(s, `SELECT 1 FROM phone_lines_settings WHERE key = ?`).get(PROJECT_BACKFILL_KEY));
}

export function markPhoneLineProjectBackfillDone(): void {
  const s = requireStore();
  stmt(
    s,
    `INSERT INTO phone_lines_settings (key, value_json) VALUES (?, 'true')
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(PROJECT_BACKFILL_KEY);
}

/**
 * Rewrite a line's settings in place: name, mode, numbers, operator numbers,
 * control recipe, flush token, caller-chat policy, bindings, updated at. The key, the secrets, the agent
 * and the provider stay as they are. False when no such line exists.
 */
export function updatePhoneLineSettings(record: PhoneLineRecord): boolean {
  const s = requireStore();
  const result = stmt(
    s,
    `UPDATE phone_lines
       SET name = ?, mode = ?, numbers_json = ?, operator_numbers_json = ?, control_json = ?, flush_token = ?,
           caller_chats = ?, bindings_json = ?, updated_at = ?
     WHERE line_id = ?`,
  ).run(
    record.name ?? null,
    record.mode,
    JSON.stringify(record.numbers),
    JSON.stringify(record.operatorNumbers),
    record.control ? JSON.stringify(record.control) : null,
    record.flushToken ?? null,
    record.callerChats ?? null,
    record.bindings?.length ? JSON.stringify(record.bindings) : null,
    record.updatedAt,
    record.lineId,
  );
  return Number(result.changes) > 0;
}

/** Test-only: make a row look like one written before the secrets moved to the vault. */
export function writeLegacyPlaintextSecretForTests(lineId: string, value: string): void {
  const s = requireStore();
  stmt(
    s,
    `UPDATE phone_lines SET webhook_secret = ?, key_vault_item_id = NULL, webhook_secret_vault_item_id = NULL WHERE line_id = ?`,
  ).run(value, lineId);
}

export function deletePhoneLine(lineId: string): boolean {
  const s = requireStore();
  const result = stmt(s, `DELETE FROM phone_lines WHERE line_id = ?`).run(lineId);
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// The restore hold. A full restore stages a snapshot of this store and holds
// every servable line in the STAGED COPY before the restart puts it in place;
// Go live releases exactly the lines it held.
// ---------------------------------------------------------------------------

/** What a caller of a held line is told. */
export const PHONE_LINE_HELD_MESSAGE =
  "This line arrived with a restore and is paused until the operator presses Go live on the new instance.";

/**
 * Holds every servable line in a staged snapshot of this store, at `file`,
 * which no process has open. Brings the copy's schema up to date first, as the
 * store would on open. Returns each held line's id and display name when set;
 * a line already refused everywhere (registered before its secrets moved to
 * the vault) is left alone.
 */
export function holdPhoneLinesWithNamesInStagedStore(
  file: string,
  heldAt: number,
): Array<{ id: string; name?: string }> {
  const sqlite = requireNodeSqlite();
  const db = new sqlite.DatabaseSync(file);
  try {
    migrate(db);
    const rows = db
      .prepare(
        `SELECT line_id, name FROM phone_lines
          WHERE held_at IS NULL AND webhook_secret IS NULL
            AND key_vault_item_id IS NOT NULL AND webhook_secret_vault_item_id IS NOT NULL
          ORDER BY created_at ASC`,
      )
      .all() as Array<{ line_id: string; name: string | null }>;
    const hold = db.prepare(`UPDATE phone_lines SET held_at = ? WHERE line_id = ?`);
    for (const row of rows) {
      hold.run(heldAt, row.line_id);
    }
    return rows.map((row) => {
      const name = typeof row.name === "string" ? row.name.trim() : "";
      return name ? { id: row.line_id, name } : { id: row.line_id };
    });
  } finally {
    db.close();
  }
}

/**
 * Holds every servable line in a staged snapshot of this store, at `file`,
 * which no process has open. Returns the ids it held.
 */
export function holdPhoneLinesInStagedStore(file: string, heldAt: number): string[] {
  return holdPhoneLinesWithNamesInStagedStore(file, heldAt).map((line) => line.id);
}

/** Test-only: hold one line in the live store, as a restore's staged copy would have arrived. */
export function holdPhoneLineForTests(lineId: string, heldAt: number = Date.now()): void {
  const s = requireStore();
  stmt(s, `UPDATE phone_lines SET held_at = ? WHERE line_id = ?`).run(heldAt, lineId);
}

/** Releases the hold on exactly these lines in the live store; returns the ids it released. */
export function releasePhoneLineHolds(lineIds: readonly string[]): string[] {
  const s = requireStore();
  const released: string[] = [];
  for (const lineId of lineIds) {
    const result = stmt(s, `UPDATE phone_lines SET held_at = NULL WHERE line_id = ? AND held_at IS NOT NULL`).run(
      lineId,
    );
    if (Number(result.changes) > 0) {
      released.push(lineId);
    }
  }
  return released;
}

// ---------------------------------------------------------------------------
// Calls. The in-memory voice session registry stays the hot path; this table
// is the durable copy (operator decision, 2026-09-03): one row per call, the
// provider's call id and our token, the chat it landed in, and when it last
// turned, so a restart can rehydrate a live call and end a stale one.

export type PhoneCallRecord = {
  id: string;
  /** The provider's stable call id; absent until a prepared outbound call connects. */
  providerCallId?: string;
  /** Our `phone_line prepare` token; absent on an inbound call. */
  callToken?: string;
  lineId: string;
  sessionKey: string;
  transport: string;
  direction: "inbound" | "outbound";
  from?: string;
  to?: string;
  startedAt: number;
  lastTurnAt: number;
  endedAt?: number;
  /**
   * How the call ended: the same resolved outcome the chat's ended entry
   * carries (`caller-hung-up`, `agent-hung-up`, `idle`, `time-limit`,
   * `provider-ended`, `stale-at-boot`, ...), so the Phone lines page and the
   * card read one fact.
   */
  outcome?: string;
  /** The provider's own end reason, verbatim, when its event carried one. */
  providerReason?: string;
};

type CallRow = {
  id: string;
  provider_call_id: string | null;
  call_token: string | null;
  line_id: string;
  session_key: string;
  transport: string;
  direction: string;
  from_number: string | null;
  to_number: string | null;
  started_at: number;
  last_turn_at: number;
  ended_at: number | null;
  outcome: string | null;
  provider_reason: string | null;
};

const CALL_COLUMNS = `id, provider_call_id, call_token, line_id, session_key, transport, direction, from_number, to_number,
  started_at, last_turn_at, ended_at, outcome, provider_reason`;

function rowToCall(row: CallRow): PhoneCallRecord {
  return {
    id: row.id,
    ...(row.provider_call_id ? { providerCallId: row.provider_call_id } : {}),
    ...(row.call_token ? { callToken: row.call_token } : {}),
    lineId: row.line_id,
    sessionKey: row.session_key,
    transport: row.transport,
    direction: row.direction === "outbound" ? "outbound" : "inbound",
    ...(row.from_number ? { from: row.from_number } : {}),
    ...(row.to_number ? { to: row.to_number } : {}),
    startedAt: row.started_at,
    lastTurnAt: row.last_turn_at,
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.provider_reason ? { providerReason: row.provider_reason } : {}),
  };
}

/** Record a call the moment it exists: at `prepare` (token only) or at an inbound first turn (provider id). Throws when the store is unavailable. */
export function insertCall(record: PhoneCallRecord): void {
  const s = requireStore();
  stmt(
    s,
    `INSERT INTO calls
       (id, provider_call_id, call_token, line_id, session_key, transport, direction, from_number, to_number,
        started_at, last_turn_at, ended_at, outcome, provider_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.providerCallId ?? null,
    record.callToken ?? null,
    record.lineId,
    record.sessionKey,
    record.transport,
    record.direction,
    record.from ?? null,
    record.to ?? null,
    record.startedAt,
    record.lastTurnAt,
    record.endedAt ?? null,
    record.outcome ?? null,
    record.providerReason ?? null,
  );
}

/** The open call for a provider call id or a prepare token, whichever the caller knows. Fail-open: undefined. */
export function findOpenCall(locator: { providerCallId?: string; callToken?: string }): PhoneCallRecord | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  try {
    if (locator.providerCallId) {
      const row = stmt(s, `SELECT ${CALL_COLUMNS} FROM calls WHERE provider_call_id = ? AND ended_at IS NULL`).get(
        locator.providerCallId,
      ) as CallRow | undefined;
      if (row) {
        return rowToCall(row);
      }
    }
    if (locator.callToken) {
      const row = stmt(s, `SELECT ${CALL_COLUMNS} FROM calls WHERE call_token = ? AND ended_at IS NULL`).get(
        locator.callToken,
      ) as CallRow | undefined;
      return row ? rowToCall(row) : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Every call not yet ended, oldest first. Boot reads this to rehydrate or close them. Fail-open: empty. */
export function listOpenCalls(): PhoneCallRecord[] {
  const s = open();
  if (!s) {
    return [];
  }
  try {
    const rows = stmt(
      s,
      `SELECT ${CALL_COLUMNS} FROM calls WHERE ended_at IS NULL ORDER BY started_at ASC`,
    ).all() as CallRow[];
    return rows.map(rowToCall);
  } catch {
    return [];
  }
}

/** Where a page of calls ends: the last row's sort key, handed back as the next page's `before`. */
export type CallsPageCursor = { startedAt: number; id: string };

/**
 * A page of calls, newest first: `started_at` descending, then `id`
 * descending, so two calls started in the same millisecond page in one fixed
 * order and a cursor never skips or repeats a row. One line's when `lineId`
 * is given; from the row after `before` when given. Read by the admin page's
 * `phoneLine.calls` (admin-methods.ts). Fail-open: empty.
 */
export function listCalls(filter: { lineId?: string; limit: number; before?: CallsPageCursor }): PhoneCallRecord[] {
  const s = open();
  if (!s) {
    return [];
  }
  try {
    const limit = Math.max(1, Math.floor(filter.limit));
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.lineId) {
      clauses.push("line_id = ?");
      args.push(filter.lineId);
    }
    if (filter.before) {
      clauses.push("(started_at < ? OR (started_at = ? AND id < ?))");
      args.push(filter.before.startedAt, filter.before.startedAt, filter.before.id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = stmt(s, `SELECT ${CALL_COLUMNS} FROM calls ${where} ORDER BY started_at DESC, id DESC LIMIT ?`).all(
      ...args,
      limit,
    ) as CallRow[];
    return rows.map(rowToCall);
  } catch (err) {
    log.warn(`calls page read failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** A prepared outbound call has connected: the provider's id, its numbers and its first turn. */
export function bindCallProviderId(params: {
  callToken: string;
  providerCallId: string;
  from?: string;
  to?: string;
  now?: number;
}): boolean {
  const s = requireStore();
  const now = params.now ?? Date.now();
  const result = stmt(
    s,
    `UPDATE calls SET provider_call_id = ?, from_number = COALESCE(?, from_number), to_number = COALESCE(?, to_number),
       last_turn_at = ?
     WHERE call_token = ? AND ended_at IS NULL`,
  ).run(params.providerCallId, params.from ?? null, params.to ?? null, now, params.callToken);
  return Number(result.changes) > 0;
}

/** One small write per turn: when the call last turned. Never throws; a missed stamp costs one lease window at boot. */
export function stampCallTurn(providerCallId: string, now: number = Date.now()): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  try {
    const result = stmt(s, `UPDATE calls SET last_turn_at = ? WHERE provider_call_id = ? AND ended_at IS NULL`).run(
      now,
      providerCallId,
    );
    return Number(result.changes) > 0;
  } catch (err) {
    log.warn(`call turn stamp failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Close the row. Idempotent: an already-ended call is left as it was. Never throws. */
/**
 * Close a call row with the resolved outcome, the same value the ended entry
 * gets, and the provider's reason when there was one (Lane D, 2026-09-04:
 * the page had been reading the exit's reason word while the card read the
 * outcome, and the two disagreed).
 */
export function endCallRecord(
  locator: { providerCallId?: string; callToken?: string; id?: string },
  outcome: string,
  now: number = Date.now(),
  providerReason?: string,
): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  try {
    const where = locator.id
      ? { sql: "id = ?", value: locator.id }
      : locator.providerCallId
        ? { sql: "provider_call_id = ?", value: locator.providerCallId }
        : locator.callToken
          ? { sql: "call_token = ?", value: locator.callToken }
          : undefined;
    if (!where) {
      return false;
    }
    const result = stmt(
      s,
      `UPDATE calls SET ended_at = ?, outcome = ?, provider_reason = ? WHERE ${where.sql} AND ended_at IS NULL`,
    ).run(now, outcome, providerReason ?? null, where.value);
    return Number(result.changes) > 0;
  } catch (err) {
    log.warn(`call end record failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

const VOICE_CHAT_MARKER = ":voice:";

/**
 * Which of these chats a call record names: the chat the call is in, or the voice chat named after the call, where a
 * call waits before it moves to another chat (`updateCallSessionKey` then overwrites the row's own). Chat keys are
 * lower-cased in the catalogue and call ids are not, so case is ignored. Undefined when the store cannot be read, which
 * is not the same as no calls. One indexed lookup per chat.
 */
export function chatsWithCalls(sessionKeys: readonly string[]): ReadonlySet<string> | undefined {
  const s = open();
  if (!s) {
    return undefined;
  }
  try {
    const find = stmt(
      s,
      `SELECT 1 FROM calls
        WHERE session_key = ? COLLATE NOCASE OR provider_call_id = ? COLLATE NOCASE OR call_token = ? COLLATE NOCASE
        LIMIT 1`,
    );
    return new Set(
      sessionKeys.filter((key) => {
        const at = key.indexOf(VOICE_CHAT_MARKER);
        const callId = (at < 0 ? "" : key.slice(at + VOICE_CHAT_MARKER.length)) || null;
        return find.get(key, callId, callId) !== undefined;
      }),
    );
  } catch (err) {
    log.warn(`calls lookup by chat failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** Move an open call row to a new chat (when an unconfirmed holding-chat call joins main after PIN confirmation). */
export function updateCallSessionKey(providerCallId: string, sessionKey: string): boolean {
  const s = open();
  if (!s) {
    return false;
  }
  try {
    const result = stmt(s, `UPDATE calls SET session_key = ? WHERE provider_call_id = ? AND ended_at IS NULL`).run(
      sessionKey,
      providerCallId,
    );
    return Number(result.changes) > 0;
  } catch (err) {
    log.warn(`call session_key update failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Store settings (`phone_lines_settings`) and PIN attempt audit (`pin_attempts`).
// Neither ever stores a PIN value or any digit the caller spoke.

/** Read one JSON setting from `phone_lines_settings`; throws when the store cannot be read (fail-closed callers). */
export function getPhoneLinesSettingStrict(key: string): unknown {
  const s = requireStore();
  const row = stmt(s, `SELECT value_json FROM phone_lines_settings WHERE key = ?`).get(key) as
    | { value_json: string }
    | undefined;
  if (!row) {
    return undefined;
  }
  return JSON.parse(row.value_json) as unknown;
}

/** Read one JSON setting from `phone_lines_settings`; undefined when absent or store unavailable. */
export function getPhoneLinesSetting(key: string): unknown {
  const s = open();
  if (!s) {
    return undefined;
  }
  try {
    const row = stmt(s, `SELECT value_json FROM phone_lines_settings WHERE key = ?`).get(key) as
      | { value_json: string }
      | undefined;
    if (!row) {
      return undefined;
    }
    return JSON.parse(row.value_json) as unknown;
  } catch (err) {
    log.warn(`phone lines setting "${key}" read failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** Write one JSON setting in `phone_lines_settings`. Throws when the store is unavailable. */
export function setPhoneLinesSetting(key: string, value: unknown): void {
  const s = requireStore();
  stmt(
    s,
    `INSERT INTO phone_lines_settings (key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(key, JSON.stringify(value));
}

/** Remove one setting from `phone_lines_settings`. */
export function deletePhoneLinesSetting(key: string): void {
  const s = requireStore();
  stmt(s, `DELETE FROM phone_lines_settings WHERE key = ?`).run(key);
}

export type PinAttemptOutcome = "confirmed" | "wrong" | "closed" | "locked" | "unset";

export type PinAttemptRecord = {
  id: number;
  attemptedAt: number;
  lineId: string;
  callerNumber?: string;
  callId: string;
  outcome: PinAttemptOutcome;
};

type PinAttemptRow = {
  id: number;
  attempted_at: number;
  line_id: string;
  caller_number: string | null;
  call_id: string;
  outcome: string;
};

/** Record one PIN check outcome. Never holds digits. Throws when the store cannot write (fail-closed). */
export function insertPinAttempt(record: Omit<PinAttemptRecord, "id">): void {
  const s = requireStore();
  stmt(
    s,
    `INSERT INTO pin_attempts (attempted_at, line_id, caller_number, call_id, outcome)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(record.attemptedAt, record.lineId, record.callerNumber ?? null, record.callId, record.outcome);
}

/** Wrong PIN tries recorded on one call. Throws when the store cannot be read (fail-closed). */
export function countWrongPinAttemptsForCall(callId: string): number {
  const s = requireStore();
  const row = stmt(s, `SELECT COUNT(*) AS count FROM pin_attempts WHERE call_id = ? AND outcome = 'wrong'`).get(
    callId,
  ) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

/** Wrong PIN tries recorded across the whole install at or after `sinceMs`. Throws when the store cannot be read (fail-closed). */
export function countWrongPinAttemptsSince(sinceMs: number): number {
  const s = requireStore();
  const row = stmt(s, `SELECT COUNT(*) AS count FROM pin_attempts WHERE attempted_at >= ? AND outcome = 'wrong'`).get(
    sinceMs,
  ) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

/** Audit rows for one call, oldest first (never contains digits). */
export function listPinAttemptsForCall(callId: string): PinAttemptRecord[] {
  const s = open();
  if (!s) {
    return [];
  }
  try {
    const rows = stmt(
      s,
      `SELECT id, attempted_at, line_id, caller_number, call_id, outcome
       FROM pin_attempts WHERE call_id = ? ORDER BY attempted_at ASC, id ASC`,
    ).all(callId) as PinAttemptRow[];
    return rows.map((row) => ({
      id: row.id,
      attemptedAt: row.attempted_at,
      lineId: row.line_id,
      ...(row.caller_number ? { callerNumber: row.caller_number } : {}),
      callId: row.call_id,
      outcome: row.outcome as PinAttemptOutcome,
    }));
  } catch (err) {
    log.warn(`pin attempt list failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
