import type { DatabaseSync } from "node:sqlite";
import type { SessionInputOrigin } from "../agents/session-input/types.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import type { ConnectionOAuthIntent, ConnectionOAuthIntentStatus } from "./types.js";

const TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60_000;

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") {
    throw new Error("connection OAuth intent is corrupt");
  }
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("connection OAuth intent is corrupt");
  }
  return parsed as Record<string, unknown>;
}

/** The scopes asked for. Empty is a real answer: Dropbox's grant takes the app's own permissions. */
function parseStringArray(value: unknown): string[] {
  if (typeof value !== "string") {
    throw new Error("connection OAuth intent is corrupt");
  }
  const parsed = JSON.parse(value) as unknown;
  if (
    !Array.isArray(parsed) ||
    parsed.length > 128 ||
    parsed.some((entry) => typeof entry !== "string" || !entry.trim())
  ) {
    throw new Error("connection OAuth intent is corrupt");
  }
  return parsed.map((entry) => entry.trim());
}

function parseOrigin(value: unknown): SessionInputOrigin | undefined {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }
  return parseJsonObject(value) as SessionInputOrigin;
}

function rowToIntent(row: Record<string, unknown>): ConnectionOAuthIntent {
  const status = row.status as ConnectionOAuthIntentStatus;
  if (!(["pending", "processing", "complete", "failed", "expired"] as const).includes(status)) {
    throw new Error("connection OAuth intent is corrupt");
  }
  return {
    id: String(row.id),
    adapter: String(row.adapter),
    sessionKey: String(row.session_key),
    agentId: optionalText(row.agent_id),
    projectId: optionalText(row.project_id),
    origin: parseOrigin(row.origin_json),
    credentialItemId: String(row.credential_item_id),
    setupGrantId: optionalText(row.setup_grant_id),
    options: parseJsonObject(row.options_json),
    scopes: parseStringArray(row.scopes_json),
    callbackUrl: String(row.callback_url),
    status,
    expiresAt: Number(row.expires_at),
    processingUntil:
      row.processing_until === null || row.processing_until === undefined ? undefined : Number(row.processing_until),
    accountHint: optionalText(row.account_hint),
    errorCode: optionalText(row.error_code),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? undefined : Number(row.completed_at),
  };
}

export class ConnectionOAuthIntentStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync = getPlayerOneDb()) {
    this.#db = db;
  }

  create(intent: ConnectionOAuthIntent): void {
    this.#db
      .prepare(
        `INSERT INTO connection_oauth_intents
          (id, adapter, session_key, agent_id, project_id, origin_json,
           credential_item_id, setup_grant_id, options_json, scopes_json,
           callback_url, status, expires_at, processing_until, account_hint,
           error_code, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        intent.id,
        intent.adapter,
        intent.sessionKey,
        intent.agentId ?? null,
        intent.projectId ?? null,
        intent.origin ? JSON.stringify(intent.origin) : null,
        intent.credentialItemId,
        intent.setupGrantId ?? null,
        JSON.stringify(intent.options),
        JSON.stringify(intent.scopes),
        intent.callbackUrl,
        intent.status,
        intent.expiresAt,
        intent.processingUntil ?? null,
        intent.accountHint ?? null,
        intent.errorCode ?? null,
        intent.createdAt,
        intent.updatedAt,
        intent.completedAt ?? null,
      );
  }

  get(adapter: string, id: string): ConnectionOAuthIntent | undefined {
    const row = this.#db
      .prepare("SELECT * FROM connection_oauth_intents WHERE adapter = ? AND id = ?")
      .get(adapter, id) as Record<string, unknown> | undefined;
    return row ? rowToIntent(row) : undefined;
  }

  getById(id: string): ConnectionOAuthIntent | undefined {
    const row = this.#db.prepare("SELECT * FROM connection_oauth_intents WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToIntent(row) : undefined;
  }

  updateCredentialItemId(intent: ConnectionOAuthIntent, credentialItemId: string, now: number): ConnectionOAuthIntent {
    this.#db
      .prepare(
        `UPDATE connection_oauth_intents
            SET credential_item_id = ?, updated_at = ?
          WHERE adapter = ? AND id = ?`,
      )
      .run(credentialItemId, now, intent.adapter, intent.id);
    const updated = this.get(intent.adapter, intent.id);
    if (!updated) {
      throw new Error("connection OAuth intent disappeared");
    }
    return updated;
  }

  claim(adapter: string, id: string, now: number, leaseMs: number): ConnectionOAuthIntent | undefined {
    const result = this.#db
      .prepare(
        `UPDATE connection_oauth_intents
            SET status = 'processing', processing_until = ?, updated_at = ?
          WHERE adapter = ? AND id = ?
            AND (status = 'pending'
              OR (status = 'processing' AND (processing_until IS NULL OR processing_until <= ?)))`,
      )
      .run(now + leaseMs, now, adapter, id, now);
    return Number(result.changes) === 1 ? this.get(adapter, id) : undefined;
  }

  markPendingConfirm(
    intent: ConnectionOAuthIntent,
    input: {
      options: Record<string, unknown>;
      expiresAt: number;
      now: number;
    },
  ): ConnectionOAuthIntent {
    const { pkceVerifier: _dropped, ...sanitized } = input.options;
    this.#db
      .prepare(
        `UPDATE connection_oauth_intents
            SET status = 'pending', processing_until = NULL, options_json = ?,
                expires_at = ?, updated_at = ?
          WHERE adapter = ? AND id = ?`,
      )
      .run(JSON.stringify(sanitized), input.expiresAt, input.now, intent.adapter, intent.id);
    const updated = this.get(intent.adapter, intent.id);
    if (!updated) {
      throw new Error("connection OAuth intent disappeared");
    }
    return updated;
  }

  listExpiredPendingBrokered(now: number): ConnectionOAuthIntent[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM connection_oauth_intents
          WHERE status = 'pending' AND expires_at <= ?`,
      )
      .all(now) as Array<Record<string, unknown>>;
    return rows
      .map((row) => rowToIntent(row))
      .filter((intent) => intent.options.clientKind === "brokered" && intent.options.pendingConfirm === true);
  }

  finish(
    intent: ConnectionOAuthIntent,
    input: {
      status: "complete" | "failed" | "expired";
      now: number;
      accountHint?: string;
      errorCode?: string;
      options?: Record<string, unknown>;
    },
  ): ConnectionOAuthIntent {
    // Always strip the one-time PKCE verifier when an intent reaches a terminal state.
    const sourceOptions = input.options ?? intent.options;
    const { pkceVerifier: _dropped, ...sanitizedOptions } = sourceOptions;
    this.#db
      .prepare(
        `UPDATE connection_oauth_intents
            SET status = ?, processing_until = NULL, account_hint = ?, error_code = ?,
                options_json = ?, updated_at = ?, completed_at = ?
          WHERE adapter = ? AND id = ?`,
      )
      .run(
        input.status,
        input.accountHint ?? null,
        input.errorCode ?? null,
        JSON.stringify(sanitizedOptions),
        input.now,
        input.now,
        intent.adapter,
        intent.id,
      );
    const updated = this.get(intent.adapter, intent.id);
    if (!updated) {
      throw new Error("connection OAuth intent disappeared");
    }
    return updated;
  }

  prune(now: number, retentionMs = TERMINAL_RETENTION_MS): void {
    const before = now - retentionMs;
    this.#db
      .prepare(
        `DELETE FROM connection_oauth_intents
          WHERE (completed_at IS NOT NULL AND completed_at < ?)
             OR (expires_at < ? AND status IN ('pending', 'processing', 'failed', 'expired'))`,
      )
      .run(before, before);
  }
}
