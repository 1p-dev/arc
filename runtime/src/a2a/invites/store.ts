/**
 * Chat invites: the rows behind "invite to this chat".
 *
 * A chat invite is a share of kind `chat` (planning/shared-documents D13, the
 * fold): the `shares` row holds the hosted chat (`local_session_key`), the
 * link's digest and generation, the expiry and whether it was ended, and
 * `share_rooms` holds the publication a joiner's grant must be for and the use
 * count. One responsibility here: which hosted chat an invite token opens, for
 * which publication, and whether it still may. Nothing here creates or alters a
 * table (`../../player-one-db/share-kinds-schema.ts`).
 *
 * THE TOKEN IS NEVER HERE. The share row holds its SHA-256 digest and the
 * lookup is by digest, the same rule and the same mechanism an open link's
 * token and a visitor's conversation id follow (`../open/server-secret.ts`).
 * The token is derived from the instance link secret and the share's
 * generation (`sharing/link.ts`), so only a person's own connection ever sees
 * it again.
 */

import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { insertShareRowInTransaction, runShareTransaction } from "../../sharing/store.js";
import type { A2aShareOwner } from "../open/share-owner.js";
import { db, optionalNumber, optionalText, type Row } from "../store/rows.js";

export type A2aChatInvite = {
  /** The chat share's id (`shares.share_id`, equal to its local id: the kind is owner-only). */
  inviteId: string;
  /** SHA-256 hex of the token. Never the token, and never shown to anybody. */
  tokenDigest: string;
  /** The hosted chat a join lands in. */
  localSessionKey: string;
  /** The publication a joiner's grant must be for. */
  publicationId: string;
  /** Absent is unlimited within the expiry. */
  maxUses?: number;
  uses: number;
  /** When the share was ended: the invite's revocation. */
  revokedAtMs?: number;
  expiresAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
};

/**
 * Where an invite stands, derived from the row at the moment it is asked.
 *
 * Derived rather than stored because two of the four are a matter of the clock
 * and the count, and a stored state would be one more thing to keep in step.
 */
export type A2aChatInviteState = "live" | "revoked" | "expired" | "used_up";

export function a2aChatInviteState(invite: A2aChatInvite, now: number): A2aChatInviteState {
  if (invite.revokedAtMs !== undefined) {
    return "revoked";
  }
  if (invite.expiresAtMs <= now) {
    return "expired";
  }
  if (invite.maxUses !== undefined && invite.uses >= invite.maxUses) {
    return "used_up";
  }
  return "live";
}

/** The room with the share columns it reads, aliased to the invite's names. */
const SELECT_ROOM = `SELECT s.share_id AS invite_id, s.link_digest AS token_digest, s.local_session_key AS local_session_key,
                            s.state AS share_state, s.ended_at AS ended_at, s.expires_at AS expires_at,
                            s.created_at AS created_at, s.updated_at AS updated_at, s.link_generation AS link_generation,
                            r.publication_id AS publication_id, r.max_uses AS max_uses, r.uses AS uses
                       FROM share_rooms r
                       JOIN shares s ON s.local_id = r.share_local_id
                      WHERE s.kind = 'chat' AND s.role = 'owner'`;

function rowToInvite(row: Row): A2aChatInvite {
  const maxUses = optionalNumber(row.max_uses);
  // An ended share is a revoked invite. An expired one reads as expired from
  // its time, which has passed, whether or not the sweep has written it.
  const revokedAtMs =
    row.share_state === "ended" ? (optionalNumber(row.ended_at) ?? Number(row.updated_at)) : undefined;
  return {
    inviteId: String(row.invite_id),
    tokenDigest: optionalText(row.token_digest) ?? "",
    localSessionKey: optionalText(row.local_session_key) ?? "",
    publicationId: String(row.publication_id),
    ...(maxUses === undefined ? {} : { maxUses }),
    uses: Number(row.uses),
    ...(revokedAtMs === undefined ? {} : { revokedAtMs }),
    expiresAtMs: Number(row.expires_at),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

/** The share row a chat invite is, as its creator mints it. */
export type A2aChatInviteShareRow = A2aShareOwner & { name: string; agentId: string };

/** The share row and its room, in one transaction. */
export async function insertA2aChatInvite(invite: A2aChatInvite, share: A2aChatInviteShareRow): Promise<void> {
  await runShareTransaction((database) => {
    insertShareRowInTransaction(database, {
      localId: invite.inviteId,
      shareId: invite.inviteId,
      kind: "chat",
      role: "owner",
      state: "active",
      name: share.name,
      localSessionKey: invite.localSessionKey,
      askedFromSessionKey: null,
      agentId: share.agentId,
      linkDigest: invite.tokenDigest,
      expiresAt: invite.expiresAtMs,
      selfParticipantId: null,
      ownerParticipantId: null,
      ownerKeyId: share.ownerKeyId,
      ownerPublicKey: share.ownerPublicKey,
      ownerAddress: share.ownerAddress,
      claimedSender: null,
      requestId: null,
      now: invite.createdAtMs,
    });
    database
      .prepare("INSERT INTO share_rooms (share_local_id, publication_id, max_uses, uses) VALUES (?, ?, ?, ?)")
      .run(invite.inviteId, invite.publicationId, invite.maxUses ?? null, invite.uses);
  });
}

export function getA2aChatInvite(inviteId: string): A2aChatInvite | null {
  const row = db().prepare(`${SELECT_ROOM} AND s.share_id = ?`).get(inviteId) as Row | undefined;
  return row ? rowToInvite(row) : null;
}

/** The share row's link generation for an invite, for the derivation that mints its token. */
export function getA2aChatInviteLinkGeneration(inviteId: string): number | null {
  const row = db().prepare(`${SELECT_ROOM} AND s.share_id = ?`).get(inviteId) as Row | undefined;
  return row ? Number(row.link_generation ?? 0) : null;
}

/** The invite a presented token's digest names, or null. A point lookup on the unique column. */
export function findA2aChatInviteByDigest(tokenDigest: string): A2aChatInvite | null {
  if (!tokenDigest) {
    return null;
  }
  const row = db().prepare(`${SELECT_ROOM} AND s.link_digest = ?`).get(tokenDigest) as Row | undefined;
  return row ? rowToInvite(row) : null;
}

/** Every invite, or one chat's, newest first. */
export function listA2aChatInvites(filter: { localSessionKey?: string } = {}): A2aChatInvite[] {
  const rows = (
    filter.localSessionKey
      ? db()
          .prepare(`${SELECT_ROOM} AND s.local_session_key = ? ORDER BY s.created_at DESC`)
          .all(filter.localSessionKey)
      : db().prepare(`${SELECT_ROOM} ORDER BY s.created_at DESC`).all()
  ) as Row[];
  return rows.map(rowToInvite);
}

/**
 * End an invite: its share's state becomes `ended` and the row stays, so its
 * token keeps answering `join_revoked` (F6). Terminal and idempotent: a second
 * end keeps the first time.
 */
export async function revokeA2aChatInvite(inviteId: string, now: number): Promise<A2aChatInvite | null> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE shares SET state = 'ended', ended_at = ?, rev = rev + 1, updated_at = ?
          WHERE local_id = ? AND kind = 'chat' AND state = 'active'`,
      )
      .run(now, now, inviteId),
  );
  return getA2aChatInvite(inviteId);
}

/**
 * Take one use of a live invite. Answers whether it was taken.
 *
 * ONE CONDITIONAL UPDATE, so the checks and the count are one statement: two
 * joins racing for an invite's last use cannot both have it, and an end or an
 * expiry that lands between a caller's read and this write is honoured.
 */
export async function takeA2aChatInviteUse(inviteId: string, now: number): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_rooms SET uses = uses + 1
          WHERE share_local_id = ? AND (max_uses IS NULL OR uses < max_uses)
            AND EXISTS (SELECT 1 FROM shares
                         WHERE local_id = ? AND kind = 'chat' AND state = 'active' AND expires_at > ?)`,
      )
      .run(inviteId, inviteId, now),
  );
  return Number(result.changes ?? 0) === 1;
}
