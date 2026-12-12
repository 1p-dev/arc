import type { DatabaseSync } from "node:sqlite";
import { connectionUser } from "../gateway/connection-user.js";
import { peekProcessPlayerOneAuthService } from "../gateway/player-one-auth-process.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";

/**
 * Fallback operator key used when no authenticated user is attached to a
 * connection (for example CLI/loopback callers, unit tests, or a historical
 * backfill that ran before the owner first signed in). When the instance's
 * first admin connects, any rows stored under this key are adopted once into
 * that admin's real user id so no chat is ever orphaned or split across keys.
 */
export const OWNER_FALLBACK_OPERATOR_ID = "__owner__";

/**
 * `player_one_meta` key storing the instance's primary owner user id once an
 * admin has connected. Used to route non-WS owner turns (channel DMs, voice
 * calls without a starter user id, backfill) to the same key and to ensure a
 * second admin or non-admin user never steals adopted `__owner__` rows.
 */
export const PRIMARY_OWNER_META_KEY = "session_operator_last_primary_owner_id";

function requiredText(value: string, code: string): string {
  const clean = value.trim();
  if (!clean) {
    throw new Error(code);
  }
  return clean;
}

function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" && row.value.trim() ? row.value.trim() : null;
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

/**
 * Atomically adopt any `__owner__` fallback rows into `ownerUserId`, keeping
 * the newer timestamp when `ownerUserId` already has a row for a chat.
 *
 * Only ever called for the instance's recorded primary admin user: a non-admin
 * user or a second admin on a multi-person install never runs this.
 */
function adoptFallbackOwnerRows(db: DatabaseSync, ownerUserId: string): number {
  const hasFallback = db
    .prepare("SELECT 1 FROM session_operator_last WHERE operator_id = ? LIMIT 1")
    .get(OWNER_FALLBACK_OPERATOR_ID);
  if (!hasFallback) {
    return 0;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const moved = db
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         SELECT ?, session_key, last_at, project_id, agent_id
           FROM session_operator_last
          WHERE operator_id = ?
         ON CONFLICT(operator_id, session_key) DO UPDATE SET
           last_at = CASE
             WHEN excluded.last_at > session_operator_last.last_at THEN excluded.last_at
             ELSE session_operator_last.last_at
           END,
           project_id = excluded.project_id,
           agent_id = excluded.agent_id`,
      )
      .run(ownerUserId, OWNER_FALLBACK_OPERATOR_ID);
    db.prepare("DELETE FROM session_operator_last WHERE operator_id = ?").run(OWNER_FALLBACK_OPERATOR_ID);
    db.exec("COMMIT");
    return Number(moved.changes ?? 0);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function claimOrMatchPrimaryOwner(db: DatabaseSync, adminUserId: string): boolean {
  const recorded = readMeta(db, PRIMARY_OWNER_META_KEY);
  if (!recorded) {
    writeMeta(db, PRIMARY_OWNER_META_KEY, adminUserId);
    adoptFallbackOwnerRows(db, adminUserId);
    return true;
  }
  if (recorded === adminUserId) {
    adoptFallbackOwnerRows(db, adminUserId);
    return true;
  }
  return false;
}

/**
 * Resolve the operator id for non-WS owner turns (inbound owner channel DMs,
 * fast-voice calls without a recorded starter user id, or historical backfill).
 *
 * Prefers the persisted primary owner id, then a sole admin user in the live
 * auth roster, and otherwise falls back to `OWNER_FALLBACK_OPERATOR_ID` (which
 * the primary admin adopts once on connect).
 */
export function resolvePrimaryOwnerOperatorId(db: DatabaseSync = getPlayerOneDb()): string {
  const recorded = readMeta(db, PRIMARY_OWNER_META_KEY);
  if (recorded) {
    return recorded;
  }
  const auth = peekProcessPlayerOneAuthService();
  if (auth) {
    const admins = auth.listUsers().filter((user) => user.role === "admin" && user.id.trim().length > 0);
    if (admins.length === 1) {
      const soleAdminId = admins[0].id.trim();
      claimOrMatchPrimaryOwner(db, soleAdminId);
      return soleAdminId;
    }
  }
  return OWNER_FALLBACK_OPERATOR_ID;
}

/**
 * Resolve the sidebar / write operator id for a gateway connection.
 *
 * - Authenticated human users (`connectionUser(client)` with `role !== "software"`)
 *   always get their own `user.id`.
 * - If that user is the instance's primary admin (`role === "admin"`), any
 *   `__owner__` fallback rows are adopted once into their `user.id`. A
 *   non-admin user or a second admin never adopts `__owner__` rows.
 * - Software callers (`role === "software"`) return `null`: software never
 *   writes human participation rows.
 * - Connections without an auth user (loopback CLI, shared-token test clients)
 *   resolve to `resolvePrimaryOwnerOperatorId(db)`.
 */
export function resolveOperatorIdForClient(
  client: GatewayClient | null | undefined,
  db: DatabaseSync = getPlayerOneDb(),
): string | null {
  const user = connectionUser(client);
  if (user) {
    if (user.role === "software") {
      return null;
    }
    const userId = user.id.trim();
    if (!userId) {
      return null;
    }
    if (user.role === "admin") {
      claimOrMatchPrimaryOwner(db, userId);
    }
    return userId;
  }
  return resolvePrimaryOwnerOperatorId(db);
}

/**
 * Resolve the operator id for read paths (`sidebar.chats.list`, `session_index.get`,
 * `session_index.mark_all_read`). Always returns a non-empty operator id.
 */
export function resolveSidebarOperatorId(
  client: GatewayClient | null | undefined,
  db: DatabaseSync = getPlayerOneDb(),
): string {
  return resolveOperatorIdForClient(client, db) ?? OWNER_FALLBACK_OPERATOR_ID;
}

export type RecordOperatorParticipationInput = {
  sessionKey: string;
  agentId: string;
  /** Optional gateway connection that carried the human's turn. */
  client?: GatewayClient | null;
  /** Explicit operator id when already resolved (e.g. voice call starter). */
  operatorId?: string;
  activityAtMs?: number;
  /** Emit `session_index.updated` with `operatorMessage: true` after writing (default true). */
  emitEvent?: boolean;
  db?: DatabaseSync;
};

/**
 * Record that a human operator wrote (or spoke) in `sessionKey`.
 *
 * Never moves `last_at` backwards so out-of-order writes or retries stay
 * monotonic, and mirrors `projectId` from `session_index` (defaulting to
 * `DEFAULT_PROJECT_ID`, with triggers keeping it in step on later moves).
 */
export async function recordOperatorParticipation(
  input: RecordOperatorParticipationInput,
): Promise<{ operatorId: string; lastAt: string } | null> {
  const sessionKey = requiredText(input.sessionKey, "operator_participation_session_key_required");
  const agentId = requiredText(input.agentId, "operator_participation_agent_id_required");
  const activityAtMs = input.activityAtMs ?? Date.now();
  if (!Number.isFinite(activityAtMs)) {
    throw new Error("operator_participation_time_invalid");
  }
  const lastAt = new Date(activityAtMs).toISOString();

  const write = (): { operatorId: string; lastAt: string } | null => {
    const db = input.db ?? getPlayerOneDb();
    const explicit = input.operatorId?.trim();
    const operatorId = explicit
      ? explicit
      : input.client !== undefined
        ? resolveOperatorIdForClient(input.client, db)
        : resolvePrimaryOwnerOperatorId(db);
    if (!operatorId) {
      return null;
    }
    db.prepare(
      `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
       VALUES (
         ?,
         ?,
         ?,
         COALESCE(
           (SELECT projectId FROM session_index WHERE sessionKey = ?),
           ?
         ),
         ?
       )
       ON CONFLICT(operator_id, session_key) DO UPDATE SET
         last_at = CASE
           WHEN excluded.last_at > session_operator_last.last_at THEN excluded.last_at
           ELSE session_operator_last.last_at
         END,
         project_id = COALESCE(
           (SELECT projectId FROM session_index WHERE sessionKey = excluded.session_key),
           session_operator_last.project_id
         ),
         agent_id = excluded.agent_id`,
    ).run(operatorId, sessionKey, lastAt, sessionKey, DEFAULT_PROJECT_ID, agentId);
    return { operatorId, lastAt };
  };

  const result = input.db ? write() : await runPlayerOneDbWrite(write);
  if (result && input.emitEvent !== false) {
    emitSessionIndexUpdated(sessionKey, {
      action: "operator_message",
      agentId,
      operatorMessage: true,
    });
  }
  return result;
}

/** O(1) primary-key lookup of when `operatorId` last wrote in `sessionKey`. */
export function getOperatorLastAt(
  operatorId: string,
  sessionKey: string,
  db: DatabaseSync = getPlayerOneDb(),
): string | null {
  const cleanOp = operatorId.trim();
  const cleanKey = sessionKey.trim();
  if (!cleanOp || !cleanKey) {
    return null;
  }
  const row = db
    .prepare("SELECT last_at FROM session_operator_last WHERE operator_id = ? AND session_key = ?")
    .get(cleanOp, cleanKey) as { last_at?: unknown } | undefined;
  return typeof row?.last_at === "string" && row.last_at.trim() ? row.last_at : null;
}
