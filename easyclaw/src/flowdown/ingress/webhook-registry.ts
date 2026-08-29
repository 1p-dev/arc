// Webhook registration domain.
//
// One row per active webhook in the orchestration DB. The HTTP ingress
// handler (webhookIngress.ts) reads this table on every inbound request
// to look up the correlationId, then publishes a `webhook.fired` event
// onto the bus so the matching flow run resumes.
//
// Scope today: ONE-SHOT per-run webhooks only. Each registration:
//   - Mints a 22-char URL-safe random `name` (the path segment)
//   - Carries an expiry (artifact-supplied, capped at 24h)
//   - Is revoked after the first successful delivery
//   - Is also revoked by the dispatcher sweep when expiresAt passes
//
// Operator-named persistent webhooks (HMAC-signed, UI-managed) reuse the
// same table — `oneShot: 0`, `signingSecret` populated, name supplied by
// the operator — but the verb to register them lives in a follow-up
// change. Today's surface is the bare minimum to unblock the
// `webhook-then-approve` template.

import { randomBytes } from "node:crypto";
import { getOrchestrationDb as getDb, sqlParams } from "../../easy-db/orchestration-store.js";
import { getPublicBaseUrl } from "../runtime/capabilities.js";

const WEBHOOK_PATH_PREFIX = "/webhooks/";
const NAME_BYTES = 16; // → 22 chars base64url (no padding)
const HARD_MAX_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
const MIN_EXPIRY_MS = 1_000;

export type RegisterWebhookInput = {
  runId: string;
  correlationId: string;
  expiryMs: number;
  /** Reserved for operator-named persistent hooks. Today: must be omitted. */
  name?: string;
  /** Reserved for operator-named persistent hooks. Today: NULL = path-is-secret. */
  signingSecret?: string;
  /** Whitelist of acceptable Content-Type values. Empty/omitted = accept any. */
  contentTypes?: string[];
  /** Body size cap in bytes. Defaults to 1MB. */
  maxBytes?: number;
  /** Optional CIDR allowlist for source IP. Empty/omitted = any. */
  ipAllowlist?: string[];
};

export type RegisterWebhookSuccess = {
  ok: true;
  name: string;
  url: string;
  correlationId: string;
  expiresAt: number;
};

export type RegisterWebhookFailure = {
  ok: false;
  error: "feature_unavailable" | "invalid_input" | "name_in_use";
  reason: string;
  feature?: string;
};

export type WebhookRow = {
  name: string;
  runId: string;
  correlationId: string;
  oneShot: 0 | 1;
  signingSecret: string | null;
  contentTypes: string[];
  maxBytes: number;
  ipAllowlist: string[] | null;
  expiresAt: number;
  createdAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
  lastFiredAt: number | null;
  fireCount: number;
};

export type RevokeReason = "one_shot_fired" | "expired" | "explicit" | "run_terminated";

/**
 * Register a new webhook. Returns a structured success or failure result —
 * never throws on user-recoverable errors (missing public URL, bad input).
 * Throws only on programmer errors / unrecoverable DB failures.
 */
export function registerWebhook(
  input: RegisterWebhookInput,
): RegisterWebhookSuccess | RegisterWebhookFailure {
  const baseUrl = getPublicBaseUrl();
  if (!baseUrl) {
    return {
      ok: false,
      error: "feature_unavailable",
      feature: "webhooks",
      reason:
        "OPENCLAW_PUBLIC_URL is not configured on this gateway. " +
        "Set it to the gateway's externally-reachable base URL " +
        "to enable webhook registration. See dev-skills/operations/SKILL.md.",
    };
  }

  if (!input.runId || typeof input.runId !== "string") {
    return { ok: false, error: "invalid_input", reason: "runId is required" };
  }
  if (!input.correlationId || typeof input.correlationId !== "string") {
    return { ok: false, error: "invalid_input", reason: "correlationId is required" };
  }
  const expiryMs = Math.floor(input.expiryMs);
  if (!Number.isFinite(expiryMs) || expiryMs < MIN_EXPIRY_MS) {
    return {
      ok: false,
      error: "invalid_input",
      reason: `expiryMs must be a number >= ${MIN_EXPIRY_MS}`,
    };
  }
  const cappedExpiryMs = Math.min(expiryMs, HARD_MAX_EXPIRY_MS);

  if (input.name !== undefined) {
    return {
      ok: false,
      error: "invalid_input",
      reason:
        "operator-named persistent webhooks are not yet implemented; omit `name` for one-shot registration",
    };
  }

  const name = mintName();
  const now = Date.now();
  const expiresAt = now + cappedExpiryMs;
  const contentTypes = Array.isArray(input.contentTypes) ? input.contentTypes : [];
  const maxBytes =
    Number.isFinite(input.maxBytes) && input.maxBytes! > 0
      ? Math.floor(input.maxBytes!)
      : 1_000_000;
  const ipAllowlist =
    Array.isArray(input.ipAllowlist) && input.ipAllowlist.length > 0 ? input.ipAllowlist : null;

  try {
    getDb()
      .prepare(
        `INSERT INTO webhook_registrations
         (name, runId, correlationId, oneShot, signingSecret, contentTypes, maxBytes, ipAllowlist, expiresAt, createdAt, fireCount)
         VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        name,
        input.runId,
        input.correlationId,
        JSON.stringify(contentTypes),
        maxBytes,
        ipAllowlist ? JSON.stringify(ipAllowlist) : null,
        expiresAt,
        now,
      );
  } catch (err) {
    // Vanishingly unlikely (22 bytes of entropy), but if the random name
    // somehow collides with an existing row, surface it as a structured
    // error so the artifact can retry rather than crashing.
    if ((err as { code?: string }).code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
      return { ok: false, error: "name_in_use", reason: "name collision; retry the call" };
    }
    throw err;
  }

  return {
    ok: true,
    name,
    url: `${baseUrl}${WEBHOOK_PATH_PREFIX}${name}`,
    correlationId: input.correlationId,
    expiresAt,
  };
}

/** Look up a registration by name. Returns null if not found, expired, or revoked. */
export function lookupActiveWebhook(name: string, nowMs: number = Date.now()): WebhookRow | null {
  const row = getDb()
    .prepare(
      `SELECT name, runId, correlationId, oneShot, signingSecret, contentTypes,
              maxBytes, ipAllowlist, expiresAt, createdAt, revokedAt, revokedReason,
              lastFiredAt, fireCount
       FROM webhook_registrations
       WHERE name = ?`,
    )
    .get(name) as RawWebhookRow | undefined;
  if (!row) return null;
  if (row.revokedAt != null) return null;
  if (row.expiresAt <= nowMs) return null;
  return hydrate(row);
}

/** Mark a registration as revoked. Idempotent. */
export function revokeWebhook(
  name: string,
  reason: RevokeReason,
  nowMs: number = Date.now(),
): boolean {
  const result = getDb()
    .prepare(
      `UPDATE webhook_registrations
       SET revokedAt = ?, revokedReason = ?
       WHERE name = ? AND revokedAt IS NULL`,
    )
    .run(nowMs, reason, name);
  return result.changes > 0;
}

/** Bump fire counters after a successful delivery. */
export function recordWebhookDelivery(name: string, nowMs: number = Date.now()): void {
  getDb()
    .prepare(
      `UPDATE webhook_registrations
       SET fireCount = fireCount + 1, lastFiredAt = ?
       WHERE name = ?`,
    )
    .run(nowMs, name);
}

/** List active one-shot registrations for UI / diagnostics. */
export function listActiveWebhooks(
  opts: { includeExpired?: boolean; limit?: number } = {},
): WebhookRow[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 1000));
  const where = opts.includeExpired
    ? "WHERE revokedAt IS NULL"
    : "WHERE revokedAt IS NULL AND expiresAt > ?";
  const params: unknown[] = opts.includeExpired ? [] : [Date.now()];
  const rows = getDb()
    .prepare(
      `SELECT name, runId, correlationId, oneShot, signingSecret, contentTypes,
              maxBytes, ipAllowlist, expiresAt, createdAt, revokedAt, revokedReason,
              lastFiredAt, fireCount
       FROM webhook_registrations
       ${where}
       ORDER BY createdAt DESC
       LIMIT ?`,
    )
    .all(...sqlParams(...params, limit)) as RawWebhookRow[];
  return rows.map(hydrate);
}

/** Find expired-but-not-yet-revoked rows so the dispatcher sweep can revoke them. */
export function findExpiredWebhooks(nowMs: number = Date.now(), limit: number = 100): WebhookRow[] {
  const rows = getDb()
    .prepare(
      `SELECT name, runId, correlationId, oneShot, signingSecret, contentTypes,
              maxBytes, ipAllowlist, expiresAt, createdAt, revokedAt, revokedReason,
              lastFiredAt, fireCount
       FROM webhook_registrations
       WHERE revokedAt IS NULL AND expiresAt <= ?
       ORDER BY expiresAt
       LIMIT ?`,
    )
    .all(nowMs, limit) as RawWebhookRow[];
  return rows.map(hydrate);
}

/** Revoke every active registration for a run. Called when a run terminates. */
export function revokeWebhooksForRun(runId: string, nowMs: number = Date.now()): number {
  const result = getDb()
    .prepare(
      `UPDATE webhook_registrations
       SET revokedAt = ?, revokedReason = 'run_terminated'
       WHERE runId = ? AND revokedAt IS NULL`,
    )
    .run(nowMs, runId);
  return Number(result.changes ?? 0);
}

// ---------------------------------------------------------------------------

type RawWebhookRow = {
  name: string;
  runId: string;
  correlationId: string;
  oneShot: number;
  signingSecret: string | null;
  contentTypes: string;
  maxBytes: number;
  ipAllowlist: string | null;
  expiresAt: number;
  createdAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
  lastFiredAt: number | null;
  fireCount: number;
};

function hydrate(row: RawWebhookRow): WebhookRow {
  return {
    name: row.name,
    runId: row.runId,
    correlationId: row.correlationId,
    oneShot: (row.oneShot === 1 ? 1 : 0) as 0 | 1,
    signingSecret: row.signingSecret,
    contentTypes: safeJsonArray(row.contentTypes),
    maxBytes: row.maxBytes,
    ipAllowlist: row.ipAllowlist ? safeJsonArray(row.ipAllowlist) : null,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    revokedReason: row.revokedReason,
    lastFiredAt: row.lastFiredAt,
    fireCount: row.fireCount,
  };
}

function safeJsonArray(s: string): string[] {
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.filter((v) => typeof v === "string");
  } catch {
    // fall through
  }
  return [];
}

function mintName(): string {
  return randomBytes(NAME_BYTES).toString("base64url");
}

export const __testing = { WEBHOOK_PATH_PREFIX, mintName };
