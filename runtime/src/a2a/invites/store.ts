/**
 * Chat invites: the rows behind "invite to this chat".
 *
 * One responsibility: which hosted chat an invite token opens, for which
 * publication, and whether it still may. The table is created by the one
 * migration owner (`../../player-one-db/schema.ts`); nothing here creates or alters
 * it.
 *
 * THE TOKEN IS NEVER HERE. The row holds its SHA-256 digest and the lookup is
 * by digest, the same rule and the same mechanism an open link's token and a
 * visitor's conversation id follow (`../open/server-secret.ts`). The plaintext
 * exists in the one answer that creates the invite and in the link a person
 * sends, and nowhere on this instance after that.
 */

import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { db, optionalNumber, type Row } from "../store/rows.js";

export type A2aChatInvite = {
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

function rowToInvite(row: Row): A2aChatInvite {
  const maxUses = optionalNumber(row.max_uses);
  const revokedAtMs = optionalNumber(row.revoked_at);
  return {
    inviteId: String(row.invite_id),
    tokenDigest: String(row.token_digest),
    localSessionKey: String(row.local_session_key),
    publicationId: String(row.publication_id),
    ...(maxUses === undefined ? {} : { maxUses }),
    uses: Number(row.uses),
    ...(revokedAtMs === undefined ? {} : { revokedAtMs }),
    expiresAtMs: Number(row.expires_at),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

export async function insertA2aChatInvite(invite: A2aChatInvite): Promise<void> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `INSERT INTO a2a_chat_invites
           (invite_id, token_digest, local_session_key, publication_id, max_uses, uses,
            revoked_at, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        invite.inviteId,
        invite.tokenDigest,
        invite.localSessionKey,
        invite.publicationId,
        invite.maxUses ?? null,
        invite.uses,
        invite.revokedAtMs ?? null,
        invite.expiresAtMs,
        invite.createdAtMs,
        invite.updatedAtMs,
      ),
  );
}

export function getA2aChatInvite(inviteId: string): A2aChatInvite | null {
  const row = db().prepare("SELECT * FROM a2a_chat_invites WHERE invite_id = ?").get(inviteId) as Row | undefined;
  return row ? rowToInvite(row) : null;
}

/** The invite a presented token's digest names, or null. A point lookup on the unique column. */
export function findA2aChatInviteByDigest(tokenDigest: string): A2aChatInvite | null {
  const row = db().prepare("SELECT * FROM a2a_chat_invites WHERE token_digest = ?").get(tokenDigest) as Row | undefined;
  return row ? rowToInvite(row) : null;
}

/** Every invite, or one chat's, newest first. */
export function listA2aChatInvites(filter: { localSessionKey?: string } = {}): A2aChatInvite[] {
  const rows = (
    filter.localSessionKey
      ? db()
          .prepare("SELECT * FROM a2a_chat_invites WHERE local_session_key = ? ORDER BY created_at DESC")
          .all(filter.localSessionKey)
      : db().prepare("SELECT * FROM a2a_chat_invites ORDER BY created_at DESC").all()
  ) as Row[];
  return rows.map(rowToInvite);
}

/** End an invite. Terminal and idempotent: a second revoke keeps the first time. */
export async function revokeA2aChatInvite(inviteId: string, now: number): Promise<A2aChatInvite | null> {
  await runPlayerOneDbWrite(() =>
    db()
      .prepare("UPDATE a2a_chat_invites SET revoked_at = ?, updated_at = ? WHERE invite_id = ? AND revoked_at IS NULL")
      .run(now, now, inviteId),
  );
  return getA2aChatInvite(inviteId);
}

/**
 * Take one use of a live invite. Answers whether it was taken.
 *
 * ONE CONDITIONAL UPDATE, so the checks and the count are one statement: two
 * joins racing for an invite's last use cannot both have it, and a revoke or an
 * expiry that lands between a caller's read and this write is honoured.
 */
export async function takeA2aChatInviteUse(inviteId: string, now: number): Promise<boolean> {
  const result = await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE a2a_chat_invites SET uses = uses + 1, updated_at = ?
          WHERE invite_id = ? AND revoked_at IS NULL AND expires_at > ?
            AND (max_uses IS NULL OR uses < max_uses)`,
      )
      .run(now, inviteId, now),
  );
  return Number(result.changes ?? 0) === 1;
}
