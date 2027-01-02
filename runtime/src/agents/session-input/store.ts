import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentRunWorkKind } from "../../infra/agent-run-work.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { QueuedRowTaken } from "../halted-inputs.js";
import { emitComposerQueueChanged } from "./composer-queue-events.js";
import {
  HELD_INBOX_ROLLBACK_ATTEMPTS,
  heldInboxRowSql,
  heldOrWaitingInboxRowSql,
  inboxHoldableRowSql,
  inboxHoldTargetOf,
  isHeldInboxRow,
} from "./inbox-held.js";
import { queuedMessageSenderKey } from "./queued-message-lateness.js";
import { RESUMED_INPUT_KEY_PREFIX } from "./resumed-inputs.js";
import {
  composerRowEditableBy,
  composerRowTouchableBy,
  isRegenerableSystemNudge,
  resolveSessionInputRunDispatchId,
  sameComposerRowAuthor,
  hasTrustedModelOverrideAuthorization,
  hasTrustedOwnerRunAuthority,
  hasTrustedOwnerTurnAuthorization,
} from "./types.js";
import type {
  CancelSessionInputParams,
  CancelSessionInputResult,
  ComposerQueueItemKind,
  ComposerQueueItemState,
  ComposerQueueLiveState,
  ComposerQueuePauseReason,
  ComposerQueueStateRow,
  ComposerQueueWaitReason,
  ComposerRowAuthor,
  ComposerRowEditor,
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  HeldFailedComposerQueueRow,
  QueuedSessionInput,
  QueueSnapshot,
  ServerComposerQueueItem,
  SessionInputDeliveryStatusParams,
  SessionInputDeliveryStatusResult,
  SessionInputRunAuthority,
  SessionInputSteerMode,
  StoredSessionInputPayload,
} from "./types.js";

type QueueRow = {
  rowid?: number;
  delivery_id: string;
  session_key: string;
  idempotency_key: string;
  input_kind: "user" | "system";
  payload_json: string;
  attempts: number;
  available_at: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  composer_item?: number | null;
  item_kind?: "message" | "session-settings" | null;
  order_key?: number | null;
  steer_mode?: string | null;
  display_text?: string | null;
  attachments_json?: string | null;
  patch_json?: string | null;
  unset_fields_json?: string | null;
  steer_reject_reason?: string | null;
  delivery_issue?: string | null;
  cooldown_until?: number | null;
};

type ComposerStateDbRow = {
  session_key: string;
  paused: number;
  pause_reason: "user" | "error" | null;
  revision: number;
  updated_at: number;
};

type ReceiptRow = {
  delivery_id: string;
  outcome: "processed" | "dropped";
};

type DeliveryStatusRow = {
  delivery_id: string;
  outcome: "processed" | "dropped" | null;
  attempts: number | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  last_error: string | null;
};

export type SessionInputQueueStore = ReturnType<typeof createSessionInputQueueStore>;

const queuedSessionQueryByDatabase = new WeakMap<DatabaseSync, ReturnType<DatabaseSync["prepare"]>>();

export function hasQueuedSessionInput(db: DatabaseSync, sessionKey: string): boolean {
  let query = queuedSessionQueryByDatabase.get(db);
  if (!query) {
    query = db.prepare(
      `SELECT 1 AS queued FROM session_input_queue WHERE session_key = ? AND NOT ${heldNonComposerSql("session_input_queue")} LIMIT 1`,
    );
    queuedSessionQueryByDatabase.set(db, query);
  }
  const row = query.get(sessionKey) as { queued: number } | undefined;
  return row?.queued === 1;
}

/** A card's answer: its words are the card's own, so nobody rewrites the row. */
function carriesCardPress(payload: StoredSessionInputPayload): boolean {
  return payload.input.kind === "user" && payload.input.uiResponse !== undefined;
}

function ownerBypassSql(alias: string): string {
  return `(
    (
      ${alias}.input_kind = 'user'
      AND COALESCE(json_extract(${alias}.payload_json, '$.ownerTurnAuthorized') = 1, 0) = 1
      AND COALESCE(json_extract(${alias}.payload_json, '$.runDispatchId'), '') <> ''
      AND COALESCE(json_extract(${alias}.payload_json, '$.steerMode'), '') IN ('interrupt', 'defer')
      AND COALESCE(json_extract(${alias}.payload_json, '$.input.inputProvenance.localAuthor.kind'), '') = 'owner'
    )
    OR (
      ${alias}.input_kind = 'system'
      AND COALESCE(json_extract(${alias}.payload_json, '$.runAuthority'), '') = 'owner'
      AND COALESCE(json_extract(${alias}.payload_json, '$.runDispatchId'), '') <> ''
      AND COALESCE(json_extract(${alias}.payload_json, '$.steerMode'), '') = 'defer'
    )
    OR (
      COALESCE(${alias}.composer_item, 0) = 1
      AND COALESCE(${alias}.item_kind, '') = 'session-settings'
      AND COALESCE(json_extract(${alias}.payload_json, '$.settingsAuthor.ownerAuthority') = 1, 0) = 1
    )
    OR (
      COALESCE(${alias}.composer_item, 0) = 1
      AND COALESCE(${alias}.item_kind, 'message') = 'message'
      AND COALESCE(json_extract(${alias}.payload_json, '$.composerAuthor.ownerAuthority') = 1, 0) = 1
    )
  )`;
}

/**
 * A message of the operator's that failed and waits for them (*Try again*, an edit or its removal), and holds nothing
 * else back. A settings change, a command and a message with picks are not among them: they pause the queue when they
 * fail, since what comes after would run on the choice they replace.
 */
export function isHeldAlone(
  item: Pick<QueuedSessionInput, "composerItem" | "itemKind" | "payload" | "deliveryIssue">,
): boolean {
  const { input } = item.payload;
  return (
    item.composerItem === true &&
    item.itemKind !== "session-settings" &&
    Boolean(item.deliveryIssue) &&
    input.kind === "user" &&
    input.sessionOverrides === undefined &&
    input.isSlashCommand !== true
  );
}

/** `isHeldAlone`, as SQL. */
function heldAloneSql(alias: string): string {
  return `(
    ${alias}.composer_item = 1
    AND COALESCE(${alias}.item_kind, 'message') = 'message'
    AND COALESCE(${alias}.delivery_issue, '') <> ''
    AND json_extract(${alias}.payload_json, '$.input.sessionOverrides') IS NULL
    AND COALESCE(json_extract(${alias}.payload_json, '$.input.isSlashCommand'), 0) = 0
  )`;
}

const heldNonComposerSql = (a: string): string =>
  `(${a}.composer_item = 0 AND COALESCE(${a}.delivery_issue, '') <> '')`;

/** Either a composer message held alone or an Inbox reply/answer held on terminal failure; neither blocks other rows. */
function heldNonBlockingSql(alias: string): string {
  return `(${heldAloneSql(alias)} OR ${heldNonComposerSql(alias)})`;
}

function earlierOrderSql(earlier: string, current: string): string {
  return `(
    COALESCE(${earlier}.order_key, ${earlier}.rowid) < COALESCE(${current}.order_key, ${current}.rowid)
    OR (
      COALESCE(${earlier}.order_key, ${earlier}.rowid) = COALESCE(${current}.order_key, ${current}.rowid)
      AND ${earlier}.rowid < ${current}.rowid
    )
  )`;
}

/**
 * Whether `current` waits for `earlier` at all. A row from outside the chat's own queue does not wait for the
 * operator's queued ones, except a message held during a halt: it comes after the message that resumed the session,
 * also while that one waits to be tried again. A paused queue holds nothing back, since it may stay paused, and
 * neither does a message that failed.
 */
function waitsForEarlierSql(current: string, earlier: string): string {
  return `(NOT ${heldNonBlockingSql(earlier)} AND (
    ${current}.composer_item = 1
    OR ${earlier}.composer_item = 0
    OR (
      substr(${current}.idempotency_key, 1, ${RESUMED_INPUT_KEY_PREFIX.length}) = '${RESUMED_INPUT_KEY_PREFIX}'
      AND ${earlier}.item_kind = 'message'
      AND NOT EXISTS (
        SELECT 1
          FROM session_composer_queue_state queue_state
         WHERE queue_state.session_key = ${earlier}.session_key
           AND queue_state.paused = 1
      )
    )
  ))`;
}

/**
 * Put the chat's composer rows, settings changes included, ahead of the rows other sessions, timers and the system
 * have waiting in it: when the operator writes, and when their queue goes on again. A composer row waits for every row
 * before it, each a turn of its own, so it would otherwise come after everything that arrived first. A restart's
 * continuation (`consumeOnClaim`) stays first. Keys only go down, in their present order: a raised key would let rows
 * queued later pass it, since SQLite reuses the highest rowids. Leased rows count too: one armed for the next run comes
 * back to the queue when nothing collects it. Runs inside the caller's transaction.
 */
function moveComposerRowsAhead(db: DatabaseSync, sessionKey: string, now: number): void {
  const other = db
    .prepare(
      `SELECT MIN(COALESCE(order_key, rowid)) AS first
         FROM session_input_queue
        WHERE session_key = ? AND composer_item = 0
          AND json_extract(payload_json, '$.consumeOnClaim') IS NULL`,
    )
    .get(sessionKey) as { first: number | null } | undefined;
  const firstOther = other?.first;
  if (typeof firstOther !== "number") {
    return;
  }
  const rows = db
    .prepare(
      `SELECT delivery_id, COALESCE(order_key, rowid) AS position
         FROM session_input_queue
        WHERE session_key = ?
          AND (composer_item = 1 OR json_extract(payload_json, '$.consumeOnClaim') IS NOT NULL)
        ORDER BY composer_item ASC, position ASC, rowid ASC`,
    )
    .all(sessionKey) as Array<{ delivery_id: string; position: number }>;
  if (!rows.some((row) => row.position >= firstOther)) {
    return;
  }
  const base = Math.min(firstOther, ...rows.map((row) => row.position)) - rows.length;
  const setKey = db.prepare("UPDATE session_input_queue SET order_key = ?, updated_at = ? WHERE delivery_id = ?");
  rows.forEach((row, index) => setKey.run(base + index, now, row.delivery_id));
}

const activeQueuedSessionQueryByDatabase = new WeakMap<DatabaseSync, ReturnType<DatabaseSync["prepare"]>>();

/**
 * Whether `session_input_queue` holds work that is actively running or ready to
 * run for `sessionKey` (excluding rows parked on a future account cooldown wait,
 * paused composer rows, and lone-tail `session-settings` barriers). Used by
 * `resolveQueuedRunPending` so the UI run indicator does not read a parked
 * cooldown wait as "thinking".
 */
export function hasActiveQueuedSessionInput(db: DatabaseSync, sessionKey: string, now: number = Date.now()): boolean {
  let query = activeQueuedSessionQueryByDatabase.get(db);
  if (!query) {
    query = db.prepare(
      `SELECT 1 AS queued
         FROM session_input_queue q
        WHERE q.session_key = ?
          AND NOT ${heldNonBlockingSql("q")}
          AND (
            (q.lease_owner IS NOT NULL AND (q.lease_expires_at IS NULL OR q.lease_expires_at > ?))
            OR (
              (q.cooldown_until IS NULL OR q.available_at <= ?)
              AND NOT (
                EXISTS (
                  SELECT 1
                    FROM session_input_queue parked
                   WHERE parked.session_key = q.session_key
                     AND (NOT ${ownerBypassSql("q")} OR ${ownerBypassSql("parked")})
                     AND parked.cooldown_until IS NOT NULL
                     AND parked.available_at > ?
                     AND (parked.lease_owner IS NULL OR parked.lease_expires_at <= ?)
                     AND ${earlierOrderSql("parked", "q")}
                )
              )
              AND NOT (
                q.composer_item = 1
                AND EXISTS (
                  SELECT 1
                    FROM session_composer_queue_state state
                   WHERE state.session_key = q.session_key
                     AND state.paused = 1
                )
              )
              AND NOT (
                q.composer_item = 1
                AND q.item_kind = 'session-settings'
                AND NOT EXISTS (
                  SELECT 1
                    FROM session_input_queue later
                   WHERE later.session_key = q.session_key
                     AND later.composer_item = 1
                     AND later.item_kind = 'message'
                     AND COALESCE(later.order_key, later.rowid) > COALESCE(q.order_key, q.rowid)
                )
              )
            )
          )
        LIMIT 1`,
    );
    activeQueuedSessionQueryByDatabase.set(db, query);
  }
  const row = query.get(sessionKey, now, now, now, now) as { queued: number } | undefined;
  return row?.queued === 1;
}

export type SessionQueueCooldownWait = {
  until: number;
  queuedCount: number;
  /** No model could answer and no reset is known: `until` is only the next try. */
  outage: boolean;
};

/**
 * Earliest future cooldown-wait `available_at` and total queued row count for
 * `sessionKey`, or null when no row is currently parked on a future cooldown.
 */
export function readSessionCooldownWait(
  db: DatabaseSync,
  sessionKey: string,
  now: number = Date.now(),
): SessionQueueCooldownWait | null {
  const row = db
    .prepare(
      `SELECT MIN(CASE WHEN cooldown_until IS NOT NULL AND available_at > ? THEN available_at END) AS until,
              cooldown_until AS parked, -- of the row MIN picked
              COUNT(*) AS queued_count
         FROM session_input_queue
        WHERE session_key = ?
          AND NOT ${heldNonComposerSql("session_input_queue")}`,
    )
    .get(now, sessionKey) as { until: number | null; parked: number | null; queued_count: number } | undefined;
  if (!row || typeof row.until !== "number" || !Number.isFinite(row.until) || row.until <= now) {
    return null;
  }
  return {
    until: row.until,
    queuedCount: Number(row.queued_count ?? 0),
    outage: row.parked === 0,
  };
}

export function countSessionInputQueueRows(db: DatabaseSync, sessionKey: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM session_input_queue WHERE session_key = ? AND NOT ${heldNonComposerSql("session_input_queue")}`,
    )
    .get(sessionKey) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

/**
 * Unpark cooldown-waiting rows for `sessionKey` so they can drain immediately.
 */
export function releaseSessionCooldownWait(db: DatabaseSync, sessionKey: string, now: number = Date.now()): number {
  const result = db
    .prepare(
      `UPDATE session_input_queue
          SET available_at = CASE WHEN available_at > ? THEN ? ELSE available_at END,
              cooldown_until = NULL,
              updated_at = ?
        WHERE session_key = ?
          AND cooldown_until IS NOT NULL
          AND (lease_owner IS NULL OR lease_expires_at <= ?)`,
    )
    .run(now, now, now, sessionKey, now);
  return Number(result.changes ?? 0);
}

export type ClearCooldownWaitOnStopResult = {
  droppedCount: number;
  unparkedNonComposerCount: number;
  unparkedComposerCount: number;
  cleared: boolean;
};

/**
 * Clear a cooldown wait on operator Stop (`chat.abort` / `/stop`):
 * - Drops ONLY regenerable advisory system nudges (recording `dropped` receipts
 *   so they never replay).
 * - Unparks every surviving row (`cooldown_until = NULL`, `available_at = now`
 *   when in the future): non-composer durable deliveries (teammate messages,
 *   timers, run results) continue in normal FIFO order and never deadlock,
 *   while `pauseComposerQueue` pauses only the person's own composer items for
 *   Run now / Discard.
 */
export function clearSessionCooldownWaitOnStop(
  db: DatabaseSync,
  sessionKey: string,
  now: number = Date.now(),
): ClearCooldownWaitOnStopResult {
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `SELECT delivery_id, idempotency_key, input_kind, payload_json, composer_item, cooldown_until, available_at
           FROM session_input_queue
          WHERE session_key = ?
            AND (lease_owner IS NULL OR lease_expires_at <= ?)`,
      )
      .all(sessionKey, now) as Array<{
      delivery_id: string;
      idempotency_key: string;
      input_kind: "user" | "system";
      payload_json: string;
      composer_item: number | null;
      cooldown_until: number | null;
      available_at: number;
    }>;

    const hasCooldownParked = rows.some((row) => typeof row.cooldown_until === "number" && row.available_at > now);
    if (!hasCooldownParked) {
      db.exec("COMMIT");
      return { droppedCount: 0, unparkedNonComposerCount: 0, unparkedComposerCount: 0, cleared: false };
    }

    const insertDroppedReceipt = db.prepare(
      `INSERT OR IGNORE INTO session_input_receipts (
         session_key, idempotency_key, delivery_id, outcome, completed_at
       ) VALUES (?, ?, ?, 'dropped', ?)`,
    );
    const deleteRow = db.prepare("DELETE FROM session_input_queue WHERE delivery_id = ?");
    const unparkRow = db.prepare(
      `UPDATE session_input_queue
          SET cooldown_until = NULL,
              available_at = CASE WHEN available_at > ? THEN ? ELSE available_at END,
              updated_at = ?
        WHERE delivery_id = ?`,
    );

    let droppedCount = 0;
    let unparkedNonComposerCount = 0;
    let unparkedComposerCount = 0;

    for (const row of rows) {
      if (row.composer_item === 1) {
        if (row.cooldown_until !== null || row.available_at > now) {
          unparkRow.run(now, now, now, row.delivery_id);
          unparkedComposerCount += 1;
        }
        continue;
      }
      let payload: StoredSessionInputPayload | null = null;
      try {
        payload = JSON.parse(row.payload_json) as StoredSessionInputPayload;
      } catch {
        payload = null;
      }
      if (payload && isRegenerableSystemNudge(payload.input)) {
        insertDroppedReceipt.run(sessionKey, row.idempotency_key, row.delivery_id, now);
        deleteRow.run(row.delivery_id);
        droppedCount += 1;
      } else if (row.cooldown_until !== null || row.available_at > now) {
        unparkRow.run(now, now, now, row.delivery_id);
        unparkedNonComposerCount += 1;
      }
    }

    db.exec("COMMIT");
    return {
      droppedCount,
      unparkedNonComposerCount,
      unparkedComposerCount,
      cleared: hasCooldownParked,
    };
  } catch (error) {
    rollback(db, error);
  }
}

const pendingInputQueryByDatabase = new WeakMap<DatabaseSync, ReturnType<DatabaseSync["prepare"]>>();

/** Whether this one input is still in the queue: waiting, or claimed and not yet settled. */
export function isSessionInputPending(db: DatabaseSync, sessionKey: string, idempotencyKey: string): boolean {
  let query = pendingInputQueryByDatabase.get(db);
  if (!query) {
    query = db.prepare(
      "SELECT 1 AS pending FROM session_input_queue WHERE session_key = ? AND idempotency_key = ? LIMIT 1",
    );
    pendingInputQueryByDatabase.set(db, query);
  }
  const row = query.get(sessionKey, idempotencyKey) as { pending: number } | undefined;
  return row?.pending === 1;
}

/**
 * A coding harness's turn writes its user row into the transcript as it takes the session, before it waits for a
 * machine seat and before the harness is given the prompt. That row is the queue's proof of delivery, so a restart
 * during the wait settled an input the harness never read. While this mark is on the row, the input has not reached
 * the harness, whatever the transcript holds (`gateway.ts` `hasPersisted`). The harness turn sets it before it starts
 * and takes it off just before the prompt goes (`commands/agent.ts`). A row not in the queue (an input sent straight,
 * not queued) is not touched.
 */
export function markHarnessPromptPending(
  db: DatabaseSync,
  params: { sessionKey: string; idempotencyKey: string; pending: boolean },
): boolean {
  const result = db
    .prepare(
      params.pending
        ? `UPDATE session_input_queue SET payload_json = json_set(payload_json, '$.harnessPromptPending', json('true'))
            WHERE session_key = ? AND idempotency_key = ?`
        : `UPDATE session_input_queue SET payload_json = json_remove(payload_json, '$.harnessPromptPending')
            WHERE session_key = ? AND idempotency_key = ? AND json_extract(payload_json, '$.harnessPromptPending') IS NOT NULL`,
    )
    .run(params.sessionKey, params.idempotencyKey);
  return Number(result.changes ?? 0) > 0;
}

/** Whether a queued input carries the harness's not-yet-sent mark (`markHarnessPromptPending`), read from the row as it is now. */
export function isHarnessPromptPending(db: DatabaseSync, sessionKey: string, idempotencyKey: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS pending FROM session_input_queue
        WHERE session_key = ? AND idempotency_key = ? AND json_extract(payload_json, '$.harnessPromptPending') = 1
        LIMIT 1`,
    )
    .get(sessionKey, idempotencyKey) as { pending: number } | undefined;
  return row?.pending === 1;
}

/** Marks a queued row whose sender knows that it waits for a paired computer (`computer-wait.ts`). */
export function markComputerWaitTold(db: DatabaseSync, deliveryId: string): void {
  db.prepare(
    `UPDATE session_input_queue SET payload_json = json_set(payload_json, '$.computerWaitTold', json('true'))
      WHERE delivery_id = ?`,
  ).run(deliveryId);
}

const WORK_STARTED_RANK: Record<AgentRunWorkKind, number> = {
  unobservable: 1,
  answer: 2,
  tool: 3,
};

/**
 * Durably stamps `payload_json.workStarted` on a queued row as soon as its turn
 * starts a tool call, visible answer output, or unobservable external execution.
 * Survives gateway crash/restart and lease expiry so a reclaimed row is settled
 * once as stopped-partway and never run again.
 */
export function markSessionInputWorkStarted(db: DatabaseSync, deliveryId: string, kind: AgentRunWorkKind): boolean {
  const row = db
    .prepare(
      "SELECT json_extract(payload_json, '$.workStarted') AS existing FROM session_input_queue WHERE delivery_id = ?",
    )
    .get(deliveryId) as { existing?: unknown } | undefined;
  if (!row) {
    return false;
  }
  const existing = row.existing;
  if (
    (existing === "unobservable" || existing === "answer" || existing === "tool") &&
    WORK_STARTED_RANK[existing] >= WORK_STARTED_RANK[kind]
  ) {
    return false;
  }
  const result = db
    .prepare(
      `UPDATE session_input_queue SET payload_json = json_set(payload_json, '$.workStarted', ?)
        WHERE delivery_id = ?`,
    )
    .run(kind, deliveryId);
  return Number(result.changes ?? 0) > 0;
}

export type RecordedSessionInputOutcome = "queued" | "processed" | "dropped";

const recordedOutcomeQueriesByDatabase = new WeakMap<
  DatabaseSync,
  {
    findReceipt: ReturnType<DatabaseSync["prepare"]>;
    findQueued: ReturnType<DatabaseSync["prepare"]>;
    insertReceiptIfAbsent: ReturnType<DatabaseSync["prepare"]>;
  }
>();

function getRecordedOutcomeQueries(db: DatabaseSync) {
  let queries = recordedOutcomeQueriesByDatabase.get(db);
  if (!queries) {
    queries = {
      findReceipt: db.prepare(
        "SELECT outcome FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ? LIMIT 1",
      ),
      findQueued: db.prepare(
        "SELECT 1 AS queued FROM session_input_queue WHERE session_key = ? AND idempotency_key = ? LIMIT 1",
      ),
      insertReceiptIfAbsent: db.prepare(
        `INSERT OR IGNORE INTO session_input_receipts (
           session_key, idempotency_key, delivery_id, outcome, completed_at
         ) VALUES (?, ?, ?, ?, ?)`,
      ),
    };
    recordedOutcomeQueriesByDatabase.set(db, queries);
  }
  return queries;
}

/**
 * Check whether `(sessionKey, idempotencyKey)` already holds a durable queue row
 * or receipt from any send path.
 */
export function findRecordedSessionInputOutcome(
  db: DatabaseSync,
  sessionKey: string,
  idempotencyKey: string,
): RecordedSessionInputOutcome | undefined {
  const queries = getRecordedOutcomeQueries(db);
  const receipt = queries.findReceipt.get(sessionKey, idempotencyKey) as
    | { outcome: "processed" | "dropped" }
    | undefined;
  if (receipt) {
    return receipt.outcome;
  }
  const queued = queries.findQueued.get(sessionKey, idempotencyKey) as { queued: number } | undefined;
  return queued?.queued === 1 ? "queued" : undefined;
}

/**
 * Record a durable session receipt for `(sessionKey, idempotencyKey)` when absent
 * so retries across doors, beyond the in-memory dedupe window, or after restarts
 * are refused consistently.
 */
export function recordSessionInputReceiptIfAbsent(
  db: DatabaseSync,
  params: {
    sessionKey: string;
    idempotencyKey: string;
    deliveryId?: string;
    outcome?: "processed" | "dropped";
    completedAt?: number;
  },
): boolean {
  const sessionKey = params.sessionKey.trim();
  const idempotencyKey = params.idempotencyKey.trim();
  if (!sessionKey || !idempotencyKey) {
    return false;
  }
  const deliveryId = params.deliveryId?.trim() || idempotencyKey;
  const outcome = params.outcome ?? "processed";
  const completedAt = params.completedAt ?? Date.now();
  const result = getRecordedOutcomeQueries(db).insertReceiptIfAbsent.run(
    sessionKey,
    idempotencyKey,
    deliveryId,
    outcome,
    completedAt,
  );
  return Number(result.changes ?? 0) === 1;
}

function parseOptionalJsonArray(raw: string | null | undefined): unknown[] | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseOptionalJsonRecord(raw: string | null | undefined): Record<string, unknown> | undefined {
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

function parseOptionalStringArray(raw: string | null | undefined): string[] | undefined {
  const arr = parseOptionalJsonArray(raw);
  if (!arr) {
    return undefined;
  }
  const strings = arr.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  return strings.length > 0 ? strings : undefined;
}

function parseSteerModeColumn(raw: string | null | undefined): SessionInputSteerMode | undefined {
  return raw === "allow" || raw === "defer" || raw === "interrupt" ? raw : undefined;
}

function fromRow(row: QueueRow): QueuedSessionInput {
  const payload = JSON.parse(row.payload_json) as StoredSessionInputPayload;
  const composerItem = row.composer_item === 1;
  const itemKind: ComposerQueueItemKind | undefined =
    row.item_kind === "session-settings"
      ? "session-settings"
      : row.item_kind === "message"
        ? "message"
        : composerItem
          ? "message"
          : undefined;
  const steerModeColumn = parseSteerModeColumn(row.steer_mode);
  const attachmentsJson = parseOptionalJsonArray(row.attachments_json);
  const patch = parseOptionalJsonRecord(row.patch_json);
  const unsetFields = parseOptionalStringArray(row.unset_fields_json);
  return {
    deliveryId: row.delivery_id,
    sessionKey: row.session_key,
    idempotencyKey: row.idempotency_key,
    inputKind: row.input_kind,
    payload,
    attempts: row.attempts,
    availableAt: row.available_at,
    ...(row.lease_owner ? { leaseOwner: row.lease_owner } : {}),
    ...(row.lease_expires_at !== null ? { leaseExpiresAt: row.lease_expires_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(composerItem ? { composerItem: true } : {}),
    ...(itemKind ? { itemKind } : {}),
    ...(typeof row.order_key === "number" ? { orderKey: row.order_key } : {}),
    ...(steerModeColumn ? { steerModeColumn } : {}),
    ...(typeof row.display_text === "string" ? { displayText: row.display_text } : {}),
    ...(attachmentsJson ? { attachmentsJson } : {}),
    ...(patch ? { patch } : {}),
    ...(unsetFields ? { unsetFields } : {}),
    ...(typeof row.steer_reject_reason === "string" && row.steer_reject_reason
      ? { steerRejectReason: row.steer_reject_reason }
      : {}),
    ...(typeof row.delivery_issue === "string" && row.delivery_issue
      ? {
          deliveryIssue: row.delivery_issue,
          ...(payload.attachmentAtFault ? { attachmentAtFault: true as const } : {}),
        }
      : {}),
    ...(typeof row.cooldown_until === "number" ? { cooldownUntil: row.cooldown_until } : {}),
  };
}

export function readComposerQueueState(db: DatabaseSync, sessionKey: string): ComposerQueueStateRow {
  const row = db
    .prepare(
      `SELECT session_key, paused, pause_reason, revision, updated_at
         FROM session_composer_queue_state
        WHERE session_key = ?`,
    )
    .get(sessionKey) as ComposerStateDbRow | undefined;
  if (!row) {
    return {
      sessionKey,
      paused: false,
      pauseReason: null,
      revision: 0,
      updatedAt: 0,
    };
  }
  const paused = row.paused === 1;
  return {
    sessionKey: row.session_key,
    paused,
    pauseReason: paused ? (row.pause_reason ?? "user") : null,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

/**
 * The author facts of one waiting composer row (`composerRowTouchableBy`): its kind and its stored payload, or
 * undefined when `(sessionKey, idempotencyKey)` names no composer row. For a door that removes a row by its key outside
 * the composer queue's own methods (`chat.deliveryCancel`).
 */
export function readComposerRowAuthorship(
  db: DatabaseSync,
  sessionKey: string,
  idempotencyKey: string,
): { itemKind: ComposerQueueItemKind; payload: StoredSessionInputPayload } | undefined {
  const row = db
    .prepare(
      `SELECT item_kind, payload_json FROM session_input_queue
        WHERE session_key = ? AND idempotency_key = ? AND composer_item = 1 LIMIT 1`,
    )
    .get(sessionKey, idempotencyKey) as Pick<QueueRow, "item_kind" | "payload_json"> | undefined;
  if (!row) {
    return undefined;
  }
  return {
    itemKind: row.item_kind === "session-settings" ? "session-settings" : "message",
    payload: JSON.parse(row.payload_json) as StoredSessionInputPayload,
  };
}

export function listComposerQueueItems(db: DatabaseSync, sessionKey: string): QueuedSessionInput[] {
  const rows = db
    .prepare(
      `SELECT rowid, *
         FROM session_input_queue
        WHERE session_key = ? AND composer_item = 1
        ORDER BY COALESCE(order_key, rowid) ASC, rowid ASC`,
    )
    .all(sessionKey) as QueueRow[];
  return rows.map(fromRow);
}

function rowHasAttachments(row: QueuedSessionInput): boolean {
  if (Array.isArray(row.attachmentsJson) && row.attachmentsJson.length > 0) {
    return true;
  }
  if (row.payload.input.kind === "user") {
    if (Array.isArray(row.payload.input.attachments) && row.payload.input.attachments.length > 0) {
      return true;
    }
    if (Array.isArray(row.payload.input.composerAttachments) && row.payload.input.composerAttachments.length > 0) {
      return true;
    }
    if (typeof row.payload.input.text === "string" && row.payload.input.text.includes("<chat-attachments>")) {
      return true;
    }
  }
  return false;
}

/**
 * List the chats where a composer row failed and waits for the operator, newest update first: one that holds the whole
 * queue (paused on an error), or a message held alone while the rest goes on.
 */
export function listHeldFailedComposerQueues(db: DatabaseSync): HeldFailedComposerQueueRow[] {
  const sessions = db
    .prepare(
      `SELECT state.session_key, state.updated_at, (state.paused = 1 AND state.pause_reason = 'error') AS all_held
         FROM session_composer_queue_state state
        WHERE (state.paused = 1 AND state.pause_reason = 'error')
           OR EXISTS (
             SELECT 1 FROM session_input_queue q WHERE q.session_key = state.session_key AND ${heldAloneSql("q")}
           )
        ORDER BY state.updated_at DESC`,
    )
    .all() as Array<{ session_key: string; updated_at: number; all_held: number }>;
  const out: HeldFailedComposerQueueRow[] = [];
  for (const stateRow of sessions) {
    const queued = listComposerQueueItems(db, stateRow.session_key);
    const items = stateRow.all_held === 1 ? queued : queued.filter(isHeldAlone);
    const failed = items.find((item) => typeof item.deliveryIssue === "string" && item.deliveryIssue.trim().length > 0);
    if (!failed || !failed.deliveryIssue) {
      continue;
    }
    const latestUpdatedAt = items.reduce((max, item) => Math.max(max, item.updatedAt), stateRow.updated_at);
    out.push({
      sessionKey: stateRow.session_key,
      heldCount: items.length,
      deliveryIssue: failed.deliveryIssue.trim(),
      hasAttachments: rowHasAttachments(failed),
      updatedAt: latestUpdatedAt,
    });
  }
  return out;
}

export function hasComposerQueueItemsOrPaused(db: DatabaseSync, sessionKey: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS busy
         FROM session_input_queue
        WHERE session_key = ? AND composer_item = 1
        UNION ALL
       SELECT 1 AS busy
         FROM session_composer_queue_state
        WHERE session_key = ? AND paused = 1
        LIMIT 1`,
    )
    .get(sessionKey, sessionKey) as { busy?: number } | undefined;
  return row?.busy === 1;
}

export function buildComposerQueueSnapshot(params: {
  sessionKey: string;
  state: ComposerQueueStateRow;
  rows: readonly QueuedSessionInput[];
  liveStates?: ReadonlyMap<string, ComposerQueueLiveState>;
  cliWaitReason?: ComposerQueueWaitReason;
}): QueueSnapshot {
  const { sessionKey, state, rows, liveStates, cliWaitReason } = params;
  // A row whose message has entered its own turn is in the thread, so it leaves the list though its turn still runs.
  const listed = rows.filter((row) => liveStates?.get(row.deliveryId)?.state !== "entered");
  const items: ServerComposerQueueItem[] = listed.map((row) => {
    const kind: ComposerQueueItemKind = row.itemKind ?? "message";
    const live = liveStates?.get(row.deliveryId);
    let itemState: ComposerQueueItemState;
    if (live && live.state !== "entered") {
      itemState = live.state;
    } else if (isHeldAlone(row) || (row.deliveryIssue && state.paused && state.pauseReason === "error")) {
      itemState = "failed";
    } else if (state.paused) {
      itemState = "paused";
    } else if (row.steerRejectReason) {
      itemState = "next_turn";
    } else {
      itemState = "queued";
    }
    const agentRead = live?.agentRead === true || itemState === "read";
    const editable =
      kind === "message" &&
      !carriesCardPress(row.payload) &&
      (itemState === "queued" ||
        itemState === "paused" ||
        itemState === "next_turn" ||
        (itemState === "failed" && isHeldAlone(row)));
    const cancellable = kind === "session-settings" ? itemState !== "applying" : !agentRead;
    const text = kind === "message" && row.payload.input.kind === "user" ? row.payload.input.text : undefined;
    const displayText =
      kind === "message"
        ? (row.displayText ?? (row.payload.input.kind === "user" ? row.payload.input.displayText : undefined))
        : undefined;
    const attachments =
      kind === "message" && row.attachmentsJson && row.attachmentsJson.length > 0
        ? stripAttachmentContentForSnapshot(row.attachmentsJson)
        : undefined;
    const patch = kind === "session-settings" ? (row.patch ?? {}) : undefined;
    let waitReason: ComposerQueueWaitReason | undefined;
    if (kind === "message" && !state.paused && itemState !== "failed" && itemState !== "read") {
      if (live?.waitReason) {
        waitReason = live.waitReason;
      } else if (
        cliWaitReason === "other_chat" &&
        (itemState === "queued" || itemState === "next_turn" || itemState === "delivering")
      ) {
        waitReason = "other_chat";
      } else if (cliWaitReason === "after_reply" && (itemState === "queued" || itemState === "next_turn")) {
        waitReason = "after_reply";
      }
    }
    const ownTurn =
      kind === "message" && (row.payload.steerMode === "defer" || live?.ownTurn === true || waitReason !== undefined);
    const ownTurnStarted = ownTurn && live?.ownTurnStarted === true && waitReason === undefined;
    return {
      deliveryId: row.deliveryId,
      idempotencyKey: row.idempotencyKey,
      kind,
      state: itemState,
      ...(text !== undefined ? { text } : {}),
      ...(displayText !== undefined ? { displayText } : {}),
      ...(attachments ? { attachments } : {}),
      ...(patch ? { patch } : {}),
      ...(live?.processingKind === "audio" ? { processingKind: "audio" as const } : {}),
      ...(row.steerRejectReason ? { steerRejectReason: row.steerRejectReason } : {}),
      ...(ownTurn ? { ownTurn: true as const } : {}),
      ...(ownTurnStarted ? { ownTurnStarted: true as const } : {}),
      ...(waitReason ? { waitReason } : {}),
      ...(row.deliveryIssue ? { deliveryIssue: row.deliveryIssue } : {}),
      ...(row.attachmentAtFault ? { attachmentAtFault: true as const } : {}),
      cancellable,
      editable,
      agentRead,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
  return {
    sessionKey,
    paused: state.paused,
    pauseReason: state.paused ? state.pauseReason : null,
    revision: state.revision,
    ...(cliWaitReason ? { cliWaitReason } : {}),
    items,
  };
}

function stripAttachmentContentForSnapshot(attachments: readonly unknown[]): unknown[] {
  return attachments.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      if (key !== "content") {
        rest[key] = value;
      }
    }
    return rest;
  });
}

function normalizeAttachmentsJson(attachments: readonly unknown[] | undefined): string | null {
  if (!attachments || attachments.length === 0) {
    return null;
  }
  return JSON.stringify(stripAttachmentContentForSnapshot(attachments));
}

export function readComposerQueueSnapshot(
  db: DatabaseSync,
  sessionKey: string,
  liveStates?: ReadonlyMap<string, ComposerQueueLiveState>,
  cliWaitReason?: ComposerQueueWaitReason,
): QueueSnapshot {
  const state = readComposerQueueState(db, sessionKey);
  const rows = listComposerQueueItems(db, sessionKey);
  return buildComposerQueueSnapshot({ sessionKey, state, rows, liveStates, cliWaitReason });
}

function rollback(db: DatabaseSync, error: unknown): never {
  try {
    db.exec("ROLLBACK");
  } catch {
    // Preserve the original transaction failure.
  }
  throw error;
}

export type DropQueuedSessionInputsForJobResult = {
  /** Rows removed, each with a durable `dropped` receipt. */
  dropped: number;
  /** Rows left alone because a drainer holds a live lease on them. */
  leased: number;
};

/**
 * Drop every queued delivery this job owns, by job id.
 *
 * The job's lifecycle callbacks (`job-completion`, `job-cancelled`, and the
 * `job-cancelled-stop` interrupts sent to its workers) all carry `data.jobId`
 * on the stored input, so the queue can be asked for a job's rows without the
 * caller reconstructing every idempotency key it might have used. That matters
 * because the keys are lifecycle-scoped (`job-completion:<id>:g2`) and a caller
 * working from a row it is about to delete can only guess at generations it has
 * already passed through.
 *
 * `deleteJob` is the caller: the 0.3.212 shakedown watched a deleted job's
 * completion and cancellation announcements arrive two minutes after the row
 * was gone, re-announcing success with `workspace://` links into a directory
 * that had been settled (private-repo/1p/plans/job-stale-events/PLAN.md).
 *
 * A LEASED row is left alone. The lease means a drainer has taken the delivery
 * and is running it; deleting it from under the drainer makes its settle throw
 * ("lost its claim"), and a message already handed to a running turn is not
 * recallable anyway. They are counted so the caller can say so.
 *
 * Receipts are written exactly as `cancel` writes them, so a producer that
 * retries the same key after the drop is told `dropped` rather than being
 * allowed to enqueue the announcement a second time.
 */
export function dropQueuedSessionInputsForJob(
  db: DatabaseSync,
  jobId: string,
  options: { now?: number } = {},
): DropQueuedSessionInputsForJobResult {
  // `json_valid` first so a row this module did not write cannot make
  // `json_extract` raise "malformed JSON" and fail the whole delete. Every
  // payload here is `JSON.stringify` output from `enqueue`, so the guard is
  // belt and braces rather than a known case.
  return dropUnleasedRows(
    db,
    `SELECT delivery_id, session_key, idempotency_key, lease_expires_at, created_at, payload_json
       FROM session_input_queue
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.input.data.jobId') = ?`,
    [jobId],
    options.now ?? Date.now(),
  );
}

function countComposerRows(db: DatabaseSync, sessionKey: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS rows FROM session_input_queue WHERE session_key = ? AND composer_item = 1")
    .get(sessionKey) as { rows: number };
  return row.rows;
}

/** Rows of the chat's own queue were dropped outside the queue's service: tell its listeners, as the service does. */
function tellComposerRowsGone(db: DatabaseSync, sessionKey: string, before: number): void {
  if (countComposerRows(db, sessionKey) < before) {
    emitComposerQueueChanged(readComposerQueueSnapshot(db, sessionKey));
  }
}

/**
 * Drop what was queued for a session before it was halted (arc lane F review,
 * finding 3).
 *
 * A manager's stop tells the session, in one entry, to do nothing more until
 * its manager resumes it (`agents/session-branch-halt.ts`). Inputs queued for
 * it before the stop would arrive after that notice and read as fresh work: a
 * timer that had already fired, a command's exit, a message from before the
 * halt. They are dropped with the same receipts the by-job drop writes, so a
 * producer retrying a key is told `dropped`. Anything queued at or after
 * `queuedBefore` is kept: what the session's manager sends after the halt is
 * what resumes it. A leased row is left, as above.
 */
export function dropQueuedSessionInputsForSession(
  db: DatabaseSync,
  sessionKey: string,
  options: { queuedBefore: number; now?: number; onDropped?: (row: QueuedRowTaken) => void },
): DropQueuedSessionInputsForJobResult {
  const composerRows = countComposerRows(db, sessionKey);
  const result = dropUnleasedRows(
    db,
    `SELECT delivery_id, session_key, idempotency_key, lease_expires_at, created_at, payload_json
       FROM session_input_queue
      WHERE session_key = ? AND created_at < ?
        AND NOT ${heldNonComposerSql("session_input_queue")}`,
    [sessionKey, options.queuedBefore],
    options.now ?? Date.now(),
    options.onDropped,
  );
  const remainingComposer = db
    .prepare("SELECT 1 FROM session_input_queue WHERE session_key = ? AND composer_item = 1 LIMIT 1")
    .get(sessionKey);
  if (!remainingComposer) {
    db.prepare("DELETE FROM session_composer_queue_state WHERE session_key = ?").run(sessionKey);
  }
  tellComposerRowsGone(db, sessionKey, composerRows);
  return result;
}

export function dropParkedGiveUpRowsForSession(db: DatabaseSync, sessionKey: string, now = Date.now()) {
  const sql = `SELECT delivery_id, session_key, idempotency_key, lease_expires_at, created_at, payload_json FROM session_input_queue WHERE session_key = ? AND ${heldNonComposerSql("session_input_queue")} AND NOT ${heldInboxRowSql("session_input_queue")}`;
  return dropUnleasedRows(db, sql, [sessionKey], now);
}

/**
 * Take the messages a person or a teammate wrote to a session that nothing has
 * taken yet, for the session that takes its position over
 * (`agents/halted-inputs.ts`): each that `canTake` accepts is removed with the
 * same `dropped` receipt a drop writes, so the old session never starts on it,
 * and handed to `onTaken` whole. Any other row stays, as does one a drainer
 * holds a live lease on, which the result counts.
 */
export function takeQueuedUserInputsForSession(
  db: DatabaseSync,
  sessionKey: string,
  options: { canTake: (row: QueuedRowTaken) => boolean; onTaken: (row: QueuedRowTaken) => void; now?: number },
): DropQueuedSessionInputsForJobResult {
  const composerRows = countComposerRows(db, sessionKey);
  const result = dropUnleasedRows(
    db,
    `SELECT delivery_id, session_key, idempotency_key, lease_expires_at, created_at, payload_json
       FROM session_input_queue
      WHERE session_key = ? AND input_kind = 'user'
        AND NOT ${heldNonComposerSql("session_input_queue")}
      ORDER BY rowid`,
    [sessionKey],
    options.now ?? Date.now(),
    options.onTaken,
    options.canTake,
  );
  tellComposerRowsGone(db, sessionKey, composerRows);
  return result;
}

/**
 * The messages a person or a teammate wrote to a session that a drainer holds a
 * live lease on, read and left in place: handed to a turn of the session that
 * may still read them. For a take-over, which cannot take them, to name them.
 */
export function leasedUserInputsForSession(
  db: DatabaseSync,
  sessionKey: string,
  options: { now?: number } = {},
): QueuedRowTaken[] {
  const rows = db
    .prepare(
      `SELECT idempotency_key, created_at, payload_json
         FROM session_input_queue
        WHERE session_key = ? AND input_kind = 'user' AND lease_expires_at IS NOT NULL AND lease_expires_at > ?
        ORDER BY rowid`,
    )
    .all(sessionKey, options.now ?? Date.now()) as Array<{
    idempotency_key: string;
    created_at: number;
    payload_json: string;
  }>;
  return rows.map((row) => ({
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
    payloadJson: row.payload_json,
  }));
}

/**
 * How many inputs still wait for a session after a run of it ended, counted
 * without touching them, for the notice that tells its manager it ended
 * (`agents/session-end-notice.ts`), which says nothing while one waits. A row
 * no run has taken waits. A row taken (leased) waits too when it arrived after
 * the run began: a teammate's message claimed at once and held for the next
 * run. A leased row from before is the one that started the run that ended.
 */
export function countWaitingSessionInputsForSession(
  db: DatabaseSync,
  sessionKey: string,
  options: { runStartedAt: number; now?: number },
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS waiting
         FROM session_input_queue
        WHERE session_key = ?
          AND NOT ${heldNonComposerSql("session_input_queue")}
          AND (lease_expires_at IS NULL OR lease_expires_at <= ? OR created_at >= ?)`,
    )
    .get(sessionKey, options.now ?? Date.now(), options.runStartedAt) as { waiting?: number } | undefined;
  return row?.waiting ?? 0;
}

/**
 * List Inbox reply/answer rows that are either held on terminal failure or
 * parked waiting out an outage/cooldown retry (oldest first).
 */
export function listHeldOrWaitingInboxRows(
  db: DatabaseSync,
  options: {
    requestIds?: readonly string[];
    now?: number;
    heldOnly?: boolean;
    includeAllHoldable?: boolean;
  } = {},
): QueuedSessionInput[] {
  const now = options.now ?? Date.now();
  const rows = (
    options.includeAllHoldable
      ? db
          .prepare(
            `SELECT rowid, * FROM session_input_queue
              WHERE ${inboxHoldableRowSql("session_input_queue")}
              ORDER BY created_at ASC, rowid ASC`,
          )
          .all()
      : options.heldOnly
        ? db
            .prepare(
              `SELECT rowid, * FROM session_input_queue
                WHERE ${heldInboxRowSql("session_input_queue")}
                ORDER BY created_at ASC, rowid ASC`,
            )
            .all()
        : db
            .prepare(
              `SELECT rowid, * FROM session_input_queue
                WHERE ${heldOrWaitingInboxRowSql("session_input_queue")}
                ORDER BY created_at ASC, rowid ASC`,
            )
            .all(now)
  ) as QueueRow[];
  const items = rows.map(fromRow);
  if (!options.requestIds) {
    return items;
  }
  const wanted = new Set(options.requestIds.map((id) => id.trim()).filter(Boolean));
  if (wanted.size === 0) {
    return [];
  }
  return items.filter((item) => {
    const target = inboxHoldTargetOf(item.payload.input);
    return target !== undefined && wanted.has(target.requestId);
  });
}

/**
 * The queued messages from another session that carry no origin
 * (`sessions/message-origin.ts`) and whose source shows one (`sourceOrigin`):
 * each with the payload that carries it. A row whose source shows none is not
 * one of them, and stays outside for its own turn.
 */
export function queuedSessionInputsToStamp(
  db: DatabaseSync,
  sourceOrigin: (sourceSessionKey: string) => MessageOrigin | undefined,
): Array<{ deliveryId: string; payload: StoredSessionInputPayload }> {
  const rows = db.prepare("SELECT delivery_id, payload_json FROM session_input_queue").all() as Array<{
    delivery_id: string;
    payload_json: string;
  }>;
  const toStamp: Array<{ deliveryId: string; payload: StoredSessionInputPayload }> = [];
  for (const row of rows) {
    let payload: StoredSessionInputPayload;
    try {
      payload = JSON.parse(row.payload_json) as StoredSessionInputPayload;
    } catch {
      continue;
    }
    const input = payload.input;
    if (input?.kind !== "user") {
      continue;
    }
    const provenance = input.inputProvenance;
    const source = provenance?.kind === "inter_session" ? provenance.sourceSessionKey?.trim() : undefined;
    if (!provenance || !source || provenance.origin !== undefined) {
      continue;
    }
    const origin = sourceOrigin(source);
    if (origin) {
      toStamp.push({
        deliveryId: row.delivery_id,
        payload: { ...payload, input: { ...input, inputProvenance: { ...provenance, origin } } },
      });
    }
  }
  return toStamp;
}

/**
 * Stamp each queued message `queuedSessionInputsToStamp` names with its
 * source's origin. Opens no transaction of its own: the migration that runs
 * it (`migrations/2026-11-13-message-origin-stamps.ts`) holds the runner's.
 * Returns how many rows were stamped.
 */
export function stampQueuedSessionInputOrigins(
  db: DatabaseSync,
  sourceOrigin: (sourceSessionKey: string) => MessageOrigin | undefined,
): number {
  const update = db.prepare("UPDATE session_input_queue SET payload_json = ? WHERE delivery_id = ?");
  const toStamp = queuedSessionInputsToStamp(db, sourceOrigin);
  for (const { deliveryId, payload } of toStamp) {
    update.run(JSON.stringify(payload), deliveryId);
  }
  return toStamp.length;
}

/** Delete the rows `select` names, in one transaction, each with a `dropped` receipt; a live lease is left. */
function dropUnleasedRows(
  db: DatabaseSync,
  select: string,
  args: Array<string | number>,
  now: number,
  onDropped?: (row: QueuedRowTaken) => void,
  canDrop?: (row: QueuedRowTaken) => boolean,
): DropQueuedSessionInputsForJobResult {
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare(select).all(...args) as Array<{
      delivery_id: string;
      session_key: string;
      idempotency_key: string;
      lease_expires_at: number | null;
      created_at: number;
      payload_json: string;
    }>;
    const upsertReceipt = db.prepare(
      `INSERT INTO session_input_receipts (
         session_key, idempotency_key, delivery_id, outcome, completed_at
       ) VALUES (?, ?, ?, 'dropped', ?)
       ON CONFLICT(session_key, idempotency_key) DO UPDATE SET
         delivery_id = excluded.delivery_id,
         outcome = excluded.outcome,
         completed_at = excluded.completed_at`,
    );
    const deleteRow = db.prepare("DELETE FROM session_input_queue WHERE delivery_id = ?");
    let dropped = 0;
    let leased = 0;
    for (const row of rows) {
      if (
        canDrop &&
        !canDrop({ idempotencyKey: row.idempotency_key, createdAt: row.created_at, payloadJson: row.payload_json })
      ) {
        continue;
      }
      if (row.lease_expires_at !== null && row.lease_expires_at > now) {
        leased += 1;
        continue;
      }
      upsertReceipt.run(row.session_key, row.idempotency_key, row.delivery_id, now);
      const removed = Number(deleteRow.run(row.delivery_id).changes ?? 0);
      dropped += removed;
      if (removed > 0) {
        onDropped?.({ idempotencyKey: row.idempotency_key, createdAt: row.created_at, payloadJson: row.payload_json });
      }
    }
    db.exec("COMMIT");
    return { dropped, leased };
  } catch (error) {
    rollback(db, error);
  }
}

export function createSessionInputQueueStore(db: DatabaseSync) {
  const findReceipt = db.prepare(
    `SELECT delivery_id, outcome
       FROM session_input_receipts
      WHERE session_key = ? AND idempotency_key = ?`,
  );
  const findQueued = db.prepare(
    `SELECT * FROM session_input_queue
      WHERE session_key = ? AND idempotency_key = ?`,
  );
  const findDeliveryStatus = db.prepare(
    `SELECT delivery_id, outcome, NULL AS attempts, NULL AS lease_owner,
            NULL AS lease_expires_at, NULL AS last_error
       FROM session_input_receipts
      WHERE session_key = ? AND idempotency_key = ?
      UNION ALL
     SELECT delivery_id, NULL AS outcome, attempts, lease_owner,
            lease_expires_at, last_error
       FROM session_input_queue
      WHERE session_key = ? AND idempotency_key = ?
      LIMIT 1`,
  );
  const insertQueued = db.prepare(
    `INSERT OR IGNORE INTO session_input_queue (
       delivery_id, session_key, idempotency_key, input_kind, payload_json,
       attempts, available_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  );
  // A chat's rows run in key order (`order_key`, else rowid), so a rowid below
  // every other key is the head of its chat; a resumed queue's keys can lie
  // below every rowid (`moveComposerRowsAhead`). An empty table yields NULL,
  // which SQLite replaces with its own next rowid.
  const insertQueuedAhead = db.prepare(
    `INSERT OR IGNORE INTO session_input_queue (
       rowid, delivery_id, session_key, idempotency_key, input_kind, payload_json,
       attempts, available_at, created_at, updated_at
     ) VALUES (
       (SELECT MIN(MIN(rowid), COALESCE(MIN(order_key), MIN(rowid))) - 1 FROM session_input_queue),
       ?, ?, ?, ?, ?, 0, ?, ?, ?
     )`,
  );
  const upsertReceipt = db.prepare(
    `INSERT INTO session_input_receipts (
       session_key, idempotency_key, delivery_id, outcome, completed_at
     ) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_key, idempotency_key) DO UPDATE SET
       delivery_id = excluded.delivery_id,
       outcome = excluded.outcome,
       completed_at = excluded.completed_at`,
  );
  const findSenderWatermark = db.prepare(
    `SELECT latest_created_at
       FROM session_input_sender_watermarks
      WHERE session_key = ? AND source_session_key = ?`,
  );
  const upsertSenderWatermark = db.prepare(
    `INSERT INTO session_input_sender_watermarks (
       session_key, source_session_key, latest_created_at, updated_at
     ) VALUES (?, ?, ?, ?)
     ON CONFLICT(session_key, source_session_key) DO UPDATE SET
       latest_created_at = MAX(session_input_sender_watermarks.latest_created_at, excluded.latest_created_at),
       updated_at = excluded.updated_at`,
  );
  const deleteClaimed = db.prepare("DELETE FROM session_input_queue WHERE delivery_id = ? AND lease_owner = ?");
  const bumpRevisionStmt = db.prepare(
    `INSERT INTO session_composer_queue_state (
       session_key, paused, pause_reason, revision, updated_at
     ) VALUES (?, 0, NULL, 1, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       revision = session_composer_queue_state.revision + 1,
       updated_at = excluded.updated_at`,
  );
  const bumpRevisionAndResumeStmt = db.prepare(
    `INSERT INTO session_composer_queue_state (
       session_key, paused, pause_reason, revision, updated_at
     ) VALUES (?, 0, NULL, 1, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       paused = 0,
       pause_reason = NULL,
       revision = session_composer_queue_state.revision + 1,
       updated_at = excluded.updated_at`,
  );
  const setComposerPauseStmt = db.prepare(
    `INSERT INTO session_composer_queue_state (
       session_key, paused, pause_reason, revision, updated_at
     ) VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       paused = excluded.paused,
       pause_reason = excluded.pause_reason,
       revision = session_composer_queue_state.revision + 1,
       updated_at = excluded.updated_at`,
  );
  const insertComposerRow = db.prepare(
    `INSERT OR IGNORE INTO session_input_queue (
       delivery_id, session_key, idempotency_key, input_kind, payload_json,
       attempts, available_at, created_at, updated_at,
       composer_item, item_kind, order_key, steer_mode, display_text,
       attachments_json, patch_json, unset_fields_json
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 1, ?, NULL, ?, ?, ?, ?, ?)`,
  );
  const stampOrderKeyFromRowid = db.prepare(
    `UPDATE session_input_queue SET order_key = rowid WHERE delivery_id = ? AND order_key IS NULL`,
  );

  const recordSenderWatermark = (sessionKey: string, createdAt: number, payloadJson: string, now: number): void => {
    let payload: StoredSessionInputPayload;
    try {
      payload = JSON.parse(payloadJson) as StoredSessionInputPayload;
    } catch {
      return;
    }
    const senderKey = queuedMessageSenderKey(payload.input);
    if (!senderKey) {
      return;
    }
    upsertSenderWatermark.run(sessionKey, senderKey, createdAt, now);
  };

  const settleClaimed = (params: {
    deliveryId: string;
    sessionKey: string;
    idempotencyKey: string;
    owner: string;
    outcome: "processed" | "dropped";
    now: number;
  }): void => {
    upsertReceipt.run(params.sessionKey, params.idempotencyKey, params.deliveryId, params.outcome, params.now);
    const deleted = deleteClaimed.run(params.deliveryId, params.owner);
    if (Number(deleted.changes ?? 0) !== 1) {
      throw new Error(`Session input settlement lost its claim: ${params.deliveryId}`);
    }
  };

  return {
    deliveryStatus(
      params: SessionInputDeliveryStatusParams,
      options: { now?: number } = {},
    ): SessionInputDeliveryStatusResult {
      const row = findDeliveryStatus.get(
        params.sessionKey,
        params.idempotencyKey,
        params.sessionKey,
        params.idempotencyKey,
      ) as DeliveryStatusRow | undefined;
      if (!row) {
        return { status: "missing" };
      }
      if (row.outcome) {
        return { deliveryId: row.delivery_id, status: row.outcome };
      }
      const now = options.now ?? Date.now();
      const processing = row.lease_owner !== null && row.lease_expires_at !== null && row.lease_expires_at > now;
      return {
        deliveryId: row.delivery_id,
        status: processing ? "processing" : "queued",
        attempts: row.attempts ?? 0,
        ...(row.last_error !== null ? { lastError: row.last_error } : {}),
      };
    },

    cancel(params: CancelSessionInputParams, options: { now?: number } = {}): CancelSessionInputResult {
      const now = options.now ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const receipt = findReceipt.get(params.sessionKey, params.idempotencyKey) as ReceiptRow | undefined;
        if (receipt) {
          db.exec("COMMIT");
          return {
            cancelled: false,
            deliveryId: receipt.delivery_id,
            reason: receipt.outcome,
          };
        }
        const queued = findQueued.get(params.sessionKey, params.idempotencyKey) as QueueRow | undefined;
        if (!queued) {
          db.exec("COMMIT");
          return { cancelled: false, reason: "missing" };
        }
        upsertReceipt.run(queued.session_key, queued.idempotency_key, queued.delivery_id, "dropped", now);
        const deleted = db.prepare("DELETE FROM session_input_queue WHERE delivery_id = ?").run(queued.delivery_id);
        if (Number(deleted.changes ?? 0) !== 1) {
          throw new Error(`Session input cancellation lost its row: ${queued.delivery_id}`);
        }
        db.exec("COMMIT");
        return { cancelled: true, deliveryId: queued.delivery_id };
      } catch (error) {
        rollback(db, error);
      }
    },

    enqueue(
      params: DeliverSessionInputParams,
      options: {
        now?: number;
        deliveryId?: string;
        /** Trusted runtime stamp. This is deliberately separate from caller params. */
        runAuthority?: SessionInputRunAuthority;
        /** Trusted runtime stamp for an authorised session model override. */
        modelOverrideAuthorized?: true;
        /** Trusted runtime stamp: the owner's own message, for the turn it starts. */
        ownerTurnAuthorized?: true;
        /** Not claimable before this time. Defaults to now. */
        availableAt?: number;
      } = {},
    ): DeliverSessionInputResult {
      const now = options.now ?? Date.now();
      const availableAt = Math.max(now, options.availableAt ?? now);
      const deliveryId = options.deliveryId ?? randomUUID();
      const runDispatchId = randomUUID();
      if (
        options.runAuthority &&
        !hasTrustedOwnerRunAuthority({
          input: params.input,
          runDispatchId,
          steerMode: params.steerMode,
          runAuthority: options.runAuthority,
        })
      ) {
        throw new Error("session input run authority requires a deferred system input");
      }
      if (
        options.modelOverrideAuthorized &&
        !hasTrustedModelOverrideAuthorization({
          input: params.input,
          runDispatchId,
          steerMode: params.steerMode,
          modelOverrideAuthorized: true,
        })
      ) {
        throw new Error("session input model override authorization requires a deferred user model override");
      }
      if (
        options.ownerTurnAuthorized &&
        !hasTrustedOwnerTurnAuthorization({
          input: params.input,
          runDispatchId,
          steerMode: params.steerMode,
          ownerTurnAuthorized: true,
        })
      ) {
        throw new Error("session input owner-turn authorization requires the hosted-chat owner's own message");
      }
      const payload: StoredSessionInputPayload = {
        version: 1,
        input: params.input,
        runDispatchId,
        ...(params.origin ? { origin: params.origin } : {}),
        ...(params.delivery ? { delivery: params.delivery } : {}),
        ...(params.steerMode ? { steerMode: params.steerMode } : {}),
        ...(params.consumeOnClaim ? { consumeOnClaim: true } : {}),
        ...(options.runAuthority ? { runAuthority: options.runAuthority } : {}),
        ...(options.modelOverrideAuthorized ? { modelOverrideAuthorized: true } : {}),
        ...(options.ownerTurnAuthorized ? { ownerTurnAuthorized: true } : {}),
      };
      const payloadJson = JSON.stringify(payload);

      db.exec("BEGIN IMMEDIATE");
      try {
        const receipt = findReceipt.get(params.sessionKey, params.idempotencyKey) as ReceiptRow | undefined;
        if (receipt) {
          db.exec("COMMIT");
          return { deliveryId: receipt.delivery_id, status: receipt.outcome };
        }

        // A consume-on-claim input goes ahead of what its chat already holds.
        // Its one producer is the restart continuation (and that row's single
        // lock retry), queued at boot behind whatever the last process left:
        // an input a drain held would otherwise run first, on top of the turn
        // the restart cut short, and the continuation's "the message before
        // this notice" would then name that input's exchange.
        const inserted = (params.consumeOnClaim ? insertQueuedAhead : insertQueued).run(
          deliveryId,
          params.sessionKey,
          params.idempotencyKey,
          params.input.kind,
          payloadJson,
          availableAt,
          now,
          now,
        );
        const queued = findQueued.get(params.sessionKey, params.idempotencyKey) as QueueRow | undefined;
        if (!queued) {
          throw new Error("Session input enqueue completed without a queue row");
        }
        db.exec("COMMIT");
        return {
          deliveryId: queued.delivery_id,
          status: Number(inserted.changes ?? 0) === 1 ? "queued" : "duplicate",
        };
      } catch (error) {
        rollback(db, error);
      }
    },

    claimReadyHeads(params: {
      owner: string;
      now: number;
      leaseMs: number;
      limit: number;
      excludeSessionKeys?: readonly string[];
      excludeDeliveryIds?: readonly string[];
    }): QueuedSessionInput[] {
      if (params.limit <= 0) {
        return [];
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const excluded = [...new Set(params.excludeSessionKeys ?? [])];
        const excludedIds = [...new Set(params.excludeDeliveryIds ?? [])];
        const excludeSql =
          excluded.length > 0 ? `AND current.session_key NOT IN (${excluded.map(() => "?").join(", ")})` : "";
        const excludeIdSql =
          excludedIds.length > 0 ? `AND current.delivery_id NOT IN (${excludedIds.map(() => "?").join(", ")})` : "";
        const candidates = db
          .prepare(
            `SELECT current.delivery_id, current.session_key
               FROM session_input_queue current
              WHERE current.available_at <= ? AND NOT ${heldNonBlockingSql("current")}
                AND (current.lease_expires_at IS NULL OR current.lease_expires_at <= ?)
                ${excludeSql}
                ${excludeIdSql}
                AND NOT (
                  current.composer_item = 1
                  AND EXISTS (
                    SELECT 1
                      FROM session_composer_queue_state state
                     WHERE state.session_key = current.session_key
                       AND state.paused = 1
                  )
                )
                AND NOT (
                  current.composer_item = 1
                  AND current.item_kind = 'session-settings'
                  AND NOT EXISTS (
                    SELECT 1
                      FROM session_input_queue later
                     WHERE later.session_key = current.session_key
                       AND later.composer_item = 1
                       AND later.item_kind = 'message'
                       AND COALESCE(later.order_key, later.rowid) > COALESCE(current.order_key, current.rowid)
                  )
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM session_input_queue earlier
                   WHERE earlier.session_key = current.session_key
                     AND ${earlierOrderSql("earlier", "current")}
                     AND ${waitsForEarlierSql("current", "earlier")}
                     AND NOT (
                       ${ownerBypassSql("current")}
                       AND NOT ${ownerBypassSql("earlier")}
                       AND (earlier.lease_owner IS NULL OR earlier.lease_expires_at <= ?)
                       AND (
                         (earlier.cooldown_until IS NOT NULL AND earlier.available_at > ?)
                         OR EXISTS (
                           SELECT 1
                             FROM session_input_queue parked
                            WHERE parked.session_key = current.session_key
                              AND parked.cooldown_until IS NOT NULL
                              AND parked.available_at > ?
                              AND (parked.lease_owner IS NULL OR parked.lease_expires_at <= ?)
                              AND ${earlierOrderSql("parked", "earlier")}
                         )
                       )
                     )
                )
              ORDER BY COALESCE(current.order_key, current.rowid) ASC, current.rowid ASC
              LIMIT ?`,
          )
          .all(
            params.now,
            params.now,
            ...excluded,
            ...excludedIds,
            params.now,
            params.now,
            params.now,
            params.now,
            params.limit,
          ) as Array<{
          delivery_id: string;
          session_key: string;
        }>;
        const claim = db.prepare(
          `UPDATE session_input_queue
              SET lease_owner = ?, lease_expires_at = ?, cooldown_until = NULL, updated_at = ?
            WHERE delivery_id = ?
              AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
        );
        const read = db.prepare("SELECT * FROM session_input_queue WHERE delivery_id = ?");
        const claimed: QueuedSessionInput[] = [];
        // One row per chat: another session's row does not wait for the
        // operator's, so both can be ready at once, and claimed together they
        // would race for the turn. The first in line has it; the other is
        // claimed when that one is done.
        const claimedSessions = new Set<string>();
        for (const candidate of candidates) {
          if (claimedSessions.has(candidate.session_key)) {
            continue;
          }
          const result = claim.run(
            params.owner,
            params.now + params.leaseMs,
            params.now,
            candidate.delivery_id,
            params.now,
          );
          if (Number(result.changes ?? 0) !== 1) {
            continue;
          }
          claimedSessions.add(candidate.session_key);
          const row = read.get(candidate.delivery_id) as QueueRow | undefined;
          if (!row) {
            throw new Error(`Claimed session input disappeared: ${candidate.delivery_id}`);
          }
          const item = fromRow(row);
          if (item.payload.consumeOnClaim) {
            // Receipt + deletion share this claim transaction. A runtime crash
            // can therefore happen before both or after both, never between them.
            settleClaimed({
              deliveryId: item.deliveryId,
              sessionKey: item.sessionKey,
              idempotencyKey: item.idempotencyKey,
              owner: params.owner,
              outcome: "processed",
              now: params.now,
            });
            claimed.push({ ...item, consumedOnClaim: true });
          } else {
            claimed.push(item);
          }
        }
        db.exec("COMMIT");
        return claimed;
      } catch (error) {
        rollback(db, error);
      }
    },

    /**
     * Peek the ready session heads that `claimReadyHeads` would claim next,
     * without taking leases or consuming `consumeOnClaim` rows.
     */
    peekReadyHeads(params: {
      now: number;
      limit: number;
      excludeSessionKeys?: readonly string[];
      excludeDeliveryIds?: readonly string[];
    }): Array<{
      deliveryId: string;
      sessionKey: string;
      composerItem: boolean;
      itemKind?: ComposerQueueItemKind;
    }> {
      if (params.limit <= 0) {
        return [];
      }
      const excluded = [...new Set(params.excludeSessionKeys ?? [])];
      const excludedIds = [...new Set(params.excludeDeliveryIds ?? [])];
      const excludeSql =
        excluded.length > 0 ? `AND current.session_key NOT IN (${excluded.map(() => "?").join(", ")})` : "";
      const excludeIdSql =
        excludedIds.length > 0 ? `AND current.delivery_id NOT IN (${excludedIds.map(() => "?").join(", ")})` : "";
      const rows = db
        .prepare(
          `SELECT current.delivery_id, current.session_key, current.composer_item, current.item_kind
             FROM session_input_queue current
            WHERE current.available_at <= ? AND NOT ${heldNonBlockingSql("current")}
              AND (current.lease_expires_at IS NULL OR current.lease_expires_at <= ?)
              ${excludeSql}
              ${excludeIdSql}
              AND NOT (
                current.composer_item = 1
                AND EXISTS (
                  SELECT 1
                    FROM session_composer_queue_state state
                   WHERE state.session_key = current.session_key
                     AND state.paused = 1
                )
              )
              AND NOT (
                current.composer_item = 1
                AND current.item_kind = 'session-settings'
                AND NOT EXISTS (
                  SELECT 1
                    FROM session_input_queue later
                   WHERE later.session_key = current.session_key
                     AND later.composer_item = 1
                     AND later.item_kind = 'message'
                     AND COALESCE(later.order_key, later.rowid) > COALESCE(current.order_key, current.rowid)
                )
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM session_input_queue earlier
                 WHERE earlier.session_key = current.session_key
                   AND ${earlierOrderSql("earlier", "current")}
                   AND ${waitsForEarlierSql("current", "earlier")}
                   AND NOT (
                     ${ownerBypassSql("current")}
                     AND NOT ${ownerBypassSql("earlier")}
                     AND (earlier.lease_owner IS NULL OR earlier.lease_expires_at <= ?)
                     AND (
                       (earlier.cooldown_until IS NOT NULL AND earlier.available_at > ?)
                       OR EXISTS (
                         SELECT 1
                           FROM session_input_queue parked
                          WHERE parked.session_key = current.session_key
                            AND parked.cooldown_until IS NOT NULL
                            AND parked.available_at > ?
                            AND (parked.lease_owner IS NULL OR parked.lease_expires_at <= ?)
                            AND ${earlierOrderSql("parked", "earlier")}
                       )
                     )
                   )
              )
            ORDER BY COALESCE(current.order_key, current.rowid) ASC, current.rowid ASC
            LIMIT ?`,
        )
        .all(
          params.now,
          params.now,
          ...excluded,
          ...excludedIds,
          params.now,
          params.now,
          params.now,
          params.now,
          params.limit,
        ) as Array<{
        delivery_id: string;
        session_key: string;
        composer_item: number | null;
        item_kind: "message" | "session-settings" | null;
      }>;
      return rows.map((row) => ({
        deliveryId: row.delivery_id,
        sessionKey: row.session_key,
        composerItem: row.composer_item === 1,
        ...(row.item_kind ? { itemKind: row.item_kind } : {}),
      }));
    },

    /**
     * How many session heads are ready to claim right now, excluding the given
     * sessions. Read-only: it claims nothing and takes no lease.
     *
     * Its only caller is the wait-visibility log -- the delivery service asks
     * "how many are blocked behind the busy slots" so the journal can say so.
     * The queue used to log nothing at all while an item waited, which is how a
     * 13-minute starvation (old tracker #595) left no trace; this is the count
     * that makes the wait visible. It mirrors the head-selection of
     * `claimReadyHeads` exactly so the number it reports is the number that
     * would be claimed if a slot were free.
     */
    countReadyHeads(params: { now: number; excludeSessionKeys?: readonly string[] }): number {
      const excluded = [...new Set(params.excludeSessionKeys ?? [])];
      const excludeSql =
        excluded.length > 0 ? `AND current.session_key NOT IN (${excluded.map(() => "?").join(", ")})` : "";
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM session_input_queue current
            WHERE current.available_at <= ? AND NOT ${heldNonBlockingSql("current")}
              AND (current.lease_expires_at IS NULL OR current.lease_expires_at <= ?)
              ${excludeSql}
              AND NOT (
                current.composer_item = 1
                AND EXISTS (
                  SELECT 1
                    FROM session_composer_queue_state state
                   WHERE state.session_key = current.session_key
                     AND state.paused = 1
                )
              )
              AND NOT (
                current.composer_item = 1
                AND current.item_kind = 'session-settings'
                AND NOT EXISTS (
                  SELECT 1
                    FROM session_input_queue later
                   WHERE later.session_key = current.session_key
                     AND later.composer_item = 1
                     AND later.item_kind = 'message'
                     AND COALESCE(later.order_key, later.rowid) > COALESCE(current.order_key, current.rowid)
                )
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM session_input_queue earlier
                 WHERE earlier.session_key = current.session_key
                   AND ${earlierOrderSql("earlier", "current")}
                   AND ${waitsForEarlierSql("current", "earlier")}
                   AND NOT (
                     ${ownerBypassSql("current")}
                     AND NOT ${ownerBypassSql("earlier")}
                     AND (earlier.lease_owner IS NULL OR earlier.lease_expires_at <= ?)
                     AND (
                       (earlier.cooldown_until IS NOT NULL AND earlier.available_at > ?)
                       OR EXISTS (
                         SELECT 1
                           FROM session_input_queue parked
                          WHERE parked.session_key = current.session_key
                            AND parked.cooldown_until IS NOT NULL
                            AND parked.available_at > ?
                            AND (parked.lease_owner IS NULL OR parked.lease_expires_at <= ?)
                            AND ${earlierOrderSql("parked", "earlier")}
                       )
                     )
                   )
              )`,
        )
        .get(params.now, params.now, ...excluded, params.now, params.now, params.now, params.now) as
        | { n: number }
        | undefined;
      return row?.n ?? 0;
    },

    /**
     * Claim rows whose lease has already expired (`lease_expires_at <= now`),
     * bounded by `limit`, without touching unleased rows or live leases.
     *
     * Used after `claimReadyHeads` to reconcile stale leases that FIFO cannot
     * pick up right away (for example, a row left leased across a gateway
     * restart while a `consumeOnClaim` continuation holds the session busy).
     */
    claimExpiredLeases(params: {
      owner: string;
      now: number;
      leaseMs: number;
      limit: number;
      excludeDeliveryIds?: readonly string[];
      excludeSessionKeys?: readonly string[];
    }): QueuedSessionInput[] {
      if (params.limit <= 0) {
        return [];
      }
      const excludedIds = [...new Set(params.excludeDeliveryIds ?? [])];
      const excludedSessions = [...new Set(params.excludeSessionKeys ?? [])];
      const excludeIdSql =
        excludedIds.length > 0 ? `AND delivery_id NOT IN (${excludedIds.map(() => "?").join(", ")})` : "";
      const excludeSessionSql =
        excludedSessions.length > 0 ? `AND session_key NOT IN (${excludedSessions.map(() => "?").join(", ")})` : "";
      const selectSql = `SELECT delivery_id
         FROM session_input_queue
        WHERE lease_expires_at IS NOT NULL
          AND lease_expires_at <= ?
          AND (cooldown_until IS NULL OR cooldown_until <= ?)
          AND NOT ${heldNonBlockingSql("session_input_queue")}
          ${excludeIdSql}
          ${excludeSessionSql}
        ORDER BY rowid
        LIMIT ?`;
      const selectArgs = [params.now, params.now, ...excludedIds, ...excludedSessions, params.limit];
      const peek = db.prepare(selectSql).all(...selectArgs) as Array<{ delivery_id: string }>;
      if (peek.length === 0) {
        return [];
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const candidates = db.prepare(selectSql).all(...selectArgs) as Array<{ delivery_id: string }>;
        const claim = db.prepare(
          `UPDATE session_input_queue
              SET lease_owner = ?, lease_expires_at = ?, cooldown_until = NULL, updated_at = ?
            WHERE delivery_id = ?
              AND lease_expires_at IS NOT NULL
              AND lease_expires_at <= ?
              AND (cooldown_until IS NULL OR cooldown_until <= ?)`,
        );
        const read = db.prepare("SELECT * FROM session_input_queue WHERE delivery_id = ?");
        const claimed: QueuedSessionInput[] = [];
        for (const candidate of candidates) {
          const result = claim.run(
            params.owner,
            params.now + params.leaseMs,
            params.now,
            candidate.delivery_id,
            params.now,
            params.now,
          );
          if (Number(result.changes ?? 0) !== 1) {
            continue;
          }
          const row = read.get(candidate.delivery_id) as QueueRow | undefined;
          if (!row) {
            throw new Error(`Claimed expired session input disappeared: ${candidate.delivery_id}`);
          }
          claimed.push(fromRow(row));
        }
        db.exec("COMMIT");
        return claimed;
      } catch (error) {
        rollback(db, error);
      }
    },

    claimForInterrupt(params: {
      deliveryId: string;
      owner: string;
      now: number;
      leaseMs: number;
    }): QueuedSessionInput | undefined {
      db.exec("BEGIN IMMEDIATE");
      try {
        const claimed = db
          .prepare(
            `UPDATE session_input_queue
                SET lease_owner = ?, lease_expires_at = ?, cooldown_until = NULL, updated_at = ?
              WHERE delivery_id = ?
                AND available_at <= ?
                AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                AND NOT ${heldNonBlockingSql("session_input_queue")}`,
          )
          .run(params.owner, params.now + params.leaseMs, params.now, params.deliveryId, params.now, params.now);
        if (Number(claimed.changes ?? 0) !== 1) {
          db.exec("COMMIT");
          return undefined;
        }
        const row = db.prepare("SELECT * FROM session_input_queue WHERE delivery_id = ?").get(params.deliveryId) as
          | QueueRow
          | undefined;
        if (!row) {
          throw new Error(`Claimed session input disappeared: ${params.deliveryId}`);
        }
        db.exec("COMMIT");
        return fromRow(row);
      } catch (error) {
        rollback(db, error);
      }
    },

    /**
     * The non-composer rows queued behind `afterDeliveryId` in its session, in the queue's own order, leased or not.
     * Read-only: it claims nothing. The delivery service reads it when that row's turn dispatches, to steer the rows
     * that may join the turn (`kickTurnFollowers`), and stops at the first one that may not, so it needs to see them all.
     */
    listQueuedAfter(params: { sessionKey: string; afterDeliveryId: string; limit: number }): QueuedSessionInput[] {
      if (params.limit <= 0) {
        return [];
      }
      const rows = db
        .prepare(
          `SELECT later.*
             FROM session_input_queue later
             JOIN session_input_queue head ON head.delivery_id = ?
            WHERE later.session_key = ?
              AND head.session_key = later.session_key
              AND later.composer_item = 0
              AND NOT ${heldNonComposerSql("later")}
              AND ${earlierOrderSql("head", "later")}
            ORDER BY COALESCE(later.order_key, later.rowid) ASC, later.rowid ASC
            LIMIT ?`,
        )
        .all(params.afterDeliveryId, params.sessionKey, params.limit) as QueueRow[];
      return rows.map(fromRow);
    },

    releaseClaim(params: { deliveryId: string; owner: string; now: number }): boolean {
      const result = db
        .prepare(
          `UPDATE session_input_queue
              SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE delivery_id = ? AND lease_owner = ?`,
        )
        .run(params.now, params.deliveryId, params.owner);
      return Number(result.changes ?? 0) === 1;
    },

    /**
     * Release a row whose turn was taken out of its lane before it began (`given-back-turn.ts`). The first try has put
     * the message's picks on its chat, so they leave the row with their stamps: a choice made since then stands.
     */
    giveBack(params: { deliveryId: string; owner: string; now: number }): boolean {
      const result = db
        .prepare(
          `UPDATE session_input_queue
              SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?,
                  payload_json = json_remove(payload_json, '$.input.sessionOverrides', '$.modelOverrideAuthorized',
                    '$.poolOverrideAuthorized')
            WHERE delivery_id = ? AND lease_owner = ?`,
        )
        .run(params.now, params.deliveryId, params.owner);
      return Number(result.changes ?? 0) === 1;
    },

    /** Put a claimed row that waits for the chat to be free (a settings change, a card's answer) back for later. */
    deferComposerRowWhileBusy(params: {
      deliveryId: string;
      owner: string;
      availableAt: number;
      now: number;
    }): boolean {
      const result = db
        .prepare(
          `UPDATE session_input_queue
              SET lease_owner = NULL, lease_expires_at = NULL, available_at = ?, updated_at = ?
            WHERE delivery_id = ? AND lease_owner = ?`,
        )
        .run(params.availableAt, params.now, params.deliveryId, params.owner);
      return Number(result.changes ?? 0) === 1;
    },

    /** The chat is free: its rows `deferComposerRowWhileBusy` put back may go now. */
    pullForwardComposerRowsWaitingForChat(sessionKey: string, now: number): number {
      const result = db
        .prepare(
          `UPDATE session_input_queue
              SET available_at = ?, updated_at = ?
            WHERE session_key = ?
              AND composer_item = 1
              AND (
                item_kind = 'session-settings'
                OR (attempts = 0 AND COALESCE(json_extract(payload_json, '$.cardPressAccepted') = 1, 0) = 1)
              )
              AND lease_owner IS NULL
              AND available_at > ?`,
        )
        .run(now, now, sessionKey, now);
      return Number(result.changes ?? 0);
    },

    extendLease(params: { deliveryId: string; owner: string; now: number; leaseMs: number }): boolean {
      const result = db
        .prepare(
          `UPDATE session_input_queue
              SET lease_expires_at = ?, updated_at = ?
            WHERE delivery_id = ? AND lease_owner = ?`,
        )
        .run(params.now + params.leaseMs, params.now, params.deliveryId, params.owner);
      return Number(result.changes ?? 0) === 1;
    },

    /**
     * Make a row that is waiting to retry claimable now (`service.ts`, a new row behind an outage-waiting head). Only an
     * unleased row whose retry is still ahead moves; its attempts are untouched. True when it moved.
     */
    pullForward(params: { deliveryId: string; now: number }): boolean {
      const result = db
        .prepare(
          `UPDATE session_input_queue
              SET available_at = ?, updated_at = ?
            WHERE delivery_id = ? AND lease_owner IS NULL AND available_at > ?`,
        )
        .run(params.now, params.now, params.deliveryId, params.now);
      return Number(result.changes ?? 0) === 1;
    },

    recordFailure(params: {
      deliveryId: string;
      owner: string;
      now: number;
      retryAt: number;
      error: string;
      terminal: boolean;
      cooldownUntil?: number | null;
    }): number | null {
      const result = db
        .prepare(
          `UPDATE session_input_queue
              SET attempts = attempts + 1,
                  available_at = ?,
                  cooldown_until = ?,
                  lease_owner = CASE WHEN ? THEN lease_owner ELSE NULL END,
                  lease_expires_at = CASE WHEN ? THEN lease_expires_at ELSE NULL END,
                  last_error = ?,
                  updated_at = ?
            WHERE delivery_id = ? AND lease_owner = ?`,
        )
        .run(
          params.retryAt,
          params.cooldownUntil ?? null,
          params.terminal ? 1 : 0,
          params.terminal ? 1 : 0,
          params.error,
          params.now,
          params.deliveryId,
          params.owner,
        );
      if (Number(result.changes ?? 0) !== 1) {
        return null;
      }
      const row = db.prepare("SELECT attempts FROM session_input_queue WHERE delivery_id = ?").get(params.deliveryId) as
        | { attempts: number }
        | undefined;
      return row ? row.attempts : null;
    },

    finish(params: {
      deliveryId: string;
      owner: string;
      sessionKey: string;
      idempotencyKey: string;
      outcome: "processed" | "dropped";
      now: number;
    }): boolean {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db
          .prepare(
            `SELECT created_at, payload_json, composer_item FROM session_input_queue
              WHERE delivery_id = ? AND lease_owner = ?`,
          )
          .get(params.deliveryId, params.owner) as
          | { created_at: number; payload_json: string; composer_item?: number | null }
          | undefined;
        if (!row) {
          db.exec("COMMIT");
          return false;
        }
        if (params.outcome === "processed") {
          recordSenderWatermark(params.sessionKey, row.created_at, row.payload_json, params.now);
        }
        settleClaimed({
          deliveryId: params.deliveryId,
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          owner: params.owner,
          outcome: params.outcome,
          now: params.now,
        });
        if (row.composer_item === 1) {
          bumpRevisionStmt.run(params.sessionKey, params.now);
        }
        db.exec("COMMIT");
        return true;
      } catch (error) {
        rollback(db, error);
      }
    },

    getComposerQueueState(sessionKey: string): ComposerQueueStateRow {
      return readComposerQueueState(db, sessionKey);
    },

    listComposerItems(sessionKey: string): QueuedSessionInput[] {
      return listComposerQueueItems(db, sessionKey);
    },

    readComposerSnapshot(
      sessionKey: string,
      liveStates?: ReadonlyMap<string, ComposerQueueLiveState>,
      cliWaitReason?: ComposerQueueWaitReason,
    ): QueueSnapshot {
      return readComposerQueueSnapshot(db, sessionKey, liveStates, cliWaitReason);
    },

    bumpComposerRevision(sessionKey: string, now: number): ComposerQueueStateRow {
      db.exec("BEGIN IMMEDIATE");
      try {
        bumpRevisionStmt.run(sessionKey, now);
        const state = readComposerQueueState(db, sessionKey);
        db.exec("COMMIT");
        return state;
      } catch (error) {
        rollback(db, error);
      }
    },

    findComposerItemByKey(sessionKey: string, idempotencyKey: string): QueuedSessionInput | undefined {
      const row = db
        .prepare(
          `SELECT rowid, * FROM session_input_queue
            WHERE session_key = ? AND idempotency_key = ? AND composer_item = 1`,
        )
        .get(sessionKey, idempotencyKey) as QueueRow | undefined;
      return row ? fromRow(row) : undefined;
    },

    /** Whether no other row of the chat that still waits (unleased) comes before this one. */
    isFirstWaiting(sessionKey: string, deliveryId: string, now: number): boolean {
      const row = db
        .prepare(
          `SELECT 1 AS first
             FROM session_input_queue current
            WHERE current.delivery_id = ?
              AND current.session_key = ?
              AND NOT EXISTS (
                SELECT 1
                  FROM session_input_queue earlier
                 WHERE earlier.session_key = current.session_key
                   AND (earlier.lease_owner IS NULL OR earlier.lease_expires_at <= ?)
                   AND NOT ${heldNonBlockingSql("earlier")}
                   AND ${earlierOrderSql("earlier", "current")}
              )`,
        )
        .get(deliveryId, sessionKey, now) as { first?: number } | undefined;
      return row?.first === 1;
    },

    /**
     * Whether a composer row before this one must reach the chat first: a settings change, one that takes a turn of its
     * own, or one no worker has yet. A refusal is no reason: the row may be the message whose own turn is running now,
     * refused only because no turn ran when it was written. Nor is a row in `inChat` (its message is in the chat
     * already) or one that failed and is held alone.
     */
    hasEarlierComposerSteerBlocker(sessionKey: string, deliveryId: string, inChat: readonly string[] = []): boolean {
      const row = db
        .prepare(
          `SELECT 1 AS blocked
             FROM session_input_queue current
             JOIN session_input_queue earlier
               ON earlier.session_key = current.session_key
              AND earlier.composer_item = 1
            WHERE current.delivery_id = ?
              AND current.session_key = ?
              AND (
                COALESCE(earlier.order_key, earlier.rowid) < COALESCE(current.order_key, current.rowid)
                OR (
                  COALESCE(earlier.order_key, earlier.rowid) = COALESCE(current.order_key, current.rowid)
                  AND earlier.rowid < current.rowid
                )
              )
              AND (
                earlier.item_kind = 'session-settings'
                OR earlier.steer_mode = 'defer'
                OR earlier.lease_owner IS NULL
              )
              AND NOT ${heldAloneSql("earlier")}
              AND earlier.delivery_id NOT IN (SELECT value FROM json_each(?))
            LIMIT 1`,
        )
        .get(deliveryId, sessionKey, JSON.stringify(inChat)) as { blocked?: number } | undefined;
      return row?.blocked === 1;
    },

    enqueueComposerMessage(params: {
      delivery: DeliverSessionInputParams;
      displayText?: string;
      attachments?: unknown[];
      steerMode: SessionInputSteerMode;
      modelOverrideAuthorized?: true;
      poolOverrideAuthorized?: true;
      ownerTurnAuthorized?: true;
      steerProvenance?: InputProvenance;
      operatorConnection?: true;
      primaryOperatorQueued?: true;
      gatewayClientScopes?: string[];
      gatewayClientDeviceId?: string;
      cardPressAccepted?: true;
      composerAuthor?: ComposerRowAuthor;
      now?: number;
      deliveryId?: string;
    }): {
      status: "queued" | "duplicate" | "processed" | "dropped";
      deliveryId: string;
      item?: QueuedSessionInput;
      state: ComposerQueueStateRow;
    } {
      const now = params.now ?? Date.now();
      const deliveryId = params.deliveryId ?? randomUUID();
      const runDispatchId = randomUUID();
      const payload: StoredSessionInputPayload = {
        version: 1,
        input: params.delivery.input,
        runDispatchId,
        ...(params.delivery.origin ? { origin: params.delivery.origin } : {}),
        ...(params.delivery.delivery ? { delivery: params.delivery.delivery } : {}),
        steerMode: params.steerMode,
        ...(params.modelOverrideAuthorized ? { modelOverrideAuthorized: true } : {}),
        ...(params.poolOverrideAuthorized ? { poolOverrideAuthorized: true } : {}),
        ...(params.ownerTurnAuthorized ? { ownerTurnAuthorized: true } : {}),
        ...(params.steerProvenance ? { steerProvenance: params.steerProvenance } : {}),
        ...(params.operatorConnection ? { operatorConnection: true as const } : {}),
        ...(params.operatorConnection && params.primaryOperatorQueued ? { primaryOperatorQueued: true as const } : {}),
        ...(params.operatorConnection && params.gatewayClientScopes?.length
          ? { gatewayClientScopes: [...params.gatewayClientScopes] }
          : {}),
        ...(params.operatorConnection && params.gatewayClientDeviceId?.trim()
          ? { gatewayClientDeviceId: params.gatewayClientDeviceId.trim() }
          : {}),
        ...(params.cardPressAccepted ? { cardPressAccepted: true as const } : {}),
        ...(params.composerAuthor ? { composerAuthor: params.composerAuthor } : {}),
      };
      const payloadJson = JSON.stringify(payload);
      const attachmentsJson = normalizeAttachmentsJson(params.attachments);

      db.exec("BEGIN IMMEDIATE");
      try {
        const receipt = findReceipt.get(params.delivery.sessionKey, params.delivery.idempotencyKey) as
          | ReceiptRow
          | undefined;
        if (receipt) {
          const state = readComposerQueueState(db, params.delivery.sessionKey);
          db.exec("COMMIT");
          return { status: receipt.outcome, deliveryId: receipt.delivery_id, state };
        }
        const existing = findQueued.get(params.delivery.sessionKey, params.delivery.idempotencyKey) as
          | QueueRow
          | undefined;
        if (existing) {
          const state = readComposerQueueState(db, params.delivery.sessionKey);
          db.exec("COMMIT");
          return { status: "duplicate", deliveryId: existing.delivery_id, item: fromRow(existing), state };
        }

        insertComposerRow.run(
          deliveryId,
          params.delivery.sessionKey,
          params.delivery.idempotencyKey,
          params.delivery.input.kind,
          payloadJson,
          now,
          now,
          now,
          "message",
          params.steerMode,
          params.displayText ?? null,
          attachmentsJson,
          null,
          null,
        );
        stampOrderKeyFromRowid.run(deliveryId);
        if (params.operatorConnection) {
          moveComposerRowsAhead(db, params.delivery.sessionKey, now);
        }
        // Enqueueing a new message lifts any user/error pause.
        bumpRevisionAndResumeStmt.run(params.delivery.sessionKey, now);
        const insertedRow = db
          .prepare("SELECT rowid, * FROM session_input_queue WHERE delivery_id = ?")
          .get(deliveryId) as QueueRow | undefined;
        if (!insertedRow) {
          throw new Error("Composer message enqueue completed without a queue row");
        }
        const state = readComposerQueueState(db, params.delivery.sessionKey);
        db.exec("COMMIT");
        return { status: "queued", deliveryId, item: fromRow(insertedRow), state };
      } catch (error) {
        rollback(db, error);
      }
    },

    upsertComposerSessionSettings(params: {
      sessionKey: string;
      idempotencyKey: string;
      patch: Record<string, unknown>;
      unsetFields?: readonly string[];
      /** Who queues it, judged by the gateway (`settingsAuthor`). */
      author: ComposerRowAuthor;
      nonMergeableDeliveryIds?: ReadonlySet<string>;
      now?: number;
      deliveryId?: string;
    }): {
      status: "queued" | "merged" | "removed" | "noop" | "duplicate" | "processed" | "dropped";
      deliveryId?: string;
      item?: QueuedSessionInput;
      state: ComposerQueueStateRow;
    } {
      const now = params.now ?? Date.now();
      const unsetSet = new Set((params.unsetFields ?? []).filter((f) => typeof f === "string" && f.trim().length > 0));
      db.exec("BEGIN IMMEDIATE");
      try {
        const receipt = findReceipt.get(params.sessionKey, params.idempotencyKey) as ReceiptRow | undefined;
        if (receipt) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { status: receipt.outcome, deliveryId: receipt.delivery_id, state };
        }
        const existingByKey = findQueued.get(params.sessionKey, params.idempotencyKey) as QueueRow | undefined;
        if (existingByKey) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return {
            status: "duplicate",
            deliveryId: existingByKey.delivery_id,
            item: fromRow(existingByKey),
            state,
          };
        }

        const tail = db
          .prepare(
            `SELECT rowid, *
               FROM session_input_queue
              WHERE session_key = ? AND composer_item = 1
              ORDER BY COALESCE(order_key, rowid) DESC, rowid DESC
              LIMIT 1`,
          )
          .get(params.sessionKey) as QueueRow | undefined;

        const tailIsMergeable =
          tail &&
          tail.item_kind === "session-settings" &&
          !(tail.lease_owner !== null && tail.lease_expires_at !== null && tail.lease_expires_at > now) &&
          !params.nonMergeableDeliveryIds?.has(tail.delivery_id) &&
          // A patch merges only into its own author's row: merging (or emptying) another's would change their row.
          sameComposerRowAuthor(
            (JSON.parse(tail.payload_json) as StoredSessionInputPayload).settingsAuthor,
            params.author,
          );

        if (tailIsMergeable && tail) {
          const existingPatch = parseOptionalJsonRecord(tail.patch_json) ?? {};
          const mergedPatch: Record<string, unknown> = { ...existingPatch };
          // Whether the cost was shown belongs to the change that set the switch, never to a later one.
          if (Object.hasOwn(params.patch, "fastMode") || unsetSet.has("fastMode")) {
            delete mergedPatch.fastModeCostShown;
          }
          for (const [k, v] of Object.entries(params.patch)) {
            if (v === undefined) {
              delete mergedPatch[k];
            } else {
              mergedPatch[k] = v;
            }
          }
          for (const key of unsetSet) {
            delete mergedPatch[key];
          }
          if (Object.keys(mergedPatch).length === 0) {
            upsertReceipt.run(tail.session_key, tail.idempotency_key, tail.delivery_id, "dropped", now);
            db.prepare("DELETE FROM session_input_queue WHERE delivery_id = ?").run(tail.delivery_id);
            bumpRevisionStmt.run(params.sessionKey, now);
            const state = readComposerQueueState(db, params.sessionKey);
            db.exec("COMMIT");
            return { status: "removed", deliveryId: tail.delivery_id, state };
          }
          const existingUnset = parseOptionalStringArray(tail.unset_fields_json) ?? [];
          const nextUnset = [...new Set([...existingUnset, ...unsetSet])].filter(
            (key) => !Object.prototype.hasOwnProperty.call(mergedPatch, key),
          );
          db.prepare(
            `UPDATE session_input_queue
                SET patch_json = ?, unset_fields_json = ?, updated_at = ?
              WHERE delivery_id = ?`,
          ).run(
            JSON.stringify(mergedPatch),
            nextUnset.length > 0 ? JSON.stringify(nextUnset) : null,
            now,
            tail.delivery_id,
          );
          bumpRevisionStmt.run(params.sessionKey, now);
          const updatedRow = db
            .prepare("SELECT rowid, * FROM session_input_queue WHERE delivery_id = ?")
            .get(tail.delivery_id) as QueueRow;
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { status: "merged", deliveryId: tail.delivery_id, item: fromRow(updatedRow), state };
        }

        const effectivePatch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(params.patch)) {
          if (v !== undefined && !unsetSet.has(k)) {
            effectivePatch[k] = v;
          }
        }
        if (Object.keys(effectivePatch).length === 0) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { status: "noop", state };
        }

        const deliveryId = params.deliveryId ?? randomUUID();
        const runDispatchId = randomUUID();
        const payload: StoredSessionInputPayload = {
          version: 1,
          input: { kind: "user", text: "" },
          runDispatchId,
          steerMode: "defer",
          settingsAuthor: params.author,
        };
        const unsetArr = [...unsetSet];
        insertComposerRow.run(
          deliveryId,
          params.sessionKey,
          params.idempotencyKey,
          "user",
          JSON.stringify(payload),
          now,
          now,
          now,
          "session-settings",
          "defer",
          null,
          null,
          JSON.stringify(effectivePatch),
          unsetArr.length > 0 ? JSON.stringify(unsetArr) : null,
        );
        stampOrderKeyFromRowid.run(deliveryId);
        bumpRevisionStmt.run(params.sessionKey, now);
        const insertedRow = db
          .prepare("SELECT rowid, * FROM session_input_queue WHERE delivery_id = ?")
          .get(deliveryId) as QueueRow;
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return { status: "queued", deliveryId, item: fromRow(insertedRow), state };
      } catch (error) {
        rollback(db, error);
      }
    },

    editComposerItem(params: {
      sessionKey: string;
      idempotencyKey: string;
      text: string;
      displayText?: string;
      /** The editing connection's steer stamp (`steerProvenance`); absent removes the row's. */
      steerProvenance?: InputProvenance;
      /** The editor is the operator's own connection (`operatorConnection`); without it any edit clears the row's. */
      operatorConnection?: true;
      primaryOperatorQueued?: true;
      gatewayClientScopes?: string[];
      gatewayClientDeviceId?: string;
      /** The editor would mint the row's pool stamp itself; without it any edit clears the stamp. */
      keepsPoolStamp?: true;
      /** The editor would mint the row's model stamp itself; without it any edit clears the stamp. */
      keepsModelStamp?: true;
      /** Who is editing, judged by the gateway from the connection (`composerRowEditableBy`). */
      editor: ComposerRowEditor;
      nonEditableDeliveryIds?: ReadonlySet<string>;
      now?: number;
    }):
      | { ok: true; item: QueuedSessionInput; state: ComposerQueueStateRow }
      | {
          ok: false;
          reason: "started" | "read" | "processed" | "dropped" | "missing" | "not_author" | "card_answer";
          state: ComposerQueueStateRow;
        } {
      const now = params.now ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const receipt = findReceipt.get(params.sessionKey, params.idempotencyKey) as ReceiptRow | undefined;
        if (receipt) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { ok: false, reason: receipt.outcome, state };
        }
        const queued = db
          .prepare(
            `SELECT rowid, * FROM session_input_queue
              WHERE session_key = ? AND idempotency_key = ? AND composer_item = 1`,
          )
          .get(params.sessionKey, params.idempotencyKey) as QueueRow | undefined;
        if (!queued) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { ok: false, reason: "missing", state };
        }
        const leased = queued.lease_owner !== null && queued.lease_expires_at !== null && queued.lease_expires_at > now;
        if (queued.item_kind !== "message" || leased || params.nonEditableDeliveryIds?.has(queued.delivery_id)) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { ok: false, reason: "started", state };
        }
        const payload = JSON.parse(queued.payload_json) as StoredSessionInputPayload;
        if (payload.input.kind !== "user") {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { ok: false, reason: "started", state };
        }
        if (!composerRowEditableBy(payload, params.editor)) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { ok: false, reason: "not_author", state };
        }
        if (carriesCardPress(payload)) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { ok: false, reason: "card_answer", state };
        }
        const nextDisplayText = params.displayText ?? params.text;
        // The new text is the editor's word: its steer stamp is the editing connection's, never the author's. Except
        // where the edit keeps another author's voice note: the transcript replaces the text before the steer
        // (`service.ts`), so those words are still the voice note's author's, and they carry no stamp.
        // The pool stamp stays only for an editor that would mint it (`keepsPoolStamp`, judged by the gateway with the
        // mint's own rule), and only with that editor's steer stamp. Anyone else's edit leaves the pool ask unstamped,
        // so the dispatch refuses it rather than applying it as the owner's pick.
        // The model stamp likewise stays only for an editor that would mint it (`keepsModelStamp`, the gateway's model
        // override rule), whoever's steer stamp the edit carries: without it the row's model ask runs unstamped and
        // its dispatch refuses the override.
        const {
          steerProvenance: authorsStamp,
          poolOverrideAuthorized: poolStamp,
          modelOverrideAuthorized: modelStamp,
          operatorConnection: _authorsConnection,
          primaryOperatorQueued: authorsPrimaryOperator,
          gatewayClientScopes: _authorsScopes,
          gatewayClientDeviceId: _authorsDeviceId,
          ...unstamped
        } = payload;
        const keepsAnotherAuthorsAudio = (payload.input.attachments?.length ?? 0) > 0 && authorsStamp === undefined;
        const keepsNonPrimaryContent =
          authorsPrimaryOperator !== true &&
          ((payload.input.attachments?.length ?? 0) > 0 ||
            (payload.input.composerAttachments?.length ?? 0) > 0 ||
            Boolean(payload.input.extraSystemPrompt));
        // An editor whose own rows state their provenance (an app) states it on the row it edits too, so an owner app's
        // edit of the operator's row runs as the app's words, not the operator's. A same-kind edit restates the same.
        const nextInputProvenance = params.editor.statedProvenance ?? payload.input.inputProvenance;
        const nextPayload: StoredSessionInputPayload = {
          ...unstamped,
          ...(modelStamp && params.keepsModelStamp ? { modelOverrideAuthorized: modelStamp } : {}),
          input: {
            ...payload.input,
            text: params.text,
            displayText: nextDisplayText,
            ...(nextInputProvenance ? { inputProvenance: nextInputProvenance } : {}),
          },
          ...(params.steerProvenance && nextInputProvenance === undefined && !keepsAnotherAuthorsAudio
            ? {
                steerProvenance: params.steerProvenance,
                ...(params.operatorConnection ? { operatorConnection: true as const } : {}),
                ...(params.operatorConnection && params.primaryOperatorQueued && !keepsNonPrimaryContent
                  ? { primaryOperatorQueued: true as const }
                  : {}),
                ...(params.operatorConnection && params.gatewayClientScopes?.length
                  ? { gatewayClientScopes: [...params.gatewayClientScopes] }
                  : {}),
                ...(params.operatorConnection && params.gatewayClientDeviceId?.trim()
                  ? { gatewayClientDeviceId: params.gatewayClientDeviceId.trim() }
                  : {}),
                ...(poolStamp && params.keepsPoolStamp ? { poolOverrideAuthorized: poolStamp } : {}),
              }
            : {}),
        };
        db.prepare(
          `UPDATE session_input_queue
              SET payload_json = ?, display_text = ?, delivery_issue = NULL, updated_at = ?
            WHERE delivery_id = ?`,
        ).run(JSON.stringify(nextPayload), nextDisplayText, now, queued.delivery_id);
        bumpRevisionStmt.run(params.sessionKey, now);
        const updated = db
          .prepare("SELECT rowid, * FROM session_input_queue WHERE delivery_id = ?")
          .get(queued.delivery_id) as QueueRow;
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return { ok: true, item: fromRow(updated), state };
      } catch (error) {
        rollback(db, error);
      }
    },

    removeComposerItem(params: {
      sessionKey: string;
      idempotencyKey: string;
      /** Who is removing, judged by the gateway from the connection (`composerRowTouchableBy`). */
      editor: ComposerRowEditor;
      now?: number;
    }):
      | {
          cancelled: true;
          deliveryId: string;
          removedKind: ComposerQueueItemKind;
          removedPatch?: Record<string, unknown>;
          state: ComposerQueueStateRow;
        }
      | {
          cancelled: false;
          deliveryId?: string;
          reason: "processed" | "dropped" | "missing" | "not_author";
          state: ComposerQueueStateRow;
        } {
      const now = params.now ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const receipt = findReceipt.get(params.sessionKey, params.idempotencyKey) as ReceiptRow | undefined;
        if (receipt) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { cancelled: false, deliveryId: receipt.delivery_id, reason: receipt.outcome, state };
        }
        const queued = db
          .prepare(
            `SELECT rowid, * FROM session_input_queue
              WHERE session_key = ? AND idempotency_key = ? AND composer_item = 1`,
          )
          .get(params.sessionKey, params.idempotencyKey) as QueueRow | undefined;
        if (!queued) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { cancelled: false, reason: "missing", state };
        }
        const removedKind: ComposerQueueItemKind =
          queued.item_kind === "session-settings" ? "session-settings" : "message";
        const queuedPayload = JSON.parse(queued.payload_json) as StoredSessionInputPayload;
        if (!composerRowTouchableBy({ itemKind: removedKind, payload: queuedPayload }, params.editor)) {
          const state = readComposerQueueState(db, params.sessionKey);
          db.exec("COMMIT");
          return { cancelled: false, deliveryId: queued.delivery_id, reason: "not_author", state };
        }
        const removedPatch =
          removedKind === "session-settings" ? parseOptionalJsonRecord(queued.patch_json) : undefined;
        upsertReceipt.run(queued.session_key, queued.idempotency_key, queued.delivery_id, "dropped", now);
        db.prepare("DELETE FROM session_input_queue WHERE delivery_id = ?").run(queued.delivery_id);
        bumpRevisionStmt.run(params.sessionKey, now);
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return {
          cancelled: true,
          deliveryId: queued.delivery_id,
          removedKind,
          ...(removedPatch ? { removedPatch } : {}),
          state,
        };
      } catch (error) {
        rollback(db, error);
      }
    },

    clearComposerQueue(params: {
      sessionKey: string;
      /** Who is clearing: only the rows it may touch are removed (`composerRowTouchableBy`). */
      editor: ComposerRowEditor;
      excludeDeliveryIds?: ReadonlySet<string>;
      now?: number;
    }): {
      removedCount: number;
      removedDeliveryIds: string[];
      /** Waiting rows left because they are someone else's: above zero, the clear was partial. */
      keptNotAuthorCount: number;
      state: ComposerQueueStateRow;
    } {
      const now = params.now ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const rows = db
          .prepare(
            `SELECT delivery_id, session_key, idempotency_key, lease_owner, lease_expires_at, payload_json
               FROM session_input_queue
              WHERE session_key = ?
                AND composer_item = 1
                AND item_kind = 'message'
              ORDER BY COALESCE(order_key, rowid) ASC, rowid ASC`,
          )
          .all(params.sessionKey) as Array<{
          delivery_id: string;
          session_key: string;
          idempotency_key: string;
          lease_owner: string | null;
          lease_expires_at: number | null;
          payload_json: string;
        }>;
        const deleteRow = db.prepare("DELETE FROM session_input_queue WHERE delivery_id = ?");
        const removedDeliveryIds: string[] = [];
        let keptNotAuthorCount = 0;
        for (const row of rows) {
          const leased = row.lease_owner !== null && row.lease_expires_at !== null && row.lease_expires_at > now;
          if (leased || params.excludeDeliveryIds?.has(row.delivery_id)) {
            continue;
          }
          const payload = JSON.parse(row.payload_json) as StoredSessionInputPayload;
          if (!composerRowTouchableBy({ itemKind: "message", payload }, params.editor)) {
            keptNotAuthorCount += 1;
            continue;
          }
          upsertReceipt.run(row.session_key, row.idempotency_key, row.delivery_id, "dropped", now);
          const deleted = deleteRow.run(row.delivery_id);
          if (Number(deleted.changes ?? 0) === 1) {
            removedDeliveryIds.push(row.delivery_id);
          }
        }
        if (removedDeliveryIds.length > 0) {
          bumpRevisionStmt.run(params.sessionKey, now);
        }
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return { removedCount: removedDeliveryIds.length, removedDeliveryIds, keptNotAuthorCount, state };
      } catch (error) {
        rollback(db, error);
      }
    },

    setComposerQueuePaused(params: {
      sessionKey: string;
      paused: boolean;
      pauseReason?: ComposerQueuePauseReason | null;
      /** When it goes on: leave the reason on a message that failed, so it stays held. */
      keepFailed?: boolean;
      now?: number;
    }): ComposerQueueStateRow {
      const now = params.now ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const reason = params.paused ? (params.pauseReason ?? "user") : null;
        setComposerPauseStmt.run(params.sessionKey, params.paused ? 1 : 0, reason, now);
        if (!params.paused) {
          if (!params.keepFailed) {
            // Keep tried rows at attempts >= 1 so `mayHaveRun` in `gateway.ts` still guards against replaying a turn
            // when the transcript cannot prove it absent, while clearing the claim limit and leaving untried rows at 0.
            db.prepare(
              `UPDATE session_input_queue
                  SET delivery_issue = NULL,
                      attempts = CASE WHEN attempts > 1 THEN 1 ELSE attempts END,
                      available_at = CASE WHEN available_at > ? THEN ? ELSE available_at END,
                      updated_at = ?
                WHERE session_key = ?
                  AND composer_item = 1
                  AND delivery_issue IS NOT NULL
                  AND (lease_owner IS NULL OR lease_expires_at <= ?)`,
            ).run(now, now, now, params.sessionKey, now);
          }
          moveComposerRowsAhead(db, params.sessionKey, now);
        }
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return state;
      } catch (error) {
        rollback(db, error);
      }
    },

    revertComposerRowsToPaused(params: {
      sessionKey: string;
      deliveryIds: readonly string[];
      pauseReason?: ComposerQueuePauseReason;
      now?: number;
    }): ComposerQueueStateRow {
      const now = params.now ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const releaseStmt = db.prepare(
          `UPDATE session_input_queue
              SET lease_owner = NULL,
                  lease_expires_at = NULL,
                  steer_reject_reason = NULL,
                  updated_at = ?
            WHERE delivery_id = ? AND session_key = ? AND composer_item = 1`,
        );
        for (const deliveryId of params.deliveryIds) {
          releaseStmt.run(now, deliveryId, params.sessionKey);
        }
        setComposerPauseStmt.run(params.sessionKey, 1, params.pauseReason ?? "user", now);
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return state;
      } catch (error) {
        rollback(db, error);
      }
    },

    reorderComposerQueue(params: {
      sessionKey: string;
      orderedIds: readonly string[];
      /** Who is reordering: rows it may not touch stay where they are, as barriers (`composerRowTouchableBy`). */
      editor: ComposerRowEditor;
      nonEditableDeliveryIds?: ReadonlySet<string>;
      now?: number;
    }): { ok: true; state: ComposerQueueStateRow } {
      const now = params.now ?? Date.now();
      const rank = new Map<string, number>();
      params.orderedIds.forEach((id, index) => {
        if (!rank.has(id)) {
          rank.set(id, index);
        }
      });
      db.exec("BEGIN IMMEDIATE");
      try {
        const rows = db
          .prepare(
            `SELECT rowid, delivery_id, idempotency_key, item_kind, order_key, lease_owner, lease_expires_at, payload_json
               FROM session_input_queue
              WHERE session_key = ? AND composer_item = 1
              ORDER BY COALESCE(order_key, rowid) ASC, rowid ASC`,
          )
          .all(params.sessionKey) as Array<{
          rowid: number;
          delivery_id: string;
          idempotency_key: string;
          item_kind: string;
          order_key: number | null;
          lease_owner: string | null;
          lease_expires_at: number | null;
          payload_json: string;
        }>;
        const isEditableRow = (row: (typeof rows)[number]): boolean => {
          if (row.item_kind !== "message") {
            return false;
          }
          const leased = row.lease_owner !== null && row.lease_expires_at !== null && row.lease_expires_at > now;
          if (leased || params.nonEditableDeliveryIds?.has(row.delivery_id)) {
            return false;
          }
          // Someone else's row is a barrier too: a caller's own rows never move past it.
          const payload = JSON.parse(row.payload_json) as StoredSessionInputPayload;
          return composerRowTouchableBy({ itemKind: "message", payload }, params.editor);
        };
        const updateOrderKey = db.prepare(
          `UPDATE session_input_queue SET order_key = ?, updated_at = ? WHERE delivery_id = ?`,
        );
        // Partition into contiguous editable segments separated by barriers
        // (session-settings, active/non-editable rows, or rows the caller may
        // not touch) so reordering never crosses a barrier.
        let segment: Array<(typeof rows)[number]> = [];
        const flushSegment = () => {
          if (segment.length > 1) {
            const keys = segment.map((row) => row.order_key ?? row.rowid).toSorted((a, b) => a - b);
            const sorted = segment
              .map((row, originalIndex) => ({
                row,
                rank: rank.get(row.idempotency_key) ?? Number.MAX_SAFE_INTEGER,
                originalIndex,
              }))
              .toSorted((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.originalIndex - b.originalIndex));
            for (let i = 0; i < sorted.length; i += 1) {
              updateOrderKey.run(keys[i], now, sorted[i].row.delivery_id);
            }
          }
          segment = [];
        };
        for (const row of rows) {
          if (isEditableRow(row)) {
            segment.push(row);
          } else {
            flushSegment();
          }
        }
        flushSegment();
        bumpRevisionStmt.run(params.sessionKey, now);
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return { ok: true, state };
      } catch (error) {
        rollback(db, error);
      }
    },

    updateComposerItemFields(params: {
      deliveryId: string;
      sessionKey: string;
      owner?: string;
      steerRejectReason?: string | null;
      deliveryIssue?: string | null;
      /** With `deliveryIssue`: the attached file is the problem. Every write of an issue sets or clears the mark. */
      attachmentAtFault?: boolean;
      payload?: StoredSessionInputPayload;
      displayText?: string | null;
      attachments?: unknown[] | null;
      steerMode?: SessionInputSteerMode;
      bumpRevision?: boolean;
      now?: number;
    }): boolean {
      const now = params.now ?? Date.now();
      const setClauses: string[] = ["updated_at = ?"];
      const values: Array<string | number | null> = [now];
      if (params.steerRejectReason !== undefined) {
        setClauses.push("steer_reject_reason = ?");
        values.push(params.steerRejectReason);
      }
      if (params.deliveryIssue !== undefined) {
        setClauses.push("delivery_issue = ?");
        values.push(params.deliveryIssue);
      }
      if (params.payload !== undefined || params.deliveryIssue !== undefined) {
        const payloadSql = params.payload !== undefined ? "?" : "payload_json";
        if (params.payload !== undefined) {
          values.push(JSON.stringify(params.payload));
        }
        if (params.deliveryIssue === undefined) {
          setClauses.push(`payload_json = ${payloadSql}`);
        } else if (params.deliveryIssue !== null && params.attachmentAtFault === true) {
          setClauses.push(`payload_json = json_set(${payloadSql}, '$.attachmentAtFault', json('true'))`);
        } else {
          setClauses.push(`payload_json = json_remove(${payloadSql}, '$.attachmentAtFault')`);
        }
      }
      if (params.displayText !== undefined) {
        setClauses.push("display_text = ?");
        values.push(params.displayText);
      }
      if (params.attachments !== undefined) {
        setClauses.push("attachments_json = ?");
        values.push(normalizeAttachmentsJson(params.attachments ?? undefined));
      }
      if (params.steerMode !== undefined) {
        setClauses.push("steer_mode = ?");
        values.push(params.steerMode);
      }
      const whereClause = params.owner ? "WHERE delivery_id = ? AND lease_owner = ?" : "WHERE delivery_id = ?";
      values.push(params.deliveryId);
      if (params.owner) {
        values.push(params.owner);
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = db.prepare(`UPDATE session_input_queue SET ${setClauses.join(", ")} ${whereClause}`).run(...values);
        const changed = Number(res.changes ?? 0) === 1;
        if (changed && params.bumpRevision !== false) {
          bumpRevisionStmt.run(params.sessionKey, now);
        }
        db.exec("COMMIT");
        return changed;
      } catch (error) {
        rollback(db, error);
      }
    },

    pruneReceipts(before: number): number {
      const result = db.prepare("DELETE FROM session_input_receipts WHERE completed_at < ?").run(before);
      return Number(result.changes ?? 0);
    },

    markWorkStarted(deliveryId: string, kind: AgentRunWorkKind): boolean {
      return markSessionInputWorkStarted(db, deliveryId, kind);
    },

    get(deliveryId: string): QueuedSessionInput | undefined {
      const row = db.prepare("SELECT * FROM session_input_queue WHERE delivery_id = ?").get(deliveryId) as
        | QueueRow
        | undefined;
      return row ? fromRow(row) : undefined;
    },

    latestDeliveredFromSender(sessionKey: string, sourceSessionKey: string): number | undefined {
      const row = findSenderWatermark.get(sessionKey, sourceSessionKey) as { latest_created_at: number } | undefined;
      return row?.latest_created_at;
    },

    /**
     * The earlier messages from `senderKey` queued before `deliveryId` that wait: not held, not leased, not a composer
     * row. The sender is read as `queuedMessageSenderKey` reads it; an unreadable row throws.
     */
    earlierWaitingFromSender(params: {
      deliveryId: string;
      senderKey: string;
      now: number;
    }): { count: number; oldestAtMs: number } | undefined {
      const rows = db
        .prepare(
          `SELECT earlier.created_at AS created_at, earlier.payload_json AS payload_json
             FROM session_input_queue current
             JOIN session_input_queue earlier ON earlier.session_key = current.session_key
            WHERE current.delivery_id = ?
              AND earlier.composer_item = 0
              AND NOT ${heldNonComposerSql("earlier")}
              AND (earlier.lease_owner IS NULL OR earlier.lease_expires_at <= ?)
              AND ${earlierOrderSql("earlier", "current")}`,
        )
        .all(params.deliveryId, params.now) as Array<{ created_at: number; payload_json: string }>;
      const sent = rows
        .filter(
          (row) =>
            queuedMessageSenderKey((JSON.parse(row.payload_json) as StoredSessionInputPayload).input) ===
            params.senderKey,
        )
        .map((row) => row.created_at);
      return sent.length > 0 ? { count: sent.length, oldestAtMs: Math.min(...sent) } : undefined;
    },

    hasCooldownWait(sessionKey: string, now: number = Date.now()): boolean {
      return readSessionCooldownWait(db, sessionKey, now)?.outage === false;
    },

    releaseCooldownWait(sessionKey: string, now: number = Date.now()): number {
      return releaseSessionCooldownWait(db, sessionKey, now);
    },

    clearCooldownWaitOnStop(sessionKey: string, now: number = Date.now()): ClearCooldownWaitOnStopResult {
      return clearSessionCooldownWaitOnStop(db, sessionKey, now);
    },

    /**
     * Clear the error on one failed message held alone so only that row runs again.
     * Caps `attempts` at 1 (`MIN(attempts, 1)`): gives a row at `claimAttemptLimit` room to run
     * while keeping `attempts > 0` for any row already tried so `mayHaveRun` stays armed.
     */
    retryComposerItem(params: { sessionKey: string; idempotencyKey: string; now?: number }): {
      retried: boolean;
      state: ComposerQueueStateRow;
    } {
      const now = params.now ?? Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        const current = readComposerQueueState(db, params.sessionKey);
        if (current.paused) {
          db.exec("COMMIT");
          return { retried: false, state: current };
        }
        const res = db
          .prepare(
            `UPDATE session_input_queue
                SET delivery_issue = NULL,
                    attempts = MIN(attempts, 1),
                    last_error = NULL,
                    available_at = CASE WHEN available_at > ? THEN ? ELSE available_at END,
                    updated_at = ?
              WHERE session_key = ?
                AND idempotency_key = ?
                AND (lease_owner IS NULL OR lease_expires_at <= ?)
                AND ${heldAloneSql("session_input_queue")}`,
          )
          .run(now, now, now, params.sessionKey, params.idempotencyKey, now);
        const retried = Number(res.changes ?? 0) === 1;
        if (retried) {
          bumpRevisionStmt.run(params.sessionKey, now);
        }
        const state = readComposerQueueState(db, params.sessionKey);
        db.exec("COMMIT");
        return { retried, state };
      } catch (error) {
        rollback(db, error);
      }
    },

    /**
     * Hold a terminally failed Inbox reply/answer row in place (`composer_item = 0`,
     * `delivery_issue` set, claim released) so words and files are never lost and
     * nothing behind it is blocked.
     */
    holdInboxItem(params: {
      deliveryId: string;
      owner: string;
      deliveryIssue: string;
      attachmentAtFault?: boolean;
      retryAt?: number;
      now?: number;
    }): boolean {
      const now = params.now ?? Date.now();
      const r = params.retryAt ?? null;
      const payloadExpr =
        params.attachmentAtFault === true
          ? "json_set(payload_json, '$.attachmentAtFault', json('true'))"
          : "json_remove(payload_json, '$.attachmentAtFault')";
      const res = db
        .prepare(
          `UPDATE session_input_queue
              SET delivery_issue = ?,
                  cooldown_until = NULL,
                  available_at = COALESCE(?, available_at),
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  attempts = CASE WHEN ? IS NULL THEN MAX(attempts, ?) ELSE attempts END,
                  payload_json = ${payloadExpr},
                  updated_at = ?
            WHERE delivery_id = ?
              AND lease_owner = ?
              AND composer_item = 0`,
        )
        .run(params.deliveryIssue, r, r, HELD_INBOX_ROLLBACK_ATTEMPTS, now, params.deliveryId, params.owner);
      return Number(res.changes ?? 0) === 1;
    },

    claimPendingGiveUp(owner: string, now: number, leaseMs: number, limit: number): QueuedSessionInput[] {
      const sql = `SELECT * FROM session_input_queue WHERE composer_item = 0 AND COALESCE(delivery_issue, '') <> '' AND NOT ${heldInboxRowSql("session_input_queue")} AND available_at <= ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?) ORDER BY rowid LIMIT ?`;
      const claim = db.prepare(
        `UPDATE session_input_queue SET lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE delivery_id = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
      );
      return (db.prepare(sql).all(now, now, limit) as QueueRow[])
        .filter((r) => Number(claim.run(owner, now + leaseMs, now, r.delivery_id, now).changes ?? 0) === 1)
        .map((r) => fromRow({ ...r, lease_owner: owner, lease_expires_at: now + leaseMs }));
    },

    listHeldInboxItems(options?: {
      requestIds?: readonly string[];
      now?: number;
      heldOnly?: boolean;
      includeAllHoldable?: boolean;
    }): QueuedSessionInput[] {
      return listHeldOrWaitingInboxRows(db, options);
    },

    /**
     * Retry a held Inbox reply/answer (minting a fresh `runDispatchId` and
     * capping `attempts` at `MIN(attempts, 1)` while preserving `created_at` so
     * `mayHaveRun` stays armed and an earlier delivery can never be repeated),
     * or pull forward a waiting outage/cooldown row ("Run now").
     */
    retryHeldInboxItem(params: { requestId: string; idempotencyKey?: string; deliveryId?: string; now?: number }):
      | {
          retried: true;
          previousState: "held" | "waiting";
          deliveryId: string;
          sessionKey: string;
          idempotencyKey: string;
          runDispatchId: string;
          kind: "reply" | "answer";
        }
      | { retried: false } {
      const now = params.now ?? Date.now();
      const requestId = params.requestId.trim();
      if (!requestId) {
        return { retried: false };
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const candidates = listHeldOrWaitingInboxRows(db, { requestIds: [requestId], now });
        const matched = params.deliveryId?.trim()
          ? candidates.find((row) => row.deliveryId === params.deliveryId!.trim())
          : params.idempotencyKey?.trim()
            ? candidates.find((row) => row.idempotencyKey === params.idempotencyKey!.trim())
            : (candidates.find(isHeldInboxRow) ?? candidates[0]);
        if (!matched) {
          db.exec("COMMIT");
          return { retried: false };
        }
        const leased =
          matched.leaseOwner !== undefined && matched.leaseExpiresAt !== undefined && matched.leaseExpiresAt > now;
        const target = inboxHoldTargetOf(matched.payload.input);
        if (leased || !target || target.requestId !== requestId) {
          db.exec("COMMIT");
          return { retried: false };
        }
        if (isHeldInboxRow(matched)) {
          const runDispatchId = randomUUID();
          const res = db
            .prepare(
              `UPDATE session_input_queue
                  SET delivery_issue = NULL,
                      last_error = NULL,
                      cooldown_until = NULL,
                      attempts = MIN(attempts, 1),
                      available_at = CASE WHEN available_at > ? THEN ? ELSE available_at END,
                      payload_json = json_remove(json_set(payload_json, '$.runDispatchId', ?), '$.attachmentAtFault'),
                      updated_at = ?
                WHERE delivery_id = ?
                  AND composer_item = 0
                  AND (lease_owner IS NULL OR lease_expires_at <= ?)`,
            )
            .run(now, now, runDispatchId, now, matched.deliveryId, now);
          db.exec("COMMIT");
          if (Number(res.changes ?? 0) !== 1) {
            return { retried: false };
          }
          return {
            retried: true,
            previousState: "held",
            deliveryId: matched.deliveryId,
            sessionKey: matched.sessionKey,
            idempotencyKey: matched.idempotencyKey,
            runDispatchId,
            kind: target.kind,
          };
        }
        const runDispatchId = resolveSessionInputRunDispatchId(matched);
        const res = db
          .prepare(
            `UPDATE session_input_queue
                SET cooldown_until = NULL,
                    available_at = ?,
                    updated_at = ?
              WHERE delivery_id = ?
                AND composer_item = 0
                AND (lease_owner IS NULL OR lease_expires_at <= ?)`,
          )
          .run(now, now, matched.deliveryId, now);
        db.exec("COMMIT");
        if (Number(res.changes ?? 0) !== 1) {
          return { retried: false };
        }
        return {
          retried: true,
          previousState: "waiting",
          deliveryId: matched.deliveryId,
          sessionKey: matched.sessionKey,
          idempotencyKey: matched.idempotencyKey,
          runDispatchId,
          kind: target.kind,
        };
      } catch (error) {
        rollback(db, error);
      }
    },

    countQueued(sessionKey?: string): number {
      const row = sessionKey
        ? (db
            .prepare(
              `SELECT COUNT(*) AS count FROM session_input_queue WHERE session_key = ? AND NOT ${heldNonComposerSql("session_input_queue")}`,
            )
            .get(sessionKey) as {
            count: number;
          })
        : (db
            .prepare(
              `SELECT COUNT(*) AS count FROM session_input_queue WHERE NOT ${heldNonComposerSql("session_input_queue")}`,
            )
            .get() as {
            count: number;
          });
      return row.count;
    },
  };
}
