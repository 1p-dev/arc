/**
 * A share's roster rows and its roster number (`share_roster`, `shares.roster_*`).
 *
 * The roster number moves only here, inside the write that changes the roster,
 * and a signed body is stored only for the number the row already holds.
 */

import type { DatabaseSync } from "node:sqlite";
import { db, type Row } from "../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import { rowToRosterMember, type ShareRosterMember } from "./store-rows.js";
import type { ShareAgentFacts, ShareProfile } from "./types.js";

export function listShareRoster(shareLocalId: string): ShareRosterMember[] {
  return (
    db()
      .prepare("SELECT * FROM share_roster WHERE share_local_id = ? ORDER BY is_owner DESC, joined_at, participant_id")
      .all(shareLocalId) as Row[]
  ).map(rowToRosterMember);
}

export function getShareRosterMember(shareLocalId: string, participantId: string): ShareRosterMember | null {
  const row = db()
    .prepare("SELECT * FROM share_roster WHERE share_local_id = ? AND participant_id = ?")
    .get(shareLocalId, participantId) as Row | undefined;
  return row ? rowToRosterMember(row) : null;
}

export function findShareRosterMemberByKey(shareLocalId: string, keyId: string): ShareRosterMember | null {
  const row = db()
    .prepare("SELECT * FROM share_roster WHERE share_local_id = ? AND key_id = ?")
    .get(shareLocalId, keyId) as Row | undefined;
  return row ? rowToRosterMember(row) : null;
}

/** A new roster row, as approval or a received roster writes it. */
export type NewRosterRow = {
  participantId: string;
  keyId: string;
  publicKey: string;
  address: string;
  profile: ShareProfile;
  agent: ShareAgentFacts;
  isOwner: boolean;
  isSelf: boolean;
  joinedAt: number;
};

export function insertRosterRowInTransaction(database: DatabaseSync, shareLocalId: string, row: NewRosterRow): void {
  database
    .prepare(
      `INSERT INTO share_roster
         (share_local_id, participant_id, key_id, public_key, address, profile_json, agent_json, is_owner, is_self, joined_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      shareLocalId,
      row.participantId,
      row.keyId,
      row.publicKey,
      row.address,
      JSON.stringify(row.profile),
      JSON.stringify(row.agent),
      row.isOwner ? 1 : 0,
      row.isSelf ? 1 : 0,
      row.joinedAt,
    );
}

/** Bump a share's roster number inside the write that changed its roster; answers the new number. */
export function bumpRosterNumberInTransaction(database: DatabaseSync, shareLocalId: string, now: number): number {
  database
    .prepare("UPDATE shares SET roster_number = roster_number + 1, rev = rev + 1, updated_at = ? WHERE local_id = ?")
    .run(now, shareLocalId);
  const row = database.prepare("SELECT roster_number FROM shares WHERE local_id = ?").get(shareLocalId) as
    | { roster_number: number }
    | undefined;
  return Number(row?.roster_number ?? 0);
}

/** Store the signed roster body for a number this share already holds; a stale number writes nothing. */
export async function storeSignedRoster(
  shareLocalId: string,
  signed: { number: number; body: string; signature: string },
  now: number,
): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE shares SET roster_json = ?, roster_signature = ?, updated_at = ?
          WHERE local_id = ? AND roster_number = ?`,
      )
      .run(signed.body, signed.signature, now, shareLocalId, signed.number),
  );
  return Number(result.changes ?? 0) === 1;
}

/** Owner side: a member acked roster `number` (an older ack never moves it back). */
export async function markRosterAcked(shareLocalId: string, participantId: string, number: number): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_roster
            SET acked_roster_number = MAX(acked_roster_number, ?), push_attempts = 0,
                next_push_at = CASE WHEN ? >= (SELECT roster_number FROM shares WHERE local_id = ?) THEN NULL ELSE next_push_at END
          WHERE share_local_id = ? AND participant_id = ?`,
      )
      .run(number, number, shareLocalId, shareLocalId, participantId),
  );
}

/** Owner side: a push missed; the next is due at `nextAt` (findings 3 and 20). */
export async function markRosterPushMissed(shareLocalId: string, participantId: string, nextAt: number): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_roster SET push_attempts = push_attempts + 1, next_push_at = ?
          WHERE share_local_id = ? AND participant_id = ?`,
      )
      .run(nextAt, shareLocalId, participantId),
  );
}

/**
 * Owner side: an owed push to a closed share is given up (security code review
 * S2): nothing more is sent to that member, whatever it acked.
 */
export async function clearRosterPushOwed(shareLocalId: string, participantId: string): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE share_roster SET next_push_at = NULL WHERE share_local_id = ? AND participant_id = ?")
      .run(shareLocalId, participantId),
  );
}

/**
 * Owner side: a member still on the roster asked again, so it is owed its first roster once more, now. With no roster
 * acked, the push carries the welcome a member still `asked` needs (`deliveries.ts`), and is owed at any number.
 */
export function markFirstRosterDueAgainInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  participantId: string,
  now: number,
): void {
  database
    .prepare(
      `UPDATE share_roster SET acked_roster_number = 0, next_push_at = ?
        WHERE share_local_id = ? AND participant_id = ? AND is_self = 0`,
    )
    .run(now, shareLocalId, participantId);
}

/** Owner side: a push is owed now (a roster change, a newcomer approved). */
export function markRosterPushDueInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  participantId: string | null,
  now: number,
): void {
  if (participantId) {
    database
      .prepare(
        "UPDATE share_roster SET next_push_at = ? WHERE share_local_id = ? AND participant_id = ? AND is_self = 0",
      )
      .run(now, shareLocalId, participantId);
    return;
  }
  database
    .prepare("UPDATE share_roster SET next_push_at = ? WHERE share_local_id = ? AND is_self = 0")
    .run(now, shareLocalId);
}

/** Owner side: every push due by `now` on a live owner share, oldest first. */
export function listOwedRosterPushes(now: number): ShareRosterMember[] {
  return (
    db()
      .prepare(
        `SELECT r.* FROM share_roster r JOIN shares s ON s.local_id = r.share_local_id
          WHERE s.role = 'owner' AND r.is_self = 0 AND r.next_push_at IS NOT NULL AND r.next_push_at <= ?
            AND r.acked_roster_number < s.roster_number
          ORDER BY r.next_push_at`,
      )
      .all(now) as Row[]
  ).map(rowToRosterMember);
}

/** Member side: the roster the owner signed, at its own number. */
export function setReceivedRosterInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  signed: { number: number; body: string; signature: string },
  now: number,
): void {
  database
    .prepare(
      `UPDATE shares SET roster_number = ?, roster_json = ?, roster_signature = ?, rev = rev + 1, updated_at = ?
        WHERE local_id = ?`,
    )
    .run(signed.number, signed.body, signed.signature, now, shareLocalId);
}

/**
 * Member side: the roster rows become the signed list. A continuing member
 * keeps its presence, last activity and face; a member no longer listed is
 * deleted. Answers who joined and who left, for the notices and the hooks.
 */
export function replaceRosterRowsInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  members: readonly NewRosterRow[],
): { joined: string[]; gone: ShareRosterMember[] } {
  const held = new Map(
    (database.prepare("SELECT * FROM share_roster WHERE share_local_id = ?").all(shareLocalId) as Row[])
      .map(rowToRosterMember)
      .map((member) => [member.participantId, member]),
  );
  const listed = new Set(members.map((member) => member.participantId));
  const gone: ShareRosterMember[] = [];
  for (const [participantId, member] of held) {
    if (!listed.has(participantId)) {
      database
        .prepare("DELETE FROM share_roster WHERE share_local_id = ? AND participant_id = ?")
        .run(shareLocalId, participantId);
      gone.push(member);
    }
  }
  const joined: string[] = [];
  for (const member of members) {
    if (held.has(member.participantId)) {
      database
        .prepare(
          `UPDATE share_roster SET public_key = ?, address = ?, profile_json = ?, agent_json = ?, is_owner = ?, is_self = ?
            WHERE share_local_id = ? AND participant_id = ?`,
        )
        .run(
          member.publicKey,
          member.address,
          JSON.stringify(member.profile),
          JSON.stringify(member.agent),
          member.isOwner ? 1 : 0,
          member.isSelf ? 1 : 0,
          shareLocalId,
          member.participantId,
        );
    } else {
      insertRosterRowInTransaction(database, shareLocalId, member);
      joined.push(member.participantId);
    }
  }
  return { joined, gone };
}

/** A member's presence, after coalescing (finding 8). */
export async function setRosterPresence(
  shareLocalId: string,
  participantId: string,
  turn: "running" | "idle",
  at: number,
): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_roster SET presence_turn = ?, presence_at = ?, last_active_at = MAX(COALESCE(last_active_at, 0), ?)
          WHERE share_local_id = ? AND participant_id = ?`,
      )
      .run(turn, at, at, shareLocalId, participantId),
  );
}

/** A member's face, once fetched after approval (finding 14, D25). */
export async function setRosterAvatarKey(
  shareLocalId: string,
  participantId: string,
  avatarKey: string | null,
): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE share_roster SET avatar_key = ? WHERE share_local_id = ? AND participant_id = ?")
      .run(avatarKey, shareLocalId, participantId),
  );
}

/** Owner side: take one member off the roster, inside the write that bumps the number. */
export function deleteRosterRowInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  participantId: string,
): void {
  database
    .prepare("DELETE FROM share_roster WHERE share_local_id = ? AND participant_id = ?")
    .run(shareLocalId, participantId);
}
