/**
 * The three ways a share chat is woken (private-repo/1p/plans/shared-documents/ L1, Q2, Q11,
 * U8; findings 5 and 25), and nothing else ever starts a turn for a member:
 *
 * - Wake now: the operator's press, a typed `share-wake` system turn, only in
 *   an idle chat; it counts against no budget.
 * - The join wake: one `share-wake` turn when the first join send settles.
 * - An Always wake: a member this chat always wakes for, as a `remote_peer`
 *   input through core's share door, attributed to that member, so a member
 *   never decides when an owner-authority turn runs. The budget has already
 *   granted it; a trashed chat's door refuses it.
 *
 * Each names every sender as a foreign agent (`wake-text.ts`).
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { shareMemberProvenance } from "../labels.js";
import { getShareRosterMember } from "../store-roster.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { getShareByLocalId } from "../store.js";
import { SHARE_WAKE_SOURCE_TOOL } from "../types.js";
import { shareFilesDeps } from "./deps.js";
import { liveSharesOfChat, readShareChatWakeState, type ShareWakeCard } from "./wake-state.js";
import { composeShareWakeText, type ShareWakeReason, type ShareWakeTextCard } from "./wake-text.js";

const log = createSubsystemLogger("sharing/files");

/** The wake text's cards, from the chat's current wake state. */
function textCards(sessionKey: string, cards: readonly ShareWakeCard[]): ShareWakeTextCard[] {
  const shares = liveSharesOfChat(sessionKey);
  const out: ShareWakeTextCard[] = [];
  for (const card of cards) {
    const share = shares.find((candidate) =>
      card.sender.participantIds.some((participantId) => getShareRosterMember(candidate.localId, participantId)),
    );
    const member = share
      ? card.sender.participantIds
          .map((participantId) => getShareRosterMember(share.localId, participantId))
          .find((entry): entry is ShareRosterMember => entry !== null)
      : undefined;
    if (!share || !member) {
      continue;
    }
    out.push({
      shareId: share.shareId,
      shareName: share.name,
      sender: member,
      sends: card.sends.map((send) => ({ filename: send.filename, count: send.count })),
      messages: card.messages,
    });
  }
  return out;
}

function sendersData(cards: readonly ShareWakeTextCard[]) {
  return cards.map((card) => ({
    shareId: card.shareId,
    participantId: card.sender.participantId,
    name: card.sender.profile.displayName,
  }));
}

/** A typed `share-wake` system turn: Wake now or the join wake. */
export async function deliverShareSystemWake(params: {
  sessionKey: string;
  reason: Extract<ShareWakeReason, "wake_now" | "joined">;
  idempotencyKey: string;
}): Promise<boolean> {
  if (shareFilesDeps().isChatPaused(params.sessionKey)) {
    return false;
  }
  const state = readShareChatWakeState(params.sessionKey);
  const cards = textCards(params.sessionKey, state?.cards ?? []);
  if (params.reason === "wake_now" && cards.length === 0) {
    return false;
  }
  try {
    await shareFilesDeps().deliverSystemTurn({
      sessionKey: params.sessionKey,
      idempotencyKey: params.idempotencyKey,
      input: {
        kind: "system",
        type: "share-wake",
        text: composeShareWakeText({ reason: params.reason, cards }),
        data: { reason: params.reason, senders: sendersData(cards) },
      },
    });
    log.info(`evt=share-wake-delivered reason=${params.reason} senders=${cards.length}`);
    return true;
  } catch (error) {
    log.warn(`evt=share-wake-failed reason=${params.reason}: ${String(error)}`);
    return false;
  }
}

/** An Always wake, through the share door, as the member whose arrival it is (L1). */
export async function deliverShareRemoteWake(params: {
  sessionKey: string;
  shareLocalId: string;
  senderParticipantId: string;
  now: number;
}): Promise<boolean> {
  const share: ShareRecord | null = getShareByLocalId(params.shareLocalId);
  const sender = share ? getShareRosterMember(share.localId, params.senderParticipantId) : null;
  if (!share || !sender || sender.isSelf) {
    return false;
  }
  const state = readShareChatWakeState(params.sessionKey, params.now);
  const cards = textCards(params.sessionKey, state?.cards ?? []);
  try {
    await shareFilesDeps().deliverShareDoor({
      sessionKey: params.sessionKey,
      // One wake a minute per chat (D9): arrivals inside the minute coalesce into it.
      idempotencyKey: `share-wake:${params.sessionKey}:${Math.floor(params.now / 60_000)}`,
      input: {
        kind: "user",
        text: composeShareWakeText({ reason: "always", cards }),
        // Marked as the wake, not the member's words, so the chat draws nothing for it (as for
        // Wake now's typed entry): the operator saw this text drawn as a member's message (2026-10-27).
        inputProvenance: { ...shareMemberProvenance(share.shareId, sender), sourceTool: SHARE_WAKE_SOURCE_TOOL },
      },
      steerMode: "defer",
    });
    log.info(`evt=share-wake-delivered reason=always share=${share.shareId}`);
    return true;
  } catch (error) {
    // The share door refuses a trashed chat (finding 25); the card stands, held as trashed.
    log.info(`evt=share-wake-refused share=${share.shareId}: ${String(error)}`);
    return false;
  }
}
