/**
 * The join wake's one decision (U8): when the owner's join send has landed,
 * start one turn so the member's agent makes its first copies, unless every
 * document already has one.
 *
 * A join send that settles while a turn runs in the chat used to queue the
 * wake behind that turn; the running turn took the files in and made the
 * copies, and the queued wake then started a turn with nothing left to do,
 * which answered NO_REPLY (the sharing log, 2026-10-27, from the joining chat
 * in a live check). So the wake is held while a turn runs and decided when that
 * turn ends, and it is skipped whenever every document the share holds on
 * already has a copy here that reads.
 *
 * Only the operator's own join has this turn, for a day (`operator-join.ts`).
 * For any other, and in a chat on a coding harness, the wake is used up without one, and the files wait on the card.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isShareLive } from "../decide.js";
import { readOperatorJoin } from "../operator-join.js";
import { listShareDocuments } from "../store-documents.js";
import type { ShareRecord } from "../store-rows.js";
import { getShareByLocalId } from "../store.js";
import { fireShareJoinWake, noteShareChatArrival } from "../wake.js";
import { readCopyHash } from "./copy-hash.js";
import { shareFilesDeps } from "./deps.js";
import { hasArrivedJoinSend, waitingSendCounts } from "./sends-queries.js";
import { listShareWakeRows, SHARE_WAKE_ANYONE, takeShareJoinWake } from "./wake-cards.js";
import { liveSharesOfChat } from "./wake-state.js";

const log = createSubsystemLogger("sharing/files");

function joinWakeArmed(sessionKey: string, shareLocalId: string): boolean {
  return listShareWakeRows(sessionKey).some(
    (row) => row.shareLocalId === shareLocalId && row.senderKey === SHARE_WAKE_ANYONE && row.joinWakeOnce,
  );
}

/** Every document the share holds on has a copy here that reads. */
export async function shareHasFirstCopies(share: ShareRecord): Promise<boolean> {
  for (const doc of listShareDocuments(share.localId)) {
    if (doc.state === "on" && !(await readCopyHash(share, doc))) {
      return false;
    }
  }
  return true;
}

/**
 * Take the armed wake (once), then start its turn only while a first copy is still to make. False when the join was
 * not the operator's own (`operator-join.ts`) or the turn could not start: its files are an ordinary arrival on the card.
 */
async function takeAndFire(sessionKey: string, share: ShareRecord, now: number): Promise<boolean> {
  const taken = await takeShareJoinWake(sessionKey, share.localId, now);
  if (!taken) {
    return true;
  }
  const current = getShareByLocalId(share.localId);
  if (!current || !isShareLive(current, now)) {
    log.info(`evt=share-wake-skipped share=${share.shareId} reason=share_over`);
    return true;
  }
  if (!taken.operatorJoinId) {
    log.info(`evt=share-wake-skipped share=${share.shareId} reason=not_operators_join`);
    return false;
  }
  if (await shareHasFirstCopies(share)) {
    log.info(`evt=share-wake-skipped share=${share.shareId} reason=taken_in`);
    return true;
  }
  if (shareFilesDeps().isHarnessChat(sessionKey)) {
    log.info(`evt=share-wake-skipped share=${share.shareId} reason=harness_chat`);
    return false;
  }
  return await fireShareJoinWake(sessionKey, share.localId, taken.operatorJoinId);
}

/**
 * The owner's join send settled in this chat. True when the join wake was
 * still armed, so the settle is the wake's and no arrival card is drawn for
 * it: started now, skipped, or held behind the running turn. False for a join
 * that was not the operator's own and for a turn that could not start: the
 * files are an ordinary arrival.
 */
export async function onShareJoinSendSettled(sessionKey: string, share: ShareRecord, now: number): Promise<boolean> {
  if (!joinWakeArmed(sessionKey, share.localId)) {
    return false;
  }
  if (shareFilesDeps().isRunActive(sessionKey) && readOperatorJoin(share.localId, now) !== null) {
    log.info(`evt=share-join-wake-held share=${share.shareId} reason=turn_running`);
    return true;
  }
  return await takeAndFire(sessionKey, share, now);
}

/**
 * A turn ended in this chat: a join wake held behind it is decided now. One
 * still armed before the owner's join send has landed is left alone; the
 * settle decides it.
 */
export async function finishShareJoinWakesOnTurnEnd(sessionKey: string): Promise<void> {
  const now = shareFilesDeps().now();
  for (const share of liveSharesOfChat(sessionKey)) {
    if (
      share.ownerParticipantId &&
      joinWakeArmed(sessionKey, share.localId) &&
      hasArrivedJoinSend(share.localId, share.ownerParticipantId)
    ) {
      if (!(await takeAndFire(sessionKey, share, now))) {
        await noteShareChatArrival({
          sessionKey,
          shareLocalId: share.localId,
          senderParticipantId: share.ownerParticipantId,
          kind: "send",
          steered: waitingSendCounts([share.localId]).length === 0,
        });
      }
    }
  }
}
