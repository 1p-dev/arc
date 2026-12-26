/**
 * The share rows and their rosters in 1p.db.
 *
 * Tables come from the one migration owner (`player-one-db/share-schema.ts`);
 * nothing here creates or alters one. Reads are synchronous point lookups;
 * every write goes through `runPlayerOneDbWrite` (the write slot), and a write
 * that changes more than one row runs in one `BEGIN IMMEDIATE`. The roster
 * number moves only inside a write that changes the roster.
 *
 * A share is never named by its wire id alone (finding 1): `getShare` answers
 * exactly one row or refuses `share_conflict`, and the member route resolves a
 * wire id together with the signer's key (`resolveShareForSigner`).
 */

import type { DatabaseSync } from "node:sqlite";
import { db, type Row } from "../a2a/store/rows.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import { dropOperatorJoinInTransaction } from "./operator-join.js";
import { findShareRosterMemberByKey, insertRosterRowInTransaction, type NewRosterRow } from "./store-roster.js";
import { rowToShare, type ShareRecord, type ShareRosterMember } from "./store-rows.js";
import type { ShareKind, ShareMemberVerb, ShareRole, ShareState } from "./types.js";

export type { ShareRecord } from "./store-rows.js";

function shares(rows: Row[]): ShareRecord[] {
  return rows.map(rowToShare).filter((share): share is ShareRecord => share !== null);
}

export function getShareByLocalId(localId: string): ShareRecord | null {
  const row = db().prepare("SELECT * FROM shares WHERE local_id = ?").get(localId) as Row | undefined;
  return row ? rowToShare(row) : null;
}

/** Every row carrying a wire id: at most one per owner key. */
export function listSharesByWireId(shareId: string): ShareRecord[] {
  return shares(db().prepare("SELECT * FROM shares WHERE share_id = ? ORDER BY created_at").all(shareId) as Row[]);
}

/** The row this instance holds for an owner key and a wire id, in any role or state. */
export function findShareByOwnerAndWireId(ownerKeyId: string, shareId: string): ShareRecord | null {
  const row = db().prepare("SELECT * FROM shares WHERE owner_key_id = ? AND share_id = ?").get(ownerKeyId, shareId) as
    | Row
    | undefined;
  return row ? rowToShare(row) : null;
}

export type ShareLookup =
  | { ok: true; share: ShareRecord }
  | { ok: false; code: "share_not_found" | "share_conflict"; message: string };

/** The one row a wire id names here, or a refusal: two rows under different owner keys are a conflict (finding 1). */
export function getShare(shareId: string): ShareLookup {
  const rows = listSharesByWireId(shareId);
  if (rows.length === 0) {
    return { ok: false, code: "share_not_found", message: "No share with that id here." };
  }
  if (rows.length > 1) {
    return { ok: false, code: "share_conflict", message: "Two shares here carry that id." };
  }
  return { ok: true, share: rows[0] };
}

/**
 * The row a signed member request is for: among the rows carrying the wire
 * id, the one whose owner (for a `roster` to a member row) or roster holds the
 * signer's key. A signer on two rows is refused; so is a signer on none.
 */
export function resolveShareForSigner(params: {
  shareId: string;
  signerKeyId: string;
  verb: ShareMemberVerb;
}): { share: ShareRecord; sender: ShareRosterMember | null } | null {
  const matches: Array<{ share: ShareRecord; sender: ShareRosterMember | null }> = [];
  for (const share of listSharesByWireId(params.shareId)) {
    const sender = findShareRosterMemberByKey(share.localId, params.signerKeyId);
    if (sender && !sender.isSelf) {
      matches.push({ share, sender });
      continue;
    }
    // A joiner in `asked` holds no roster yet: only its owner's roster verb may reach it.
    if (
      params.verb === "roster" &&
      share.role === "member" &&
      share.ownerKeyId === params.signerKeyId &&
      (share.state === "asked" || share.state === "active")
    ) {
      matches.push({ share, sender: null });
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/** Files shares bound to a chat or asked from it (U9: the other kinds have their own readers). */
export function listSharesForSession(sessionKey: string): ShareRecord[] {
  return shares(
    db()
      .prepare(
        `SELECT * FROM shares
          WHERE kind = 'files' AND (local_session_key = ? OR asked_from_session_key = ?)
          ORDER BY created_at`,
      )
      .all(sessionKey, sessionKey) as Row[],
  );
}

/** Every share, newest first, optionally of one kind: the admin page's list. */
export function listShares(filter: { kind?: ShareKind } = {}): ShareRecord[] {
  const rows = filter.kind
    ? db().prepare("SELECT * FROM shares WHERE kind = ? ORDER BY created_at DESC").all(filter.kind)
    : db().prepare("SELECT * FROM shares ORDER BY created_at DESC").all();
  return shares(rows as Row[]);
}

/** The owner row whose current link digest this is, any kind; the link reader filters to `files`. */
export function findShareByLinkDigest(linkDigest: string): ShareRecord | null {
  const row = db().prepare("SELECT * FROM shares WHERE link_digest = ?").get(linkDigest) as Row | undefined;
  return row ? rowToShare(row) : null;
}

/** A new `shares` row, as the service mints it. */
export type NewShareRow = {
  localId: string;
  shareId: string;
  kind: ShareKind;
  role: ShareRole;
  state: ShareState;
  name: string;
  localSessionKey: string | null;
  askedFromSessionKey: string | null;
  agentId: string;
  linkDigest: string | null;
  expiresAt: number | null;
  selfParticipantId: string | null;
  ownerParticipantId: string | null;
  ownerKeyId: string;
  ownerPublicKey: string;
  ownerAddress: string;
  claimedSender: string | null;
  requestId: string | null;
  now: number;
};

/** Insert a share row inside the caller's own `BEGIN IMMEDIATE` (fold's arms use this with their satellites). */
export function insertShareRowInTransaction(database: DatabaseSync, row: NewShareRow): void {
  database
    .prepare(
      `INSERT INTO shares
         (local_id, share_id, kind, role, state, name, local_session_key, asked_from_session_key, agent_id,
          link_digest, expires_at, self_participant_id, owner_participant_id, owner_key_id, owner_public_key,
          owner_address, claimed_sender, request_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.localId,
      row.shareId,
      row.kind,
      row.role,
      row.state,
      row.name,
      row.localSessionKey,
      row.askedFromSessionKey,
      row.agentId,
      row.linkDigest,
      row.expiresAt,
      row.selfParticipantId,
      row.ownerParticipantId,
      row.ownerKeyId,
      row.ownerPublicKey,
      row.ownerAddress,
      row.claimedSender,
      row.requestId,
      row.now,
      row.now,
    );
}

/** Run `work` in one `BEGIN IMMEDIATE` on the write slot; the lock is its first act, as the slot requires. */
export function runShareTransaction<T>(work: (database: DatabaseSync) => T): Promise<T> {
  return runPlayerOneDbWrite(() => {
    const database = db();
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = work(database);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  });
}

export async function insertShare(row: NewShareRow, roster: readonly NewRosterRow[] = []): Promise<void> {
  await runShareTransaction((database) => {
    insertShareRowInTransaction(database, row);
    for (const member of roster) {
      insertRosterRowInTransaction(database, row.localId, member);
    }
  });
}

/** The share columns a caller may change; the roster number and rev are not among them. */
export type SharePatch = Partial<{
  state: ShareState;
  name: string;
  localSessionKey: string | null;
  askedFromSessionKey: string | null;
  agentId: string;
  linkDigest: string | null;
  linkGeneration: number;
  linkRotatedAt: number | null;
  expiresAt: number | null;
  selfParticipantId: string | null;
  ownerParticipantId: string | null;
  ownerAddress: string;
  claimedSender: string | null;
  requestId: string | null;
  showPresence: boolean;
  requestBellAt: number | null;
  leaveAttempts: number;
  leaveNextAt: number | null;
  leaveSettledAt: number | null;
  endedAt: number | null;
}>;

const SHARE_PATCH_COLUMNS: Readonly<Record<keyof SharePatch, string>> = {
  state: "state",
  name: "name",
  localSessionKey: "local_session_key",
  askedFromSessionKey: "asked_from_session_key",
  agentId: "agent_id",
  linkDigest: "link_digest",
  linkGeneration: "link_generation",
  linkRotatedAt: "link_rotated_at",
  expiresAt: "expires_at",
  selfParticipantId: "self_participant_id",
  ownerParticipantId: "owner_participant_id",
  ownerAddress: "owner_address",
  claimedSender: "claimed_sender",
  requestId: "request_id",
  showPresence: "show_presence",
  requestBellAt: "request_bell_at",
  leaveAttempts: "leave_attempts",
  leaveNextAt: "leave_next_at",
  leaveSettledAt: "leave_settled_at",
  endedAt: "ended_at",
};

/**
 * Apply a patch inside the caller's transaction; bumps `rev`. A share that is refused, left, removed, ended or expired
 * keeps no operator's join (`operator-join.ts`). Answers whether the row exists.
 */
export function updateShareInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  patch: SharePatch,
  now: number,
): boolean {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(patch) as Array<[keyof SharePatch, SharePatch[keyof SharePatch]]>) {
    const column = SHARE_PATCH_COLUMNS[key];
    if (!column || value === undefined) {
      continue;
    }
    sets.push(`${column} = ?`);
    values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  const result = database
    .prepare(`UPDATE shares SET ${[...sets, "rev = rev + 1", "updated_at = ?"].join(", ")} WHERE local_id = ?`)
    .run(...values, now, shareLocalId);
  if (patch.state !== undefined && patch.state !== "asked" && patch.state !== "active") {
    dropOperatorJoinInTransaction(database, shareLocalId);
  }
  return Number(result.changes ?? 0) === 1;
}

export async function updateShare(shareLocalId: string, patch: SharePatch, now: number): Promise<ShareRecord | null> {
  await runPlayerOneDbWrite(() => updateShareInTransaction(db(), shareLocalId, patch, now));
  return getShareByLocalId(shareLocalId);
}

/**
 * Claim the share's join bell for now, unless it rang within the quiet period
 * (finding 19). One conditional update, so asks racing each other ring once.
 */
export async function claimShareRequestBell(shareLocalId: string, now: number, quietMs: number): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE shares SET request_bell_at = ?, updated_at = ?
          WHERE local_id = ? AND (request_bell_at IS NULL OR request_bell_at <= ?)`,
      )
      .run(now, now, shareLocalId, now - quietMs),
  );
  return Number(result.changes ?? 0) === 1;
}
