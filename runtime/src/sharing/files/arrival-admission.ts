/**
 * What one member may leave waiting in one chat before its next arrival is
 * refused `busy` (security review finding 8): 50 waiting arrivals, words and
 * sends together, or 256 KiB of waiting words. Asked by core's member route
 * before anything is written; synchronous, rows only.
 */

import { db, type Row } from "../../a2a/store/rows.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { getShareWakeRow } from "./wake-cards.js";

export const SHARE_WAITING_ARRIVALS_MAX = 50;
export const SHARE_WAITING_BYTES_MAX = 256 * 1024;

function waitingSendsFrom(shareLocalId: string, senderParticipantId: string): number {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS waiting FROM share_sends
        WHERE share_local_id = ? AND sender_participant_id = ? AND direction = 'received'
          AND (waiting = 1 OR state IN ('announced', 'fetching'))`,
    )
    .get(shareLocalId, senderParticipantId) as Row | undefined;
  return Number(row?.waiting ?? 0);
}

export function admitShareArrivalNow(params: {
  share: ShareRecord;
  sender: ShareRosterMember;
  kind: "message" | "send";
  bytes: number;
}): { ok: true } | { ok: false; reason: "busy" } {
  const sessionKey = params.share.localSessionKey;
  if (!sessionKey) {
    return { ok: true };
  }
  const row = getShareWakeRow(sessionKey, params.share.localId, params.sender.keyId);
  const waiting = (row?.waitingMessages ?? 0) + waitingSendsFrom(params.share.localId, params.sender.participantId);
  if (waiting >= SHARE_WAITING_ARRIVALS_MAX) {
    return { ok: false, reason: "busy" };
  }
  if (params.kind === "message" && (row?.waitingBytes ?? 0) + Math.max(0, params.bytes) > SHARE_WAITING_BYTES_MAX) {
    return { ok: false, reason: "busy" };
  }
  return { ok: true };
}
