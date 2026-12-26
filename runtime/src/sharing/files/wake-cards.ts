/**
 * The `share_chat_wake` rows (private-repo/1p/plans/shared-documents/ D9, D27; findings 8,
 * 11 and 25): per chat, share and sender, whether that sender's arrivals may
 * wake the chat (Always), and the wake card's count of what waits. The sender
 * `*` stands for anyone in that share, and its row also carries the one join
 * wake. Sends that wait are counted from `share_sends.waiting`, so a row holds
 * only the words.
 *
 * Always is per share (finding 11): anyone-Always on one share never covers a
 * member of another share in the same chat, and removing a member clears its
 * Always for that share only.
 */

import { db, type Row } from "../../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { dropOperatorJoinInTransaction, readOperatorJoin } from "../operator-join.js";
import { runShareTransaction } from "../store.js";

/** The sender key that stands for anyone in a share. */
export const SHARE_WAKE_ANYONE = "*";

/** The bell for one sender's card in one chat, keyed by when the card appeared (L11). */
export function shareWakeBellKey(sessionKey: string, senderKey: string, since: number): string {
  return `share-wake:${sessionKey}:${senderKey}:${since}`;
}

export type ShareWakeRow = {
  sessionKey: string;
  shareLocalId: string;
  senderKey: string;
  always: boolean;
  alwaysSetAt: number | null;
  alwaysSetBy: "operator" | "decision" | null;
  joinWakeOnce: boolean;
  waitingMessages: number;
  waitingBytes: number;
  waitingSince: number | null;
  lastArrivalAt: number | null;
  senderLabel: string | null;
  bellSince: number | null;
};

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rowToWake(row: Row): ShareWakeRow {
  const by = row.always_set_by;
  return {
    sessionKey: String(row.local_session_key),
    shareLocalId: String(row.share_local_id),
    senderKey: String(row.sender_instance_key),
    always: Number(row.always) === 1,
    alwaysSetAt: numberOrNull(row.always_set_at),
    alwaysSetBy: by === "operator" || by === "decision" ? by : null,
    joinWakeOnce: Number(row.join_wake_once) === 1,
    waitingMessages: Number(row.waiting_messages ?? 0),
    waitingBytes: Number(row.waiting_bytes ?? 0),
    waitingSince: numberOrNull(row.waiting_since),
    lastArrivalAt: numberOrNull(row.last_arrival_at),
    senderLabel: typeof row.sender_label === "string" ? row.sender_label : null,
    bellSince: numberOrNull(row.bell_since),
  };
}

export function listShareWakeRows(sessionKey: string): ShareWakeRow[] {
  return (
    db()
      .prepare("SELECT * FROM share_chat_wake WHERE local_session_key = ? ORDER BY share_local_id, sender_instance_key")
      .all(sessionKey) as Row[]
  ).map(rowToWake);
}

export function getShareWakeRow(sessionKey: string, shareLocalId: string, senderKey: string): ShareWakeRow | null {
  const row = db()
    .prepare(
      "SELECT * FROM share_chat_wake WHERE local_session_key = ? AND share_local_id = ? AND sender_instance_key = ?",
    )
    .get(sessionKey, shareLocalId, senderKey) as Row | undefined;
  return row ? rowToWake(row) : null;
}

/** Does this sender's arrival in this share wake this chat? Its own row or anyone's, in this share only. */
export function readShareAlways(sessionKey: string, shareLocalId: string, senderKey: string): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM share_chat_wake
        WHERE local_session_key = ? AND share_local_id = ? AND always = 1 AND sender_instance_key IN (?, ?)`,
    )
    .get(sessionKey, shareLocalId, senderKey, SHARE_WAKE_ANYONE);
  return Boolean(row);
}

/** Make the row if it is not there yet; the caller's UPDATE then sets what it means. */
function ensureWakeRow(sessionKey: string, shareLocalId: string, senderKey: string, now: number): void {
  db()
    .prepare(
      `INSERT INTO share_chat_wake (local_session_key, share_local_id, sender_instance_key, updated_at)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(sessionKey, shareLocalId, senderKey, now);
}

/**
 * One arrival on the card. Answers whether the card for this sender just
 * appeared (it had nothing waiting), which is when the bell rings once (L11).
 */
export async function recordShareArrival(params: {
  sessionKey: string;
  shareLocalId: string;
  senderKey: string;
  senderLabel: string;
  kind: "message" | "send";
  bytes: number;
  now: number;
}): Promise<{ cardAppeared: boolean }> {
  return await runPlayerOneDbWrite(() => {
    const before = getShareWakeRow(params.sessionKey, params.shareLocalId, params.senderKey);
    ensureWakeRow(params.sessionKey, params.shareLocalId, params.senderKey, params.now);
    db()
      .prepare(
        `UPDATE share_chat_wake
            SET waiting_messages = waiting_messages + ?, waiting_bytes = waiting_bytes + ?,
                waiting_since = COALESCE(waiting_since, ?), last_arrival_at = ?, sender_label = ?,
                bell_since = COALESCE(bell_since, ?), updated_at = ?
          WHERE local_session_key = ? AND share_local_id = ? AND sender_instance_key = ?`,
      )
      .run(
        params.kind === "message" ? 1 : 0,
        Math.max(0, Math.floor(params.bytes)),
        params.now,
        params.now,
        params.senderLabel,
        params.now,
        params.now,
        params.sessionKey,
        params.shareLocalId,
        params.senderKey,
      );
    return { cardAppeared: !before || before.bellSince === null };
  });
}

/**
 * A turn started: everything that arrived before it is taken in, but what waits from the senders in `except`, which
 * the turn has not been told of. Answers the rows cleared.
 */
export async function clearShareWakeCards(
  sessionKey: string,
  before: number,
  now: number,
  except: readonly string[] = [],
): Promise<number> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_chat_wake
            SET waiting_messages = 0, waiting_bytes = 0, waiting_since = NULL, bell_since = NULL, updated_at = ?
          WHERE local_session_key = ? AND waiting_since IS NOT NULL AND COALESCE(last_arrival_at, 0) <= ?
            AND sender_instance_key NOT IN (${except.map(() => "?").join(", ")})`,
      )
      .run(now, sessionKey, before, ...except),
  );
  return Number(result.changes ?? 0);
}

export type HeldShareWakeBell = { sessionKey: string; senderKey: string; bellSince: number };

/**
 * A member is gone from a share, or the share closed: what waited from that
 * member (or from anyone, when no sender is named) in that share clears in
 * every chat, and the bells those cards held are answered so the caller takes
 * them down (the second live journey, F5). Always and the join wake are not
 * touched here; Always has its own clear.
 *
 * A bell's key names the chat, the sender and when its card appeared, not the
 * share, because the card is per chat and sender across the chat's shares; two
 * shares' rows can hold one bell. A bell that a live share's row in the same
 * chat still holds is not answered, so it stays up for that card (the Opus
 * review of the live fixes, R2).
 */
export async function clearShareWakeRowsOf(params: {
  shareLocalId: string;
  senderKey?: string;
  now: number;
}): Promise<HeldShareWakeBell[]> {
  const scope =
    params.senderKey === undefined ? "share_local_id = ?" : "share_local_id = ? AND sender_instance_key = ?";
  const args = params.senderKey === undefined ? [params.shareLocalId] : [params.shareLocalId, params.senderKey];
  return await runPlayerOneDbWrite(() => {
    const held = (
      db()
        .prepare(
          `SELECT local_session_key, sender_instance_key, bell_since FROM share_chat_wake
            WHERE ${scope} AND bell_since IS NOT NULL`,
        )
        .all(...args) as Row[]
    ).map((row) => ({
      sessionKey: String(row.local_session_key),
      senderKey: String(row.sender_instance_key),
      bellSince: Number(row.bell_since),
    }));
    db()
      .prepare(
        `UPDATE share_chat_wake
            SET waiting_messages = 0, waiting_bytes = 0, waiting_since = NULL, bell_since = NULL, updated_at = ?
          WHERE ${scope} AND (waiting_since IS NOT NULL OR bell_since IS NOT NULL)`,
      )
      .run(params.now, ...args);
    const stillHeld = db().prepare(
      `SELECT 1 FROM share_chat_wake w JOIN shares s ON s.local_id = w.share_local_id
        WHERE w.local_session_key = ? AND w.sender_instance_key = ? AND w.bell_since = ? AND s.state = 'active'
        LIMIT 1`,
    );
    return held.filter((bell) => !stillHeld.get(bell.sessionKey, bell.senderKey, bell.bellSince));
  });
}

/** Always on for one sender (or anyone) in one share of one chat. */
export async function setShareAlwaysRow(params: {
  sessionKey: string;
  shareLocalId: string;
  senderKey: string;
  by: "operator" | "decision";
  now: number;
}): Promise<void> {
  await runPlayerOneDbWrite(() => {
    ensureWakeRow(params.sessionKey, params.shareLocalId, params.senderKey, params.now);
    db()
      .prepare(
        `UPDATE share_chat_wake SET always = 1, always_set_at = ?, always_set_by = ?, updated_at = ?
          WHERE local_session_key = ? AND share_local_id = ? AND sender_instance_key = ?`,
      )
      .run(params.now, params.by, params.now, params.sessionKey, params.shareLocalId, params.senderKey);
  });
}

/** Always off for one sender (or anyone) in one share of one chat; answers whether it was on. */
export async function clearShareAlwaysRow(params: {
  sessionKey: string;
  shareLocalId: string;
  senderKey: string;
  now: number;
}): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_chat_wake SET always = 0, always_set_at = NULL, always_set_by = NULL, updated_at = ?
          WHERE local_session_key = ? AND share_local_id = ? AND sender_instance_key = ? AND always = 1`,
      )
      .run(params.now, params.sessionKey, params.shareLocalId, params.senderKey),
  );
  return Number(result.changes ?? 0) > 0;
}

/** A member left one share: its Always there goes, in every chat; other shares keep theirs (finding 11). */
export async function clearShareAlwaysForSender(shareLocalId: string, senderKey: string, now: number): Promise<number> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_chat_wake SET always = 0, always_set_at = NULL, always_set_by = NULL, updated_at = ?
          WHERE share_local_id = ? AND sender_instance_key = ? AND always = 1`,
      )
      .run(now, shareLocalId, senderKey),
  );
  return Number(result.changes ?? 0);
}

/** A chat went to Trash: none of its Always rows stands (finding 25). */
export async function clearShareAlwaysForChat(sessionKey: string, now: number): Promise<number> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_chat_wake SET always = 0, always_set_at = NULL, always_set_by = NULL, updated_at = ?
          WHERE local_session_key = ? AND always = 1`,
      )
      .run(now, sessionKey),
  );
  return Number(result.changes ?? 0);
}

/** This instance joined: the first settled join send wakes the chat once (U8). */
export async function armShareJoinWakeRow(sessionKey: string, shareLocalId: string, now: number): Promise<void> {
  await runPlayerOneDbWrite(() => {
    ensureWakeRow(sessionKey, shareLocalId, SHARE_WAKE_ANYONE, now);
    db()
      .prepare(
        `UPDATE share_chat_wake SET join_wake_once = 1, updated_at = ?
          WHERE local_session_key = ? AND share_local_id = ? AND sender_instance_key = ?`,
      )
      .run(now, sessionKey, shareLocalId, SHARE_WAKE_ANYONE);
  });
}

/**
 * Take the join wake if it is still armed, and with it, in one transaction, the operator's join it may follow
 * (`operator-join.ts`): answers exactly once, and null after that.
 */
export async function takeShareJoinWake(
  sessionKey: string,
  shareLocalId: string,
  now: number,
): Promise<{ operatorJoinId: string | null } | null> {
  return await runShareTransaction((database) => {
    const result = database
      .prepare(
        `UPDATE share_chat_wake SET join_wake_once = 0, updated_at = ?
          WHERE local_session_key = ? AND share_local_id = ? AND sender_instance_key = ? AND join_wake_once = 1`,
      )
      .run(now, sessionKey, shareLocalId, SHARE_WAKE_ANYONE);
    if (Number(result.changes ?? 0) !== 1) {
      return null;
    }
    const operatorJoinId = readOperatorJoin(shareLocalId, now, database);
    dropOperatorJoinInTransaction(database, shareLocalId);
    return { operatorJoinId };
  });
}

/** A share ended: none of its Always rows stands, in any chat. */
export async function clearShareAlwaysForShare(shareLocalId: string, now: number): Promise<number> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_chat_wake SET always = 0, always_set_at = NULL, always_set_by = NULL, updated_at = ?
          WHERE share_local_id = ? AND always = 1`,
      )
      .run(now, shareLocalId),
  );
  return Number(result.changes ?? 0);
}
