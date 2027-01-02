// Unified inbound-webhook registry (Plan 04) -- runtime-owned.
//
// One row per registered inbound endpoint, with per-endpoint fire tracking, so
// /manage/webhooks can show the runtime /hooks endpoints beside the Flowdown
// ones. The rows written today are `notify` and `agent_turn` (the config
// mappings' reconcile and `webhook.create`), and those are the two kinds the
// /hooks dispatch serves (`gateway/webhook-dispatch.ts`). `flow_trigger` and
// `one_shot` are Plan 04's later phases: nothing writes them yet, and flow
// triggers, one-shot waits and in-process consumer subscriptions are still
// served from their own tables by the `/webhooks/` ingress
// (`gateway/player-one-registrations/webhooks/webhookIngress.ts`). There is no
// `consumer` kind here: a consumer is a subscription row, not a registry one.
//
// The gateway /hooks handler, the config reconcile and `webhook.list`
// (`gateway/player-one-registrations/webhooks/webhookVerbs.ts`) all call this module
// directly. The table sits in the orchestration store
// (`player-one-db/orchestration-store.ts`, the runtime's one connection to
// `<state>/jobs/orchestration.db`); its DDL is in the store's one migrator
// (`player-one-db/orchestration-schema.ts`), and this module owns the rows.
//
// Build spec: private-repo/1p/plans/scheduling-automation/sections/05-unified-webhooks.md section 11.

import { createHash, randomBytes } from "node:crypto";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { RUN_NOTICE_ENDPOINT_PREFIX } from "../run-notice/redact.js";
import { removeRunNoticeUrlFile } from "../run-notice/url-file.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WebhookEndpointKind = "flow_trigger" | "agent_turn" | "notify" | "one_shot" | "session_notice";

export type WebhookEndpointSource = "config" | "flow_build" | "runtime" | "agent" | "plugin";

export type WebhookAuthMode = "path" | "hmac" | "bearer";

export type WebhookAuth = {
  mode: WebhookAuthMode;
  signingHeader?: string;
  signingAlgorithm?: string;
  /** Env-var NAME holding the secret (never the secret itself). Fail-closed if unset. */
  secretRef?: string;
};

export const REVOKE_REASONS = ["one_shot_fired", "expired", "explicit", "run_terminated", "config_removed"] as const;
export type WebhookRevokeReason = (typeof REVOKE_REASONS)[number];

export type WebhookDisabledReason = "operator" | "hooks_disabled";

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
  disabledReason?: WebhookDisabledReason | null;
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

export function mintEndpointName(kind?: WebhookEndpointKind): string {
  const randomSlug = randomBytes(16).toString("base64url");
  return kind === "session_notice" ? `${RUN_NOTICE_ENDPOINT_PREFIX}${randomSlug}` : randomSlug;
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
  const name = input.name && input.name.trim() ? input.name.trim() : mintEndpointName(input.kind);
  const now = Date.now();
  const auth = normalizeAuth(input.auth);
  const contentTypes = Array.isArray(input.contentTypes) ? input.contentTypes : [];
  const maxBytes =
    Number.isFinite(input.maxBytes) && (input.maxBytes as number) > 0
      ? Math.floor(input.maxBytes as number)
      : DEFAULT_MAX_BYTES;
  const ipAllowlist = Array.isArray(input.ipAllowlist) && input.ipAllowlist.length > 0 ? input.ipAllowlist : null;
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
    if (isUniqueNameViolation(err)) {
      throw new WebhookEndpointNameInUseError(name);
    }
    throw err;
  }
  const row = getEndpointById(id);
  if (!row) {
    throw new Error(`webhook endpoint ${id} vanished immediately after insert`);
  }
  return row;
}

export function upsertEndpoint(input: CreateEndpointInput & { id: string }): WebhookEndpoint {
  const now = Date.now();
  const auth = normalizeAuth(input.auth);
  const name = input.name && input.name.trim() ? input.name.trim() : mintEndpointName(input.kind);
  const contentTypes = Array.isArray(input.contentTypes) ? input.contentTypes : [];
  const maxBytes =
    Number.isFinite(input.maxBytes) && (input.maxBytes as number) > 0
      ? Math.floor(input.maxBytes as number)
      : DEFAULT_MAX_BYTES;
  const ipAllowlist = Array.isArray(input.ipAllowlist) && input.ipAllowlist.length > 0 ? input.ipAllowlist : null;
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
    if (isUniqueNameViolation(err)) {
      throw new WebhookEndpointNameInUseError(name);
    }
    throw err;
  }
  const row = getEndpointById(input.id);
  if (!row) {
    throw new Error(`webhook endpoint ${input.id} vanished immediately after upsert`);
  }
  return row;
}

export function getEndpointById(id: string): WebhookEndpoint | null {
  const row = getDb().prepare(`SELECT ${COLS} FROM webhook_endpoints WHERE id = ?`).get(id) as RawRow | undefined;
  return row ? hydrate(row) : null;
}

export function getEndpointByName(name: string): WebhookEndpoint | null {
  const row = getDb().prepare(`SELECT ${COLS} FROM webhook_endpoints WHERE name = ? AND revokedAt IS NULL`).get(name) as
    | RawRow
    | undefined;
  return row ? hydrate(row) : null;
}

/**
 * Most recently revoked `session_notice` endpoint with this path name, if any.
 * Used by the HTTP ingress (`gateway/server-http.ts`) to answer 410 Gone when a
 * runner POSTs to a notice URL whose target session was halted or ended.
 */
export function getLatestRevokedSessionNoticeByName(name: string): WebhookEndpoint | null {
  const row = getDb()
    .prepare(
      `SELECT ${COLS} FROM webhook_endpoints
       WHERE name = ? AND kind = 'session_notice' AND revokedAt IS NOT NULL
       ORDER BY revokedAt DESC
       LIMIT 1`,
    )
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
    ).run(...sqlParams(nowMs, outcome.ok ? null : (outcome.error ?? "error").slice(0, 2000), id));
    if (outcome.ok) {
      db.prepare(
        `UPDATE webhook_endpoints SET revokedAt = ?, revokedReason = 'one_shot_fired'
         WHERE id = ? AND oneShot = 1 AND revokedAt IS NULL`,
      ).run(...sqlParams(nowMs, id));
      // A spent run notice's URL file goes with it (`run-notice/url-file.ts`).
      removeRunNoticeUrlFile(id);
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
    if (row) {
      recordEndpointFire(row.id, outcome, nowMs);
    }
  } catch (err) {
    console.warn(`[webhook-endpoints] recordEndpointFireByName failed for ${name}: ${(err as Error).message}`);
  }
}

/** Update `lastError` for an already-counted async fire without bumping `fireCount` or overwriting a newer fire. */
export function recordEndpointRunError(target: { id?: string; name?: string }, error: string, at?: number): void {
  try {
    const id = target.id ?? (target.name ? getEndpointByName(target.name)?.id : undefined);
    if (!id) {
      return;
    }
    const ts = typeof at === "number" && Number.isFinite(at) ? at : null;
    const sql =
      "UPDATE webhook_endpoints SET lastError = ? WHERE id = ? AND (? IS NULL OR (lastFiredAt IS NOT NULL AND lastFiredAt <= ?))";
    getDb()
      .prepare(sql)
      .run(...sqlParams((error.trim() || "error").slice(0, 2000), id, ts, ts));
  } catch (err) {
    console.warn(`[webhook-endpoints] recordEndpointRunError failed: ${(err as Error).message}`);
  }
}

export function setEndpointEnabled(id: string, enabled: boolean, opts?: { reason?: WebhookDisabledReason }): boolean {
  const disabledReason = enabled ? null : (opts?.reason ?? "operator");
  const res = getDb()
    .prepare(`UPDATE webhook_endpoints SET enabled = ?, disabledReason = ? WHERE id = ?`)
    .run(...sqlParams(enabled ? 1 : 0, disabledReason, id));
  return Number(res.changes ?? 0) > 0;
}

export function revokeEndpoint(id: string, reason: WebhookRevokeReason, nowMs: number = Date.now()): boolean {
  const res = getDb()
    .prepare(`UPDATE webhook_endpoints SET revokedAt = ?, revokedReason = ? WHERE id = ? AND revokedAt IS NULL`)
    .run(...sqlParams(nowMs, reason, id));
  // A revoked run notice's URL file goes with it; there is none for any other endpoint.
  removeRunNoticeUrlFile(id);
  return Number(res.changes ?? 0) > 0;
}

/**
 * Revoke every unrevoked `session_notice` endpoint targeting `sessionKey`.
 * Returns how many rows were revoked. Called when a session is halted, trashed,
 * deleted, or reset so outstanding notice URLs neither wake the session on a
 * live POST nor fire lapse turns later.
 */
export function revokeSessionNoticeEndpoints(
  sessionKey: string,
  reason: WebhookRevokeReason = "run_terminated",
  nowMs: number = Date.now(),
): number {
  const wanted = sessionKey.trim().toLowerCase();
  if (!wanted) {
    return 0;
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, target FROM webhook_endpoints
       WHERE kind = 'session_notice' AND revokedAt IS NULL`,
    )
    .all() as Array<{ id: string; target: string }>;
  const revokeStmt = db.prepare(
    `UPDATE webhook_endpoints SET revokedAt = ?, revokedReason = ? WHERE id = ? AND revokedAt IS NULL`,
  );
  let revoked = 0;
  for (const row of rows) {
    const parsed = safeJsonObject(row.target);
    const targetKey = typeof parsed.sessionKey === "string" ? parsed.sessionKey.trim().toLowerCase() : "";
    if (targetKey !== wanted) {
      continue;
    }
    const res = revokeStmt.run(...sqlParams(nowMs, reason, row.id));
    if (Number(res.changes ?? 0) > 0) {
      revoked += 1;
    }
    removeRunNoticeUrlFile(row.id);
  }
  return revoked;
}

/**
 * Count active (unrevoked, unfired, unexpired) `session_notice` endpoints targeting `sessionKey`.
 * Used to tell whether a session whose turn just ended is still waiting on an outstanding `run_notice`.
 */
export function countActiveSessionNoticeEndpoints(sessionKey: string, nowMs: number = Date.now()): number {
  const wanted = sessionKey.trim().toLowerCase();
  if (!wanted) {
    return 0;
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT target FROM webhook_endpoints
       WHERE kind = 'session_notice'
         AND revokedAt IS NULL
         AND fireCount = 0
         AND (expiresAt IS NULL OR expiresAt > ?)`,
    )
    .all(...sqlParams(nowMs)) as Array<{ target: string }>;
  let active = 0;
  for (const row of rows) {
    const parsed = safeJsonObject(row.target);
    const targetKey = typeof parsed.sessionKey === "string" ? parsed.sessionKey.trim().toLowerCase() : "";
    if (targetKey === wanted) {
      active += 1;
    }
  }
  return active;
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
  if (!opts.includeRevoked) {
    where.push("revokedAt IS NULL");
  }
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

/**
 * The target of every endpoint that can still start an agent turn, those switched off included. Rows made from the
 * config are left out: `hooks.mappings` says what those do. It has no limit and throws when the store can't be read,
 * for a caller that must not miss one.
 */
export function listAgentTurnEndpointTargets(nowMs: number = Date.now()): Array<Record<string, unknown>> {
  const rows = getDb()
    .prepare(
      `SELECT target FROM webhook_endpoints
       WHERE kind = 'agent_turn' AND source <> 'config' AND revokedAt IS NULL
         AND (expiresAt IS NULL OR expiresAt > ?)`,
    )
    .all(...sqlParams(nowMs)) as Array<{ target: string }>;
  return rows.map((row) => safeJsonObject(row.target));
}

/**
 * Endpoints of one kind that expired at or before `before` and were never
 * revoked, oldest expiry first. A delivered one-use post revokes its endpoint,
 * so these are the ones whose expiry nothing has acted on yet
 * (`run-notice/expiry-sweep.ts`).
 */
export function listExpiredUnrevokedEndpoints(
  kind: WebhookEndpointKind,
  before: number,
  limit: number,
): WebhookEndpoint[] {
  const rows = getDb()
    .prepare(
      `SELECT ${COLS} FROM webhook_endpoints
       WHERE kind = ? AND revokedAt IS NULL AND expiresAt IS NOT NULL AND expiresAt <= ?
       ORDER BY expiresAt ASC
       LIMIT ?`,
    )
    .all(...sqlParams(kind, before, Math.max(1, Math.min(limit, 5000)))) as RawRow[];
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
      if (!keptIds.has(row.id) && revokeEndpoint(row.id, revokeReason)) {
        revoked += 1;
      }
    }
  }
  return { upserted: keptIds.size, revoked, errors };
}

// ---------------------------------------------------------------------------

const COLS = `id, name, kind, target, source, owner, creator, auth, enabled, disabledReason, oneShot,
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
  disabledReason: string | null;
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

function normalizeDisabledReason(value: string | null): WebhookDisabledReason | null {
  return value === "operator" || value === "hooks_disabled" ? value : null;
}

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
    disabledReason: normalizeDisabledReason(row.disabledReason),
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
    if (Array.isArray(parsed)) {
      return parsed.filter((v) => typeof v === "string");
    }
  } catch {
    /* fall through */
  }
  return [];
}
