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
