// Unified inbound-webhook registry (Plan 04) -- gateway-owned.
//
// One row per inbound endpoint, whatever it dispatches to (flow_trigger /
// agent_turn / notify / one_shot / consumer). The single source of truth for
// "what endpoints exist" + per-endpoint fire tracking, so /manage/webhooks can
// show ALL of them -- including the gateway /hooks endpoints the Flowdown
// webhook surfaces never saw.
//
// This lives in easyclaw (the gateway) rather than the plugin so the gateway
// /hooks handler + config reconcile can call it DIRECTLY -- no cross-package
// bridge. The table sits in the shared orchestration DB
// (`<state>/jobs/orchestration.db`, the same file the plugin uses), opened on a
// gateway-owned connection; the gateway OWNS the schema for this one table. The
// plugin's `webhook.list` reads the same rows via the plugin-sdk re-export
// (plugin -> easyclaw, the allowed direction).
//
// Build spec: planning/scheduling-automation/04-unified-webhooks.md section 11.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { resolveStateDir } from "../config/paths.js";

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// DB access (gateway-owned connection to the shared orchestration DB)
// ---------------------------------------------------------------------------

let _db: DatabaseSync | null = null;
let _dbPathOverride: string | null = null;

function dbPath(): string {
  if (_dbPathOverride) return _dbPathOverride;
  // Same file the plugin's db.ts uses: <state>/jobs/orchestration.db. Both
  // packages resolve the canonical openclaw state dir, so this is identical.
  return join(resolveStateDir(), "jobs", "orchestration.db");
}

/** Test-only: route the registry DB (e.g. ":memory:") and drop the cached handle. */
export function setWebhookDbPathForTests(path: string | null): void {
  if (_db) {
    try {
      _db.close();
    } catch {
      /* ignore */
    }
    _db = null;
  }
  _dbPathOverride = path;
}

function getDb(): DatabaseSync {
  if (_db) return _db;
  const p = dbPath();
  if (p !== ":memory:") {
    const dir = dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  _db = new DatabaseSync(p);
  // Cooperate with the plugin's connection to the same file: WAL + a busy
  // timeout so overlapping writers wait instead of failing SQLITE_BUSY.
  try {
    _db.exec("PRAGMA journal_mode = WAL");
    _db.exec("PRAGMA busy_timeout = 5000");
    _db.exec("PRAGMA synchronous = NORMAL");
  } catch {
    /* pragmas are advisory */
  }
  ensureSchema(_db);
  return _db;
}

function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      kind          TEXT NOT NULL,
      target        TEXT NOT NULL DEFAULT '{}',
      source        TEXT NOT NULL,
      owner         TEXT,
      creator       TEXT,
      auth          TEXT NOT NULL DEFAULT '{"mode":"path"}',
      enabled       INTEGER NOT NULL DEFAULT 1,
      oneShot       INTEGER NOT NULL DEFAULT 0,
      contentTypes  TEXT NOT NULL DEFAULT '[]',
      maxBytes      INTEGER NOT NULL DEFAULT 1048576,
      ipAllowlist   TEXT,
      createdAt     INTEGER NOT NULL,
      expiresAt     INTEGER,
      revokedAt     INTEGER,
      revokedReason TEXT,
      lastFiredAt   INTEGER,
      fireCount     INTEGER NOT NULL DEFAULT 0,
      lastError     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_whk_kind    ON webhook_endpoints(kind);
    CREATE INDEX IF NOT EXISTS idx_whk_source  ON webhook_endpoints(source);
    CREATE INDEX IF NOT EXISTS idx_whk_expires ON webhook_endpoints(expiresAt);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_whk_name_active
      ON webhook_endpoints(name) WHERE revokedAt IS NULL;
  `);
}

function sqlParams(...values: unknown[]): SQLInputValue[] {
  return values.map((v) => (v === undefined ? null : v)) as SQLInputValue[];
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WebhookEndpointKind =
  | "flow_trigger"
  | "agent_turn"
  | "notify"
  | "one_shot"
  | "consumer";

export type WebhookEndpointSource = "config" | "flow_build" | "runtime" | "agent" | "plugin";

export type WebhookAuthMode = "path" | "hmac" | "bearer";

export type WebhookAuth = {
  mode: WebhookAuthMode;
  signingHeader?: string;
  signingAlgorithm?: string;
  /** Env-var NAME holding the secret (never the secret itself). Fail-closed if unset. */
  secretRef?: string;
};

export const REVOKE_REASONS = [
  "one_shot_fired",
  "expired",
  "explicit",
  "run_terminated",
  "config_removed",
] as const;
export type WebhookRevokeReason = (typeof REVOKE_REASONS)[number];

export type WebhookEndpoint = {
  id: string;
  name: string;
  kind: WebhookEndpointKind;
  target: Record<string, unknown>;
  source: WebhookEndpointSource;
  owner: string | null;
  creator: string | null;
  auth: WebhookAuth;
  enabled: boolean;
  oneShot: boolean;
  contentTypes: string[];
  maxBytes: number;
  ipAllowlist: string[] | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  revokedReason: string | null;
  lastFiredAt: number | null;
  fireCount: number;
  lastError: string | null;
};

export type CreateEndpointInput = {
  name?: string;
  kind: WebhookEndpointKind;
  target: Record<string, unknown>;
  source: WebhookEndpointSource;
  owner?: string | null;
  creator?: string | null;
  auth?: WebhookAuth;
  oneShot?: boolean;
  contentTypes?: string[];
  maxBytes?: number;
  ipAllowlist?: string[] | null;
  expiresAt?: number | null;
  id?: string;
};

export class WebhookEndpointNameInUseError extends Error {
  constructor(public readonly endpointName: string) {
    super(`webhook endpoint name in use: ${endpointName}`);
    this.name = "WebhookEndpointNameInUseError";
  }
}

const DEFAULT_MAX_BYTES = 1_048_576;

export function mintEndpointId(): string {
  return `whk_${randomBytes(12).toString("hex")}`;
}

/** Stable id for backfilled / config-reconciled rows (idempotent re-runs). */
export function deriveEndpointId(source: WebhookEndpointSource, key: string): string {
  return `whk_${createHash("sha256").update(`${source}:${key}`, "utf-8").digest("hex").slice(0, 24)}`;
}

export function mintEndpointName(): string {
  return randomBytes(16).toString("base64url");
}

function normalizeAuth(auth: WebhookAuth | undefined): WebhookAuth {
  if (!auth || typeof auth !== "object" || !auth.mode) {
    return { mode: "path" };
  }
  return auth;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export function createEndpoint(input: CreateEndpointInput): WebhookEndpoint {
  const id = input.id ?? mintEndpointId();
  const name = input.name && input.name.trim() ? input.name.trim() : mintEndpointName();
  const now = Date.now();
  const auth = normalizeAuth(input.auth);
  const contentTypes = Array.isArray(input.contentTypes) ? input.contentTypes : [];
  const maxBytes =
    Number.isFinite(input.maxBytes) && (input.maxBytes as number) > 0
      ? Math.floor(input.maxBytes as number)
      : DEFAULT_MAX_BYTES;
  const ipAllowlist =
    Array.isArray(input.ipAllowlist) && input.ipAllowlist.length > 0 ? input.ipAllowlist : null;
  try {
    getDb()
      .prepare(
        `INSERT INTO webhook_endpoints
           (id, name, kind, target, source, owner, creator, auth, enabled, oneShot,
            contentTypes, maxBytes, ipAllowlist, createdAt, expiresAt, fireCount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        ...sqlParams(
          id,
          name,
          input.kind,
          JSON.stringify(input.target ?? {}),
          input.source,
          input.owner ?? null,
          input.creator ?? null,
          JSON.stringify(auth),
          input.oneShot ? 1 : 0,
          JSON.stringify(contentTypes),
          maxBytes,
          ipAllowlist ? JSON.stringify(ipAllowlist) : null,
          now,
          input.expiresAt ?? null,
        ),
      );
  } catch (err) {
    if (isUniqueNameViolation(err)) throw new WebhookEndpointNameInUseError(name);
    throw err;
  }
  const row = getEndpointById(id);
  if (!row) throw new Error(`webhook endpoint ${id} vanished immediately after insert`);
  return row;
}

export function upsertEndpoint(input: CreateEndpointInput & { id: string }): WebhookEndpoint {
  const now = Date.now();
  const auth = normalizeAuth(input.auth);
  const name = input.name && input.name.trim() ? input.name.trim() : mintEndpointName();
  const contentTypes = Array.isArray(input.contentTypes) ? input.contentTypes : [];
  const maxBytes =
    Number.isFinite(input.maxBytes) && (input.maxBytes as number) > 0
      ? Math.floor(input.maxBytes as number)
      : DEFAULT_MAX_BYTES;
  const ipAllowlist =
    Array.isArray(input.ipAllowlist) && input.ipAllowlist.length > 0 ? input.ipAllowlist : null;
  try {
    getDb()
      .prepare(
        `INSERT INTO webhook_endpoints
           (id, name, kind, target, source, owner, creator, auth, enabled, oneShot,
            contentTypes, maxBytes, ipAllowlist, createdAt, expiresAt, fireCount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           name          = excluded.name,
           kind          = excluded.kind,
           target        = excluded.target,
           source        = excluded.source,
           owner         = excluded.owner,
           creator       = excluded.creator,
           auth          = excluded.auth,
           oneShot       = excluded.oneShot,
           contentTypes  = excluded.contentTypes,
           maxBytes      = excluded.maxBytes,
           ipAllowlist   = excluded.ipAllowlist,
           expiresAt     = excluded.expiresAt,
           revokedAt     = NULL,
           revokedReason = NULL`,
      )
      .run(
        ...sqlParams(
          input.id,
          name,
          input.kind,
          JSON.stringify(input.target ?? {}),
          input.source,
          input.owner ?? null,
          input.creator ?? null,
          JSON.stringify(auth),
          input.oneShot ? 1 : 0,
          JSON.stringify(contentTypes),
          maxBytes,
          ipAllowlist ? JSON.stringify(ipAllowlist) : null,
          now,
          input.expiresAt ?? null,
        ),
      );
  } catch (err) {
    if (isUniqueNameViolation(err)) throw new WebhookEndpointNameInUseError(name);
    throw err;
  }
  const row = getEndpointById(input.id);
  if (!row) throw new Error(`webhook endpoint ${input.id} vanished immediately after upsert`);
  return row;
}

export function getEndpointById(id: string): WebhookEndpoint | null {
  const row = getDb()
    .prepare(`SELECT ${COLS} FROM webhook_endpoints WHERE id = ?`)
    .get(id) as RawRow | undefined;
  return row ? hydrate(row) : null;
}

export function getEndpointByName(name: string): WebhookEndpoint | null {
  const row = getDb()
    .prepare(`SELECT ${COLS} FROM webhook_endpoints WHERE name = ? AND revokedAt IS NULL`)
    .get(name) as RawRow | undefined;
  return row ? hydrate(row) : null;
}

export function resolveEndpoint(name: string, nowMs: number = Date.now()): WebhookEndpoint | null {
  const row = getDb()
    .prepare(
      `SELECT ${COLS} FROM webhook_endpoints
       WHERE name = ? AND revokedAt IS NULL AND enabled = 1
         AND (expiresAt IS NULL OR expiresAt > ?)`,
    )
    .get(...sqlParams(name, nowMs)) as RawRow | undefined;
  return row ? hydrate(row) : null;
}

export function recordEndpointFire(
  id: string,
  outcome: { ok: boolean; error?: string | null },
  nowMs: number = Date.now(),
): void {
  try {
    const db = getDb();
    db.prepare(
      `UPDATE webhook_endpoints SET fireCount = fireCount + 1, lastFiredAt = ?, lastError = ? WHERE id = ?`,
    ).run(...sqlParams(nowMs, outcome.ok ? null : String(outcome.error ?? "error").slice(0, 2000), id));
    if (outcome.ok) {
      db.prepare(
        `UPDATE webhook_endpoints SET revokedAt = ?, revokedReason = 'one_shot_fired'
         WHERE id = ? AND oneShot = 1 AND revokedAt IS NULL`,
      ).run(...sqlParams(nowMs, id));
    }
  } catch (err) {
    console.warn(`[webhook-endpoints] recordEndpointFire failed for ${id}: ${(err as Error).message}`);
  }
}

export function recordEndpointFireByName(
  name: string,
  outcome: { ok: boolean; error?: string | null },
  nowMs: number = Date.now(),
): void {
  try {
    const row = getEndpointByName(name);
    if (row) recordEndpointFire(row.id, outcome, nowMs);
  } catch (err) {
    console.warn(
      `[webhook-endpoints] recordEndpointFireByName failed for ${name}: ${(err as Error).message}`,
    );
  }
}

export function setEndpointEnabled(id: string, enabled: boolean): boolean {
  const res = getDb()
    .prepare(`UPDATE webhook_endpoints SET enabled = ? WHERE id = ?`)
    .run(...sqlParams(enabled ? 1 : 0, id));
  return Number(res.changes ?? 0) > 0;
}

export function revokeEndpoint(
  id: string,
  reason: WebhookRevokeReason,
  nowMs: number = Date.now(),
): boolean {
  const res = getDb()
    .prepare(
      `UPDATE webhook_endpoints SET revokedAt = ?, revokedReason = ? WHERE id = ? AND revokedAt IS NULL`,
    )
    .run(...sqlParams(nowMs, reason, id));
  return Number(res.changes ?? 0) > 0;
}

export type ListEndpointsOptions = {
  includeRevoked?: boolean;
  kinds?: WebhookEndpointKind[];
  source?: WebhookEndpointSource;
  limit?: number;
};

export function listEndpoints(opts: ListEndpointsOptions = {}): WebhookEndpoint[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!opts.includeRevoked) where.push("revokedAt IS NULL");
  if (opts.kinds && opts.kinds.length > 0) {
    where.push(`kind IN (${opts.kinds.map(() => "?").join(", ")})`);
    params.push(...opts.kinds);
  }
  if (opts.source) {
    where.push("source = ?");
    params.push(opts.source);
  }
  const limit = Math.max(1, Math.min(opts.limit ?? 1000, 5000));
  const rows = getDb()
    .prepare(
      `SELECT ${COLS} FROM webhook_endpoints
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY createdAt DESC
       LIMIT ?`,
    )
    .all(...sqlParams(...params, limit)) as RawRow[];
  return rows.map(hydrate);
}

export function listActiveEndpointsBySource(source: WebhookEndpointSource): WebhookEndpoint[] {
  return listEndpoints({ source, includeRevoked: false });
}

// ---------------------------------------------------------------------------
// Reconcile a whole source's set (config hooks) -- upsert present, revoke gone.
// ---------------------------------------------------------------------------

export type EndpointSpec = {
  key: string;
  name: string;
  kind: WebhookEndpointKind;
  target: Record<string, unknown>;
  auth?: WebhookAuth;
  owner?: string | null;
  creator?: string | null;
  oneShot?: boolean;
  contentTypes?: string[];
  maxBytes?: number;
  ipAllowlist?: string[] | null;
  expiresAt?: number | null;
};

export type ReconcileResult = { upserted: number; revoked: number; errors: string[] };

export function reconcileEndpoints(
  source: WebhookEndpointSource,
  specs: EndpointSpec[],
  opts: { revokeReason?: WebhookRevokeReason; revokeMissing?: boolean } = {},
): ReconcileResult {
  const revokeMissing = opts.revokeMissing !== false;
  const revokeReason = opts.revokeReason ?? "config_removed";
  const errors: string[] = [];
  const keptIds = new Set<string>();
  for (const spec of specs) {
    const id = deriveEndpointId(source, spec.key);
    try {
      upsertEndpoint({
        id,
        name: spec.name,
        kind: spec.kind,
        target: spec.target,
        source,
        owner: spec.owner ?? null,
        creator: spec.creator ?? null,
        auth: spec.auth,
        oneShot: spec.oneShot,
        contentTypes: spec.contentTypes,
        maxBytes: spec.maxBytes,
        ipAllowlist: spec.ipAllowlist,
        expiresAt: spec.expiresAt,
      });
      keptIds.add(id);
    } catch (err) {
      errors.push(`${spec.name}: ${(err as Error).message}`);
    }
  }
  let revoked = 0;
  if (revokeMissing) {
    for (const row of listActiveEndpointsBySource(source)) {
      if (!keptIds.has(row.id) && revokeEndpoint(row.id, revokeReason)) revoked += 1;
    }
  }
  return { upserted: keptIds.size, revoked, errors };
}

// ---------------------------------------------------------------------------

const COLS = `id, name, kind, target, source, owner, creator, auth, enabled, oneShot,
              contentTypes, maxBytes, ipAllowlist, createdAt, expiresAt, revokedAt,
              revokedReason, lastFiredAt, fireCount, lastError`;

type RawRow = {
  id: string;
  name: string;
  kind: string;
  target: string;
  source: string;
  owner: string | null;
  creator: string | null;
  auth: string;
  enabled: number;
  oneShot: number;
  contentTypes: string;
  maxBytes: number;
  ipAllowlist: string | null;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  revokedReason: string | null;
  lastFiredAt: number | null;
  fireCount: number;
  lastError: string | null;
};

function hydrate(row: RawRow): WebhookEndpoint {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as WebhookEndpointKind,
    target: safeJsonObject(row.target),
    source: row.source as WebhookEndpointSource,
    owner: row.owner,
    creator: row.creator,
    auth: normalizeAuth(safeJsonObject(row.auth) as WebhookAuth),
    enabled: row.enabled === 1,
    oneShot: row.oneShot === 1,
    contentTypes: safeJsonArray(row.contentTypes),
    maxBytes: row.maxBytes,
    ipAllowlist: row.ipAllowlist ? safeJsonArray(row.ipAllowlist) : null,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    revokedReason: row.revokedReason,
    lastFiredAt: row.lastFiredAt,
    fireCount: row.fireCount,
    lastError: row.lastError,
  };
}

function isUniqueNameViolation(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  const msg = (err as { message?: string }).message ?? "";
  return code === "SQLITE_CONSTRAINT_UNIQUE" || /idx_whk_name_active|UNIQUE constraint/i.test(msg);
}

function safeJsonObject(s: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  return {};
}

function safeJsonArray(s: string): string[] {
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.filter((v) => typeof v === "string");
  } catch {
    /* fall through */
  }
  return [];
}
