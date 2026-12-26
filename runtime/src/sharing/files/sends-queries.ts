/**
 * The aggregate reads over `share_sends` the arrival path, fetch and the sync
 * check ask (lanes/files-and-wake.md L7, L9, L14, L16; findings 7 and 10).
 * Read-only; the rows and their writes are `sharing/sends.ts`.
 */

import { db, type Row } from "../../a2a/store/rows.js";
import { rowToShareSend, type ShareSendRecord } from "../sends.js";

function one(row: unknown): ShareSendRecord | null {
  return row ? rowToShareSend(row as Row) : null;
}

/** The last send this instance made of a document (a fetch answers only its bytes, finding 7). */
export function lastSentSend(shareLocalId: string, filename: string): ShareSendRecord | null {
  return one(
    db()
      .prepare(
        `SELECT * FROM share_sends
          WHERE share_local_id = ? AND filename = ? AND direction = 'sent' AND reason <> 'fetch'
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(shareLocalId, filename),
  );
}

/** The newest send of a document from one member that landed here. */
export function latestArrivedFrom(
  shareLocalId: string,
  senderParticipantId: string,
  filename: string,
): ShareSendRecord | null {
  return one(
    db()
      .prepare(
        `SELECT * FROM share_sends
          WHERE share_local_id = ? AND sender_participant_id = ? AND filename = ? AND direction = 'received'
            AND state = 'arrived'
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(shareLocalId, senderParticipantId, filename),
  );
}

/** Whether the owner's join send has landed here: a join wake held behind a turn waits for it (U8). */
export function hasArrivedJoinSend(shareLocalId: string, ownerParticipantId: string): boolean {
  return Boolean(
    db()
      .prepare(
        `SELECT 1 FROM share_sends
          WHERE share_local_id = ? AND sender_participant_id = ? AND direction = 'received' AND reason = 'join'
            AND state = 'arrived'
          LIMIT 1`,
      )
      .get(shareLocalId, ownerParticipantId),
  );
}

/** A landed incoming file of this hash, for a diff against the bytes a send was built on (L14). */
export function findLandedSendWithHash(shareLocalId: string, filename: string, sha256: string): ShareSendRecord | null {
  return one(
    db()
      .prepare(
        `SELECT * FROM share_sends
          WHERE share_local_id = ? AND filename = ? AND sha256 = ? AND direction = 'received'
            AND state = 'arrived' AND incoming_path IS NOT NULL
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(shareLocalId, filename, sha256),
  );
}

/**
 * The newest send of a document with this hash that arrived here from a member,
 * other than `exceptSendId`, whether or not its file is still kept: a copy that
 * equals it was taken in (L7), and a later send built on it is built on a send
 * this side received (the third live journey, O6).
 */
export function findReceivedSendWithHash(
  shareLocalId: string,
  filename: string,
  sha256: string,
  exceptSendId = "",
): ShareSendRecord | null {
  return one(
    db()
      .prepare(
        `SELECT * FROM share_sends
          WHERE share_local_id = ? AND filename = ? AND sha256 = ? AND direction = 'received'
            AND state = 'arrived' AND send_id <> ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(shareLocalId, filename, sha256, exceptSendId),
  );
}

/** Any send of a document with this hash, made or received here: what a built-on hash names (L7). */
export function findSendWithHash(shareLocalId: string, filename: string, sha256: string): ShareSendRecord | null {
  return one(
    db()
      .prepare(
        `SELECT * FROM share_sends WHERE share_local_id = ? AND filename = ? AND sha256 = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(shareLocalId, filename, sha256),
  );
}

const HOLDING = `direction = 'received' AND (state IN ('announced', 'fetching') OR (state = 'arrived' AND incoming_path IS NOT NULL))`;

/** Bytes a share's incoming tree holds or is about to hold (finding 10). */
export function shareIncomingBytes(shareLocalId: string): number {
  const row = db()
    .prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS total FROM share_sends WHERE share_local_id = ? AND ${HOLDING}`)
    .get(shareLocalId) as Row | undefined;
  return Number(row?.total ?? 0);
}

/** The same across every share on this instance (finding 10). */
export function instanceIncomingBytes(): number {
  const row = db().prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS total FROM share_sends WHERE ${HOLDING}`).get() as
    | Row
    | undefined;
  return Number(row?.total ?? 0);
}

/** Sets from one member still on their way here: at most four at once (D2). */
export function openInboundSends(shareLocalId: string, senderParticipantId: string): number {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS open FROM share_sends
        WHERE share_local_id = ? AND sender_participant_id = ? AND direction = 'received'
          AND state IN ('announced', 'fetching')`,
    )
    .get(shareLocalId, senderParticipantId) as Row | undefined;
  return Number(row?.open ?? 0);
}

/** Entries written for one member's sends of one document that no turn has seen yet (L16). */
export function unseenEntriesFor(shareLocalId: string, senderParticipantId: string, filename: string): number {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS unseen FROM share_sends
        WHERE share_local_id = ? AND sender_participant_id = ? AND filename = ? AND direction = 'received'
          AND waiting = 1 AND entry_written = 1`,
    )
    .get(shareLocalId, senderParticipantId, filename) as Row | undefined;
  return Number(row?.unseen ?? 0);
}

/** Landed sends of live shares that wait with no entry written, oldest first: what a restart may owe the chat. */
export function unwrittenArrivals(): ShareSendRecord[] {
  const rows = db()
    .prepare(
      `SELECT s.* FROM share_sends s JOIN shares h ON h.local_id = s.share_local_id
        WHERE s.direction = 'received' AND s.state = 'arrived' AND s.waiting = 1 AND s.entry_written = 0
          AND s.incoming_path IS NOT NULL AND h.state = 'active'
        ORDER BY s.created_at, s.rowid`,
    )
    .all() as Row[];
  return rows.map(rowToShareSend).filter((send): send is ShareSendRecord => send !== null);
}

/** Received sends waiting for a turn, per sender and document, in these shares. */
export function waitingSendCounts(
  shareLocalIds: readonly string[],
): Array<{ shareLocalId: string; senderParticipantId: string; filename: string; count: number; since: number }> {
  if (shareLocalIds.length === 0) {
    return [];
  }
  const marks = shareLocalIds.map(() => "?").join(", ");
  const rows = db()
    .prepare(
      `SELECT share_local_id, sender_participant_id, filename, COUNT(*) AS count, MIN(created_at) AS since
         FROM share_sends
        WHERE waiting = 1 AND direction = 'received' AND share_local_id IN (${marks})
        GROUP BY share_local_id, sender_participant_id, filename
        ORDER BY since`,
    )
    .all(...shareLocalIds) as Row[];
  return rows.map((row) => ({
    shareLocalId: String(row.share_local_id),
    senderParticipantId: String(row.sender_participant_id),
    filename: String(row.filename),
    count: Number(row.count),
    since: Number(row.since),
  }));
}

/**
 * Older landed sends of a document from one member that a turn has seen, other
 * than the newest: their incoming folders may go (L9). Never an unseen one.
 */
export function supersededIncoming(
  shareLocalId: string,
  senderParticipantId: string,
  filename: string,
  newestSendId: string,
): ShareSendRecord[] {
  const rows = db()
    .prepare(
      `SELECT * FROM share_sends
        WHERE share_local_id = ? AND sender_participant_id = ? AND filename = ? AND direction = 'received'
          AND state = 'arrived' AND incoming_path IS NOT NULL AND waiting = 0 AND send_id <> ?`,
    )
    .all(shareLocalId, senderParticipantId, filename, newestSendId) as Row[];
  return rows.map(rowToShareSend).filter((send): send is ShareSendRecord => send !== null);
}

/** Received sets still in flight, for a restart's reconcile. */
export function inFlightReceivedSends(): ShareSendRecord[] {
  const rows = db()
    .prepare("SELECT * FROM share_sends WHERE direction = 'received' AND state IN ('announced', 'fetching')")
    .all() as Row[];
  return rows.map(rowToShareSend).filter((send): send is ShareSendRecord => send !== null);
}

/**
 * Whether this instance made a join send of this document to this member: a
 * join offers each document once per member, so a join run again after a
 * restart offers only what it had not (the Opus review of the live fixes, R6).
 */
export function hasJoinSendTo(shareLocalId: string, filename: string, participantId: string): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM share_sends s, json_each(s.recipients_json) r
        WHERE s.share_local_id = ? AND s.filename = ? AND s.direction = 'sent' AND s.reason = 'join'
          AND json_extract(r.value, '$.participantId') = ?
        LIMIT 1`,
    )
    .get(shareLocalId, filename, participantId);
  return Boolean(row);
}

/**
 * The received send a set carries, by the set id this side accepted: a live
 * one (announced, fetching or arrived), the first announced. A refused or
 * failed send lets go of its set id, and one that kept it from before never
 * answers here, so a second announcement of a held set under another send id
 * cannot stand in for the send the set belongs to (the Opus review of the live
 * fixes, R4).
 */
export function receivedSendBySet(shareLocalId: string, setId: string): ShareSendRecord | null {
  return one(
    db()
      .prepare(
        `SELECT * FROM share_sends
          WHERE share_local_id = ? AND set_id = ? AND direction = 'received'
            AND state IN ('announced', 'fetching', 'arrived')
          ORDER BY created_at, rowid LIMIT 1`,
      )
      .get(shareLocalId, setId),
  );
}

/** A send of one document by its id, made or received here, whoever sent it (a `builtOn` a tool names, L7). */
export function findSendOfDocument(shareLocalId: string, filename: string, sendId: string): ShareSendRecord | null {
  return one(
    db()
      .prepare(
        "SELECT * FROM share_sends WHERE share_local_id = ? AND filename = ? AND send_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(shareLocalId, filename, sendId),
  );
}
