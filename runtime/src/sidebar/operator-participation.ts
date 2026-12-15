import type { DatabaseSync } from "node:sqlite";
import { extendHeldOperatorRequestsForSession } from "../channels/operator/registry.js";
import { connectionUser } from "../gateway/connection-user.js";
import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { peekProcessPlayerOneAuthService } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { peekOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { isInternalMessageChannel } from "../utils/message-channel.js";

const log = createSubsystemLogger("sidebar/operator-participation");

/**
 * Fallback operator key used when no authenticated user is attached to a
 * connection (for example CLI/loopback callers, unit tests, or a historical
 * backfill that ran before the primary owner first signed in). When the
 * instance's seed user (or sole admin) connects, any rows stored under this
 * key are adopted once into that user's real id so no chat is orphaned or
 * split across keys.
 */
export const OWNER_FALLBACK_OPERATOR_ID = "__owner__";

/**
 * `player_one_meta` key storing the instance's primary owner user id once the
 * seed user or sole admin has claimed it. Used to route non-WS owner turns
 * (inbound owner channel DMs, fast-voice calls without a starter user id,
 * backfill) to the same key and to ensure a co-admin or non-admin user never
 * steals adopted `__owner__` rows.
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

function hasFallbackOwnerRows(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM session_operator_last WHERE operator_id = ? LIMIT 1").get(OWNER_FALLBACK_OPERATOR_ID),
  );
}

/**
 * Resolve the unique user allowed to auto-claim `PRIMARY_OWNER_META_KEY` and
 * adopt `__owner__` fallback rows from the live auth roster, or `null` when
 * ambiguous (for example a multi-admin install without a seed user).
 *
 * Rules:
 * - A user marked `isSeedUser === true` is always the primary owner.
 * - Otherwise, if there is exactly one `role === "admin"` user in the roster,
 *   that sole admin is the primary owner.
 * - On a multi-admin install with no seed user, neither admin auto-claims
 *   `__owner__`: rows stay under `__owner__` until explicitly assigned so a
 *   co-admin loading the sidebar first can never steal the owner's history.
 */
function findUniquePrimaryOwnerInRoster(users: readonly PlayerOneAuthUser[]): string | null {
  const seedUsers = users.filter((user) => user.isSeedUser === true && user.id.trim().length > 0);
  if (seedUsers.length === 1) {
    return seedUsers[0].id.trim();
  }
  if (seedUsers.length > 1) {
    return null;
  }
  const admins = users.filter((user) => user.role === "admin" && user.id.trim().length > 0);
  if (admins.length === 1) {
    return admins[0].id.trim();
  }
  return null;
}

function isEligibleToClaimPrimaryOwner(user: PlayerOneAuthUser): boolean {
  const userId = user.id.trim();
  if (!userId || user.role === "software") {
    return false;
  }
  if (user.isSeedUser === true) {
    return true;
  }
  if (user.role !== "admin") {
    return false;
  }
  const auth = peekProcessPlayerOneAuthService();
  if (!auth) {
    return false;
  }
  return findUniquePrimaryOwnerInRoster(auth.listUsers()) === userId;
}

/**
 * Atomically adopt any `__owner__` fallback rows into `ownerUserId`, keeping
 * the newer timestamp when `ownerUserId` already has a row for a chat.
 *
 * Must only run inside a write-lane transaction (`runPlayerOneDbWrite` or an
 * explicit test DB).
 */
function adoptFallbackOwnerRowsInTransaction(db: DatabaseSync, ownerUserId: string): number {
  if (!hasFallbackOwnerRows(db)) {
    return 0;
  }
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
  return Number(moved.changes ?? 0);
}

function claimAndAdoptPrimaryOwnerSync(db: DatabaseSync, user: PlayerOneAuthUser): boolean {
  const userId = user.id.trim();
  if (!userId || user.role === "software") {
    return false;
  }
  const recorded = readMeta(db, PRIMARY_OWNER_META_KEY);
  const eligible = recorded ? recorded === userId : isEligibleToClaimPrimaryOwner(user);
  if (!eligible) {
    return false;
  }
  const needsMeta = !recorded;
  const needsAdopt = hasFallbackOwnerRows(db);
  if (!needsMeta && !needsAdopt) {
    return true;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const freshRecorded = readMeta(db, PRIMARY_OWNER_META_KEY);
    if (freshRecorded && freshRecorded !== userId) {
      db.exec("ROLLBACK");
      return false;
    }
    if (!freshRecorded) {
      if (!isEligibleToClaimPrimaryOwner(user)) {
        db.exec("ROLLBACK");
        return false;
      }
      writeMeta(db, PRIMARY_OWNER_META_KEY, userId);
    }
    adoptFallbackOwnerRowsInTransaction(db, userId);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Ensure `__owner__` fallback rows are adopted once for the eligible primary
 * owner (`isSeedUser` or sole admin), executing any DB write through
 * `runPlayerOneDbWrite`.
 *
 * Fast-path read check first: once recorded and no `__owner__` rows remain,
 * this performs zero writes and never enters the write lane.
 */
export async function ensurePrimaryOwnerAdoptedForClient(
  client: GatewayClient | null | undefined,
  db?: DatabaseSync,
): Promise<boolean> {
  const user = connectionUser(client);
  if (!user || user.role === "software" || !user.id.trim()) {
    return false;
  }
  const targetDb = db ?? getPlayerOneDb();
  const userId = user.id.trim();
  const recorded = readMeta(targetDb, PRIMARY_OWNER_META_KEY);
  const eligible = recorded ? recorded === userId : isEligibleToClaimPrimaryOwner(user);
  if (!eligible) {
    return false;
  }
  if (recorded === userId && !hasFallbackOwnerRows(targetDb)) {
    return true;
  }
  if (db) {
    return claimAndAdoptPrimaryOwnerSync(db, user);
  }
  return await runPlayerOneDbWrite(() => claimAndAdoptPrimaryOwnerSync(getPlayerOneDb(), user));
}

/**
 * Pure read-only resolution of the operator id for non-WS owner turns (inbound
 * owner channel DMs, fast-voice calls without a recorded starter user id, or
 * historical backfill). Never mutates SQLite.
 *
 * Prefers the persisted primary owner id, then the unique primary owner from
 * the live auth roster (`isSeedUser`, or sole admin), and otherwise returns
 * `OWNER_FALLBACK_OPERATOR_ID`.
 */
export function resolvePrimaryOwnerOperatorId(db: DatabaseSync = getPlayerOneDb()): string {
  const recorded = readMeta(db, PRIMARY_OWNER_META_KEY);
  if (recorded) {
    return recorded;
  }
  const auth = peekProcessPlayerOneAuthService();
  if (auth) {
    const uniqueOwnerId = findUniquePrimaryOwnerInRoster(auth.listUsers());
    if (uniqueOwnerId) {
      return uniqueOwnerId;
    }
  }
  return OWNER_FALLBACK_OPERATOR_ID;
}

/**
 * Pure read-only resolution of the operator id for a gateway connection.
 * Never mutates SQLite.
 *
 * - Authenticated human users (`connectionUser(client)` with `role !== "software"`)
 *   always get their own `user.id`.
 * - Software callers (`role === "software"`) return `null`.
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
    return userId || null;
  }
  return resolvePrimaryOwnerOperatorId(db);
}

/**
 * Pure read-only resolution of the operator id for read paths
 * (`sidebar.chats.list`, `session_index.get`, `session_index.mark_all_read`).
 *
 * Returns `null` for software callers so software connections never read
 * `__owner__` rows or another person's My chats view.
 */
export function resolveSidebarOperatorId(
  client: GatewayClient | null | undefined,
  db: DatabaseSync = getPlayerOneDb(),
): string | null {
  return resolveOperatorIdForClient(client, db);
}

/**
 * True when `client` resolves to the instance's primary operator (not a
 * co-admin, non-admin, software caller, or missing client). Used to bind
 * live-question settlement strictly to the primary operator's own turn.
 */
export function isPrimaryOwnerClient(
  client: GatewayClient | null | undefined,
  db: DatabaseSync = getPlayerOneDb(),
): boolean {
  if (!client || client.internal?.platformCaller) {
    return false;
  }
  const user = connectionUser(client);
  if (user) {
    if (user.role === "software") {
      return false;
    }
    const userId = user.id.trim();
    return Boolean(userId) && userId === resolvePrimaryOwnerOperatorId(db);
  }
  const connect = client.connect;
  const scopes = connect?.scopes;
  return connect?.role === "operator" && Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

// ---------------------------------------------------------------------------
// Writer gate predicates (one pure gate per ingress path)
// ---------------------------------------------------------------------------

/** Gate for `chat.send`: only owner-bearing connection turns with `external_user` provenance. */
export function shouldRecordChatSendParticipation(input: {
  inputProvenanceKind?: string;
  turnOwnerAuthoritySource?: string;
}): boolean {
  return input.inputProvenanceKind === "external_user" && input.turnOwnerAuthoritySource === "connection";
}

/**
 * Gate for `agent`: only direct owner-bearing connection turns with
 * `external_user` provenance.
 *
 * Queued hosted-chat `owner-turn` dispatches are intentionally excluded here:
 * `chat.appendMessage` already recorded participation under the actual
 * writer's connection identity, so recording `owner-turn` here would attribute
 * a co-admin's message to the primary owner (and double-write on single-user
 * installs).
 */
export function shouldRecordAgentParticipation(input: {
  inputProvenanceKind?: string;
  ownerAuthoritySource?: string;
}): boolean {
  return input.inputProvenanceKind === "external_user" && input.ownerAuthoritySource === "connection";
}

/**
 * Gate for `chat.appendMessage` (`startTurn: true` on a hosted A2A chat):
 * requires `hostedOwner`, rejects software callers, and requires either an
 * authenticated human user (`connectionUser(client)` with `role !== "software"`)
 * or an admin-scoped operator connection (`role === "operator"` + `ADMIN_SCOPE`).
 *
 * A write-only connection with no auth user and no admin scope is rejected so
 * it cannot fall back to the primary owner.
 */
export function shouldRecordHostedChatAppendParticipation(input: {
  hostedOwner: boolean;
  client: GatewayClient | null | undefined;
}): boolean {
  if (!input.hostedOwner || !input.client) {
    return false;
  }
  if (input.client.internal?.platformCaller) {
    return false;
  }
  const user = connectionUser(input.client);
  if (user) {
    return user.role !== "software" && user.id.trim().length > 0;
  }
  const connect = input.client.connect;
  const scopes = connect?.scopes;
  return connect?.role === "operator" && Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

const NON_OPERATOR_INBOUND_PARTICIPATION_CHANNELS = new Set([
  "email",
  "gmail",
  // TODO(#1339): after D-1213 spoken-PIN verification lands, admit telephony calls
  // only once that call carries the verified spoken-PIN owner flag.
  "telephony",
  "phone",
  "cron-event",
  "exec-event",
  "heartbeat",
  "cron",
  "sentry",
]);

function isExcludedInboundParticipationChannel(raw?: string): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return isInternalMessageChannel(normalized) || NON_OPERATOR_INBOUND_PARTICIPATION_CHANNELS.has(normalized);
}

/**
 * Resolve the inbound ingress channel for operator-participation gating strictly
 * from ingress fields (`Provider` / `Surface`), never from the outbound delivery
 * route (`OriginatingChannel`).
 */
export function resolveInboundParticipationChannel(
  ctx: { Provider?: string; Surface?: string },
  sessionCtx?: { Provider?: string; Surface?: string },
): string | undefined {
  const raw = ctx.Provider ?? ctx.Surface ?? sessionCtx?.Provider ?? sessionCtx?.Surface;
  const normalized = raw?.trim().toLowerCase();
  return normalized || undefined;
}

/**
 * Gate for inbound external messaging channels (`get-reply-run.ts`, `get-reply.ts`,
 * `dispatch-acp.ts` — Telegram, WhatsApp, etc.). Webchat is handled with per-person
 * identity in `chat.send`; email (D-1211), telephony (D-1213), cron/sentry/exec
 * events, apps/software, and inter-session/internal-system/remote-peer turns never
 * count as the operator.
 */
export function shouldRecordInboundChannelParticipation(input: {
  sessionKey?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  /** Inbound ingress channel (`Provider` / `Surface`), never `OriginatingChannel`. */
  channel?: string;
  /** Secondary ingress surface (`Surface`) checked against excluded channels. */
  surface?: string;
  provenanceKind?: string;
  isSentry?: boolean;
  trustedRunAuthority?: string;
  senderIsApp?: boolean;
  senderIsSoftware?: boolean;
}): boolean {
  const sessionKey = input.sessionKey?.trim();
  const channel = input.channel?.trim().toLowerCase();
  if (!sessionKey || !channel) {
    return false;
  }
  if (
    input.isSentry === true ||
    Boolean(input.trustedRunAuthority?.trim()) ||
    input.senderIsApp === true ||
    input.senderIsSoftware === true
  ) {
    return false;
  }
  if (input.senderIsOwner !== true || input.ownerAuthoritySource !== "connection") {
    return false;
  }
  if (isExcludedInboundParticipationChannel(channel) || isExcludedInboundParticipationChannel(input.surface)) {
    return false;
  }
  if (
    input.provenanceKind === "inter_session" ||
    input.provenanceKind === "internal_system" ||
    input.provenanceKind === "remote_peer"
  ) {
    return false;
  }
  return true;
}

/**
 * Gate for fast-voice (remote live voice) transcript lines: only user lines on
 * a non-telephony call started by the operator.
 * TODO(#1339): after D-1213 spoken-PIN verification lands, admit telephony calls
 * only once that call carries the verified spoken-PIN owner flag.
 */
export function shouldRecordFastVoiceParticipation(input: {
  role?: string;
  transport?: string;
  startedByOrigin?: string;
}): boolean {
  return (
    input.role === "user" &&
    input.transport?.trim().toLowerCase() !== "telephony" &&
    input.startedByOrigin === "operator"
  );
}

/**
 * Gate for standard (non-fast-voice) voice turns arriving via the OpenAI-compatible
 * HTTP ingress (`gateway/openai-http.ts`): only live non-telephony calls started by
 * the operator, never telephony calls, software callers, proxy requests, or resumes.
 * TODO(#1339): after D-1213 spoken-PIN verification lands, admit telephony calls
 * only once that call carries the verified spoken-PIN owner flag.
 */
export function shouldRecordStandardVoiceParticipation(input: {
  hasLiveVoiceCall?: boolean;
  transport?: string;
  startedByOrigin?: string;
  isTelephony?: boolean;
  isVoiceResume?: boolean;
  isSoftwareCaller?: boolean;
  proxyMode?: boolean;
}): boolean {
  return (
    input.hasLiveVoiceCall === true &&
    input.isTelephony !== true &&
    input.isVoiceResume !== true &&
    input.isSoftwareCaller !== true &&
    input.proxyMode !== true &&
    input.transport?.trim().toLowerCase() !== "telephony" &&
    input.startedByOrigin === "operator"
  );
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

  const write = (): { operatorId: string; lastAt: string; isPrimaryOwner: boolean } | null => {
    const db = input.db ?? getPlayerOneDb();
    if (input.client !== undefined) {
      const user = connectionUser(input.client);
      if (user && user.role !== "software" && user.id.trim()) {
        claimAndAdoptPrimaryOwnerSync(db, user);
      }
    }
    const primaryOwnerId = resolvePrimaryOwnerOperatorId(db);
    const explicit = input.operatorId?.trim();
    const operatorId = explicit
      ? explicit
      : input.client !== undefined
        ? resolveOperatorIdForClient(input.client, db)
        : primaryOwnerId;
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
    return { operatorId, lastAt, isPrimaryOwner: operatorId === primaryOwnerId };
  };

  const result = input.db ? write() : await runPlayerOneDbWrite(write);
  if (result && input.emitEvent !== false) {
    emitSessionIndexUpdated(sessionKey, {
      action: "operator_message",
      agentId,
      operatorMessage: true,
    });
  }
  if (result?.isPrimaryOwner && peekOrchestrationDb()) {
    try {
      extendHeldOperatorRequestsForSession(sessionKey, activityAtMs);
    } catch (err) {
      log.warn("failed to extend held operator requests on operator participation", {
        evt: "operator-held-extend-failed",
        sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result ? { operatorId: result.operatorId, lastAt: result.lastAt } : null;
}

/** O(1) primary-key lookup of when `operatorId` last wrote in `sessionKey`. */
export function getOperatorLastAt(
  operatorId: string | null | undefined,
  sessionKey: string,
  db: DatabaseSync = getPlayerOneDb(),
): string | null {
  const cleanOp = operatorId?.trim() ?? "";
  const cleanKey = sessionKey.trim();
  if (!cleanOp || !cleanKey) {
    return null;
  }
  const row = db
    .prepare("SELECT last_at FROM session_operator_last WHERE operator_id = ? AND session_key = ?")
    .get(cleanOp, cleanKey) as { last_at?: unknown } | undefined;
  return typeof row?.last_at === "string" && row.last_at.trim() ? row.last_at : null;
}

/**
 * O(1) primary-key lookup of when the primary operator last wrote or spoke in
 * `sessionKey` (`session_operator_last`). Used to verify that a real operator
 * turn arrived in this chat before settling a held live question.
 */
export function getPrimaryOperatorLastAt(sessionKey: string, db: DatabaseSync = getPlayerOneDb()): string | null {
  const cleanKey = sessionKey.trim();
  if (!cleanKey) {
    return null;
  }
  const primaryOwnerId = resolvePrimaryOwnerOperatorId(db);
  return getOperatorLastAt(primaryOwnerId, cleanKey, db);
}
