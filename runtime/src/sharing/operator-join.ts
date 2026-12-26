/**
 * The operator's own join of a share, kept from the ask until the one turn that follows it. That turn is the
 * operator's, and no other join starts one (`files/join-wake.ts`), so the record comes only from who asked: the owner's
 * own connection, or a request the operator approved on its card, for a link in the operator's own message. Nothing the other installation sends writes it. The
 * latest ask is the one that counts, whoever made it, and the record is taken once: a new one takes a new ask. It counts
 * for a day: the share's owner chooses when the first files arrive, and a turn long after the ask is not what the
 * operator asked for.
 *
 * One `player_one_meta` row per share, gone once it is used or the share is over (`updateShareInTransaction`).
 */

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { db, type Row } from "../a2a/store/rows.js";
import type { ShareAuthority } from "./types.js";

const META_KEY_PREFIX = "share_operator_join:";

/** How long after the operator's ask, or the approval of its card, the first files may still start the turn. */
export const OPERATOR_JOIN_TTL_MS = 24 * 60 * 60_000;

/** Whether the act is the operator's own: pressed on the owner's connection, or approved by the operator on a card. */
export function isOperatorsOwnAct(authority: ShareAuthority): boolean {
  if (authority.kind === "operator") {
    return authority.connection.personDriven && authority.connection.owner === true;
  }
  return authority.kind === "decision" && authority.approvedByOperator === true;
}

/** Forget the operator's join: used, or the share is over. */
export function dropOperatorJoinInTransaction(database: DatabaseSync, shareLocalId: string): void {
  database.prepare("DELETE FROM player_one_meta WHERE key = ?").run(META_KEY_PREFIX + shareLocalId);
}

/** Record who asked, in the transaction that writes the ask. */
export function recordJoinAskInTransaction(
  database: DatabaseSync,
  shareLocalId: string,
  byOperator: boolean,
  now: number,
): void {
  dropOperatorJoinInTransaction(database, shareLocalId);
  if (byOperator) {
    database
      .prepare("INSERT INTO player_one_meta (key, value) VALUES (?, ?)")
      .run(META_KEY_PREFIX + shareLocalId, `${now}:${randomUUID()}`);
  }
}

/** The operator's join of a share, by its id; null when there is none, it is too old or it cannot be read. */
export function readOperatorJoin(shareLocalId: string, now: number, database: DatabaseSync = db()): string | null {
  try {
    const row = database
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(META_KEY_PREFIX + shareLocalId) as Row | undefined;
    const [, askedAt, joinId] = (typeof row?.value === "string" && /^(\d+):(.+)$/.exec(row.value)) || [];
    return joinId && now - Number(askedAt) <= OPERATOR_JOIN_TTL_MS ? joinId : null;
  } catch {
    return null;
  }
}
