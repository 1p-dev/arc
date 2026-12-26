/**
 * What a turn in a share chat does to the wake card (private-repo/1p/plans/shared-documents/
 * D27, lanes/files-and-wake.md "Wake", L7): a run that starts takes in
 * everything that arrived before it, so the cards clear, their bells come down
 * and the waiting sends read as seen; a run that ends moves each document's
 * base to the send its copy now equals. What is still on its way into the chat
 * is not taken in: that sender's card and bell stand until a later start.
 */

import { peersWithWordsUnderway } from "../../agents/session-input/remote-words-underway.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { shareJoinedBellKey } from "../bell.js";
import { parseSharePeerId } from "../paths.js";
import { markShareSendsSeen } from "../sends.js";
import { listShareDocuments } from "../store-documents.js";
import { getShareRosterMember } from "../store-roster.js";
import type { ShareRecord } from "../store-rows.js";
import { settleDocumentBase } from "./copy-hash.js";
import { shareFilesDeps } from "./deps.js";
import { finishShareJoinWakesOnTurnEnd } from "./join-wake.js";
import { participantsWithNotesUnderway, sendIdsUnderway } from "./notes-underway.js";
import {
  clearShareWakeCards,
  clearShareWakeRowsOf,
  listShareWakeRows,
  shareWakeBellKey,
  type HeldShareWakeBell,
} from "./wake-cards.js";
import { liveSharesOfChat } from "./wake-state.js";

const log = createSubsystemLogger("sharing/files");

/** Take one card's bell down; a bell already answered or gone is no failure. */
async function cancelShareWakeBell(bell: HeldShareWakeBell, reason: string): Promise<void> {
  await shareFilesDeps()
    .cancelBell({ dedupeKey: shareWakeBellKey(bell.sessionKey, bell.senderKey, bell.bellSince), reason })
    .catch(() => undefined);
}

/** The senders, by key, whose words or file note are on their way into this chat. */
function sendersUnderway(sessionKey: string, shares: readonly ShareRecord[]): string[] {
  const authors = peersWithWordsUnderway(sessionKey).map((peerId) => parseSharePeerId(peerId));
  return shares.flatMap((share) =>
    [
      ...authors.flatMap((author) => (author?.shareId === share.shareId ? [author.participantId] : [])),
      ...participantsWithNotesUnderway(share.localId),
    ].flatMap((participantId) => getShareRosterMember(share.localId, participantId)?.keyId ?? []),
  );
}

/** A turn started in this chat at `at`: clear what it takes in. */
export async function clearShareChatOnTurnStart(sessionKey: string, at: number): Promise<void> {
  const shares = liveSharesOfChat(sessionKey);
  if (shares.length === 0) {
    return;
  }
  const deps = shareFilesDeps();
  const underway = sendersUnderway(sessionKey, shares);
  for (const row of listShareWakeRows(sessionKey)) {
    if (row.bellSince !== null && (row.lastArrivalAt ?? 0) <= at && !underway.includes(row.senderKey)) {
      await cancelShareWakeBell(
        { sessionKey, senderKey: row.senderKey, bellSince: row.bellSince },
        "the agent took it in",
      );
    }
  }
  const cleared = await clearShareWakeCards(sessionKey, at, deps.now(), underway);
  const shareLocalIds = shares.map((share) => share.localId);
  const seen = await markShareSendsSeen(shareLocalIds, at, deps.now(), sendIdsUnderway(shareLocalIds));
  if (cleared + seen > 0) {
    deps.emitChanged({ sessionKey });
  }
}

/**
 * A member is gone from a share (removed, or it left), or the share closed:
 * its cards there clear and their bells come down with them, in every chat
 * (the second live journey, F5). The turn-start clear above never gets the
 * chance, because a chat whose share closed holds no live share and returns
 * before it looks, and a gone member's card is no longer drawn.
 */
export async function clearShareWakeOfGone(params: { shareLocalId: string; senderKey?: string }): Promise<void> {
  const held = await clearShareWakeRowsOf({ ...params, now: shareFilesDeps().now() });
  const reason = params.senderKey === undefined ? "the share closed" : "the member is no longer in the share";
  for (const bell of held) {
    await cancelShareWakeBell(bell, reason);
  }
}

/**
 * This instance is no longer in a share it joined (the owner ended it, it
 * expired, the owner removed this instance, or it left): the "You joined" bell
 * comes down with the same cancel the wake bells use. Nothing else took it
 * down, so in a live check it stayed pending after the end (the third live
 * journey, O8). A bell already answered or gone is no failure.
 */
export async function clearShareJoinedBell(share: Pick<ShareRecord, "shareId" | "state">): Promise<void> {
  const reason =
    share.state === "left" || share.state === "removed"
      ? "this instance is no longer in the share"
      : "the share closed";
  await shareFilesDeps()
    .cancelBell({ dedupeKey: shareJoinedBellKey(share.shareId), reason })
    .catch(() => undefined);
}

/** A turn ended in this chat: settle each document's base to what the copy now is (L7). */
export async function settleShareChatOnTurnEnd(sessionKey: string): Promise<void> {
  const now = shareFilesDeps().now();
  for (const share of liveSharesOfChat(sessionKey)) {
    for (const doc of listShareDocuments(share.localId)) {
      if (doc.state !== "dropped" && doc.path) {
        await settleDocumentBase(share, doc, now);
      }
    }
  }
}

/** Listen to run starts and ends in share chats. Returns the unsubscribe. */
export function startShareWakeLifecycle(): () => void {
  return onAgentEvent((event) => {
    if (event.stream !== "lifecycle" || !event.sessionKey) {
      return;
    }
    const sessionKey = event.sessionKey;
    if (event.data.phase === "start") {
      // A harness reads only its prompt: its card clears with the message that tells it (`harness-take-in.ts`).
      if (shareFilesDeps().isHarnessChat(sessionKey)) {
        return;
      }
      void clearShareChatOnTurnStart(sessionKey, event.ts).catch((error: unknown) =>
        log.warn(`evt=share-wake-clear-failed: ${String(error)}`),
      );
    } else if (event.data.phase === "end") {
      // The base settles first, so the join wake reads the copies the turn made.
      void settleShareChatOnTurnEnd(sessionKey)
        .catch((error: unknown) => log.warn(`evt=share-base-settle-failed: ${String(error)}`))
        .then(() => finishShareJoinWakesOnTurnEnd(sessionKey))
        .catch((error: unknown) => log.warn(`evt=share-join-wake-failed: ${String(error)}`));
    }
  });
}
