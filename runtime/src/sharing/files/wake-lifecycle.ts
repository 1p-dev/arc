/**
 * What a turn in a share chat does to the wake card (planning/shared-documents
 * D27, lanes/files-and-wake.md "Wake", L7): a run that starts takes in
 * everything that arrived before it, so the cards clear, their bells come down
 * and the waiting sends read as seen; a run that ends moves each document's
 * base to the send its copy now equals.
 */

import { onAgentEvent } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { markShareSendsSeen } from "../sends.js";
import { listShareDocuments } from "../store-documents.js";
import { settleDocumentBase } from "./copy-hash.js";
import { shareFilesDeps } from "./deps.js";
import { clearShareWakeCards, listShareWakeRows, shareWakeBellKey } from "./wake-cards.js";
import { liveSharesOfChat } from "./wake-state.js";

const log = createSubsystemLogger("sharing/files");

/** A turn started in this chat at `at`: clear what it takes in. */
export async function clearShareChatOnTurnStart(sessionKey: string, at: number): Promise<void> {
  const shares = liveSharesOfChat(sessionKey);
  if (shares.length === 0) {
    return;
  }
  const deps = shareFilesDeps();
  for (const row of listShareWakeRows(sessionKey)) {
    if (row.bellSince !== null && (row.lastArrivalAt ?? 0) <= at) {
      await deps
        .cancelBell({
          dedupeKey: shareWakeBellKey(sessionKey, row.senderKey, row.bellSince),
          reason: "the agent took it in",
        })
        .catch(() => undefined);
    }
  }
  const cleared = await clearShareWakeCards(sessionKey, at, deps.now());
  const seen = await markShareSendsSeen(
    shares.map((share) => share.localId),
    at,
    deps.now(),
  );
  if (cleared + seen > 0) {
    deps.emitChanged({ sessionKey });
  }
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
      void clearShareChatOnTurnStart(sessionKey, event.ts).catch((error: unknown) =>
        log.warn(`evt=share-wake-clear-failed: ${String(error)}`),
      );
    } else if (event.data.phase === "end") {
      void settleShareChatOnTurnEnd(sessionKey).catch((error: unknown) =>
        log.warn(`evt=share-base-settle-failed: ${String(error)}`),
      );
    }
  });
}
