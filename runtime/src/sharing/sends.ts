/**
 * The sends of a share (`share_sends`, private-repo/1p/plans/shared-documents/ ruling 9 and
 * lanes/files-and-wake.md L6, L9, L16): every send this instance made and every
 * send a member announced to it, which together are the sends list. There are
 * no versions and no kept bytes: a row is what was said about a send, its
 * hashes and where it stands; the bytes live in the outbox only while their
 * transfer does, and in the receiving agent's incoming folder once they land.
 *
 * Reads are synchronous point lookups; every write goes through
 * `runPlayerOneDbWrite`. A received send is keyed by (share, sender, send id),
 * and the same key announced again with another hash is refused
 * `send_conflict` with the first row unchanged.
 */

import { db, type Row } from "../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import { parseSendDetails, type ShareSendDetails } from "./send-details.js";
import type { ShareWireRefusal } from "./types.js";

export const SHARE_SEND_STATES = [
  "sent",
  "fetched",
  "announced",
  "fetching",
  "arrived",
  "failed",
  "expired",
  "refused",
] as const;
export type ShareSendState = (typeof SHARE_SEND_STATES)[number];
export type ShareSendDirection = "sent" | "received";
export type ShareSendRowReason = "send" | "fetch" | "join";

/** What the member that announced a send was answered: a verdict, or why the send was refused once its row stood. */
export const SHARE_ANNOUNCE_ANSWERS = [
  "taken_up",
  "waiting",
  "name_taken",
  "invalid_offer",
] as const satisfies readonly ("taken_up" | "waiting" | ShareWireRefusal)[];
export type ShareAnnounceAnswer = (typeof SHARE_ANNOUNCE_ANSWERS)[number];

/** A recipient of a send this instance made, and where its set stands. */
export type ShareSendRecipient = { participantId: string; setId: string | null; outcome: string };

export type ShareSendRecord = {
  shareLocalId: string;
  sendId: string;
  senderParticipantId: string;
  direction: ShareSendDirection;
  filename: string;
  note: string;
  details: ShareSendDetails | null;
  sha256: string;
  builtOnSha256: string | null;
  size: number;
  mediaType: string | null;
  reason: ShareSendRowReason;
  requesterParticipantId: string | null;
  recipients: ShareSendRecipient[] | null;
  setId: string | null;
  incomingPath: string | null;
  state: ShareSendState;
  stateReason: string | null;
  waiting: boolean;
  entryWritten: boolean;
  createdAt: number;
  updatedAt: number;
};

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readJson(value: unknown): unknown {
  if (typeof value !== "string") {
    return null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function readRecipients(value: unknown): ShareSendRecipient[] | null {
  const parsed = readJson(value);
  if (!Array.isArray(parsed)) {
    return null;
  }
  return parsed.flatMap((entry: unknown) => {
    const raw = entry as Record<string, unknown> | null;
    return typeof raw?.participantId === "string"
      ? [{ participantId: raw.participantId, setId: text(raw.setId), outcome: text(raw.outcome) ?? "unknown" }]
      : [];
  });
}

/** A row this build cannot read (an unknown state or direction) reads as no row (the `rowToGrant` rule). */
export function rowToShareSend(row: Row): ShareSendRecord | null {
  const state = row.state;
  const direction = row.direction;
  const reason = row.reason;
  if (
    typeof state !== "string" ||
    !(SHARE_SEND_STATES as readonly string[]).includes(state) ||
    (direction !== "sent" && direction !== "received") ||
    (reason !== "send" && reason !== "fetch" && reason !== "join")
  ) {
    return null;
  }
  return {
    shareLocalId: String(row.share_local_id),
    sendId: String(row.send_id),
    senderParticipantId: String(row.sender_participant_id),
    direction,
    filename: String(row.filename),
    note: typeof row.note === "string" ? row.note : "",
    details: parseSendDetails(readJson(row.details_json)),
    sha256: String(row.sha256),
    builtOnSha256: text(row.built_on_sha256),
    size: Number(row.size_bytes),
    mediaType: text(row.media_type),
    reason,
    requesterParticipantId: text(row.requester_participant_id),
    recipients: readRecipients(row.recipients_json),
    setId: text(row.set_id),
    incomingPath: text(row.incoming_path),
    state: state as ShareSendState,
    stateReason: text(row.state_reason),
    waiting: Number(row.waiting) === 1,
    entryWritten: Number(row.entry_written) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function sends(rows: Row[]): ShareSendRecord[] {
  return rows.map(rowToShareSend).filter((send): send is ShareSendRecord => send !== null);
}

export function getShareSend(
  shareLocalId: string,
  senderParticipantId: string,
  sendId: string,
): ShareSendRecord | null {
  const row = db()
    .prepare("SELECT * FROM share_sends WHERE share_local_id = ? AND sender_participant_id = ? AND send_id = ?")
    .get(shareLocalId, senderParticipantId, sendId) as Row | undefined;
  return row ? rowToShareSend(row) : null;
}

/** A share's sends, newest first, optionally of one document. */
export function listShareSendRows(shareLocalId: string, filename?: string, limit = 200): ShareSendRecord[] {
  const rows = filename
    ? db()
        .prepare(
          "SELECT * FROM share_sends WHERE share_local_id = ? AND filename = ? ORDER BY created_at DESC, send_id LIMIT ?",
        )
        .all(shareLocalId, filename, limit)
    : db()
        .prepare("SELECT * FROM share_sends WHERE share_local_id = ? ORDER BY created_at DESC, send_id LIMIT ?")
        .all(shareLocalId, limit);
  return sends(rows as Row[]);
}

export type NewShareSend = {
  shareLocalId: string;
  sendId: string;
  senderParticipantId: string;
  direction: ShareSendDirection;
  filename: string;
  note: string;
  details: ShareSendDetails | null;
  sha256: string;
  builtOnSha256: string | null;
  size: number;
  mediaType: string | null;
  reason: ShareSendRowReason;
  requesterParticipantId?: string | null;
  recipients?: ShareSendRecipient[] | null;
  setId?: string | null;
  state: ShareSendState;
  now: number;
};

function insertStatement(send: NewShareSend): void {
  db()
    .prepare(
      `INSERT INTO share_sends
         (share_local_id, send_id, sender_participant_id, direction, filename, note, details_json, sha256,
          built_on_sha256, size_bytes, media_type, reason, requester_participant_id, recipients_json, set_id,
          state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      send.shareLocalId,
      send.sendId,
      send.senderParticipantId,
      send.direction,
      send.filename,
      send.note,
      send.details ? JSON.stringify(send.details) : null,
      send.sha256,
      send.builtOnSha256,
      send.size,
      send.mediaType,
      send.reason,
      send.requesterParticipantId ?? null,
      send.recipients ? JSON.stringify(send.recipients) : null,
      send.setId ?? null,
      send.state,
      send.now,
      send.now,
    );
}

/** A send this instance made (or answered a fetch with). A send id is never reused. */
export async function insertSentSend(send: Omit<NewShareSend, "direction">): Promise<void> {
  await runPlayerOneDbWrite(() => insertStatement({ ...send, direction: "sent" }));
}

/**
 * A send a member announced. The same key again with the same hash is the same
 * send (a retried announce); with another hash it is `send_conflict`.
 */
export async function insertReceivedSend(
  send: Omit<NewShareSend, "direction">,
): Promise<{ ok: true; inserted: boolean; send: ShareSendRecord } | { ok: false; code: "send_conflict" }> {
  return await runPlayerOneDbWrite(() => {
    const held = getShareSend(send.shareLocalId, send.senderParticipantId, send.sendId);
    if (held) {
      return held.direction === "received" && held.sha256 === send.sha256 && held.filename === send.filename
        ? { ok: true as const, inserted: false, send: held }
        : { ok: false as const, code: "send_conflict" as const };
    }
    insertStatement({ ...send, direction: "received" });
    const inserted = getShareSend(send.shareLocalId, send.senderParticipantId, send.sendId);
    if (!inserted) {
      throw new Error("share send row not readable after insert");
    }
    return { ok: true as const, inserted: true, send: inserted };
  });
}

/**
 * What the first announcement of this very send (the same hash and name) was answered. Null for a send not announced
 * before, one still being answered, and a row from before the answer was recorded.
 */
export function readAnnounceAnswer(send: {
  shareLocalId: string;
  senderParticipantId: string;
  sendId: string;
  sha256: string;
  filename: string;
}): ShareAnnounceAnswer | null {
  const row = db()
    .prepare(
      `SELECT announce_answer FROM share_sends
        WHERE share_local_id = ? AND sender_participant_id = ? AND send_id = ? AND direction = 'received'
          AND sha256 = ? AND filename = ?`,
    )
    .get(send.shareLocalId, send.senderParticipantId, send.sendId, send.sha256, send.filename) as Row | undefined;
  return SHARE_ANNOUNCE_ANSWERS.find((answer) => answer === row?.announce_answer) ?? null;
}

export type ShareSendPatch = {
  state?: ShareSendState;
  stateReason?: string | null;
  setId?: string | null;
  incomingPath?: string | null;
  waiting?: boolean;
  entryWritten?: boolean;
  recipients?: ShareSendRecipient[];
  details?: ShareSendDetails;
  announceAnswer?: ShareAnnounceAnswer;
};

/** Move one send's row; answers whether a row changed. */
export async function updateShareSend(
  key: { shareLocalId: string; senderParticipantId: string; sendId: string },
  patch: ShareSendPatch,
  now: number,
): Promise<boolean> {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  const put = (column: string, value: string | number | null) => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  if (patch.state !== undefined) {
    put("state", patch.state);
  }
  if (patch.stateReason !== undefined) {
    put("state_reason", patch.stateReason);
  }
  if (patch.setId !== undefined) {
    put("set_id", patch.setId);
  }
  if (patch.incomingPath !== undefined) {
    put("incoming_path", patch.incomingPath);
  }
  if (patch.waiting !== undefined) {
    put("waiting", patch.waiting ? 1 : 0);
  }
  if (patch.entryWritten !== undefined) {
    put("entry_written", patch.entryWritten ? 1 : 0);
  }
  if (patch.recipients !== undefined) {
    put("recipients_json", JSON.stringify(patch.recipients));
  }
  if (patch.details !== undefined) {
    put("details_json", JSON.stringify(patch.details));
  }
  if (patch.announceAnswer !== undefined) {
    put("announce_answer", patch.announceAnswer);
  }
  if (sets.length === 0) {
    return false;
  }
  put("updated_at", now);
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_sends SET ${sets.join(", ")}
          WHERE share_local_id = ? AND sender_participant_id = ? AND send_id = ?`,
      )
      .run(...values, key.shareLocalId, key.senderParticipantId, key.sendId),
  );
  return Number(result.changes ?? 0) === 1;
}

/**
 * A turn has seen what was waiting in these shares: clear `waiting` on every
 * received row of them created at or before `before`, but those the turn has not been told of (`except`, by send id).
 * Answers the rows cleared.
 */
export async function markShareSendsSeen(
  shareLocalIds: readonly string[],
  before: number,
  now: number,
  except: readonly string[] = [],
): Promise<number> {
  if (shareLocalIds.length === 0) {
    return 0;
  }
  const marks = shareLocalIds.map(() => "?").join(", ");
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_sends SET waiting = 0, updated_at = ?
          WHERE waiting = 1 AND direction = 'received' AND created_at <= ? AND share_local_id IN (${marks})
            AND send_id NOT IN (${except.map(() => "?").join(", ")})`,
      )
      .run(now, before, ...shareLocalIds, ...except),
  );
  return Number(result.changes ?? 0);
}
