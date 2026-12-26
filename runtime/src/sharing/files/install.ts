/**
 * The files-and-wake half of sharing, installed once per process from core's
 * `installSharing()` (U7): the `share-files` transfer consumer, the turn
 * lifecycle listener, the due-wake timer, and every hook core reaches through
 * `files-hooks.ts`. Idempotent, for an in-process restart.
 */

import { registerInstanceTransferConsumer } from "../../instance-transfer-host/consumers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { setShareFilesHooks } from "../files-hooks.js";
import {
  dropKeptShareMessagesOfMember,
  dropKeptShareMessagesOfShare,
  writeKeptShareMessages,
} from "../kept-messages.js";
import { getShareByLocalId } from "../store.js";
import { noteShareChatArrival, setShareChatAlways, setShareChatBudgetLimit, wakeShareChatNow } from "../wake.js";
import { admitShareArrivalNow } from "./arrival-admission.js";
import { announceUnwrittenArrivals, settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { setShareFilesConsumer } from "./consumer-instance.js";
import { answerShareFetch, requestShareFetch } from "./fetch.js";
import { readHarnessShareTakeIn } from "./harness-take-in.js";
import { reconcileShareFiles, settleOutboundShareSet } from "./outbound-settle.js";
import { reserveShareJoin } from "./running-turn.js";
import { offerCurrentDocuments, sendShareFile } from "./send.js";
import { describeShareSendsForContext, listShareSendsView } from "./sends-view.js";
import { createShareFilesConsumer, type ShareFilesConsumer } from "./transfer-consumer.js";
import { armShareJoinWakeRow, clearShareAlwaysForSender, clearShareAlwaysForShare } from "./wake-cards.js";
import { clearShareJoinedBell, clearShareWakeOfGone, startShareWakeLifecycle } from "./wake-lifecycle.js";
import { readShareChatWakeState } from "./wake-state.js";
import { stopShareWakeTimer, sweepShareWakes } from "./wake-timer.js";

const log = createSubsystemLogger("sharing/files");

type Installed = { consumer: ShareFilesConsumer; stops: Array<() => void> };

let installed: Installed | null = null;

function quietly(name: string, work: () => Promise<unknown>): void {
  void work().catch((error: unknown) => log.warn(`evt=share-files-${name}-failed: ${String(error)}`));
}

/** Nothing is written later all the same: the start asks again (`writeKeptShareMessages`). */
function keptNotDropped(error: unknown): void {
  log.warn(`evt=share-kept-messages-not-dropped: ${String(error)}`);
}

export function installShareFiles(): void {
  if (installed) {
    return;
  }
  const consumer = createShareFilesConsumer({
    handlers: () => ({
      inboundSettled: (setId) => quietly("inbound-settle", () => settleInboundShareSet(setId)),
      outboundSettled: (setId) => quietly("outbound-settle", () => settleOutboundShareSet(setId)),
      bound: () => {
        quietly("reconcile", async () => {
          await reconcileShareFiles();
          await announceUnwrittenArrivals();
        });
        quietly("kept-messages", () => writeKeptShareMessages());
      },
    }),
  });
  setShareFilesConsumer(consumer);
  const stops: Array<() => void> = [];
  try {
    stops.push(registerInstanceTransferConsumer(consumer.consumer));
  } catch (error) {
    log.warn(`evt=share-files-register-failed: ${String(error)}`);
  }
  stops.push(startShareWakeLifecycle());
  stops.push(() => consumer.stop());
  stops.push(stopShareWakeTimer);
  sweepShareWakes();
  setShareFilesHooks({
    sendShare: (params) => sendShareFile(params),
    fetchFromMember: (params) => requestShareFetch(params),
    wakeChat: (params) => wakeShareChatNow(params),
    setChatAlways: (params) => setShareChatAlways(params),
    setChatBudgetLimit: (params) => setShareChatBudgetLimit(params),
    listShareSends: (params) => listShareSendsView(params),
    onShareSendAnnounced: (params) => receiveShareSend(params),
    onShareFetchAsked: (params) => answerShareFetch(params),
    noteShareArrival: (params) => noteShareChatArrival(params),
    admitShareArrival: (params) => admitShareArrivalNow(params),
    reserveShareInjection: (params) => reserveShareJoin({ ...params, now: Date.now() }),
    readShareChatWakeState: (sessionKey) => readShareChatWakeState(sessionKey),
    readHarnessTakeIn: (sessionKey) => readHarnessShareTakeIn(sessionKey),
    describeShareSendsForContext: (shareLocalId, filename) => describeShareSendsForContext(shareLocalId, filename),
    onShareMemberApproved: async (params) => {
      await offerCurrentDocuments(params);
    },
    onShareJoined: async (params) => {
      await armShareJoinWakeRow(params.sessionKey, params.shareLocalId, Date.now());
    },
    onShareMemberGone: async (params) => {
      const share = getShareByLocalId(params.shareLocalId);
      if (share) {
        await consumer.revokeMember(share, params.participantId).catch(() => undefined);
        await dropKeptShareMessagesOfMember({ ...share, participantId: params.participantId }).catch(keptNotDropped);
      }
      await clearShareAlwaysForSender(params.shareLocalId, params.senderKey, Date.now());
      await clearShareWakeOfGone({ shareLocalId: params.shareLocalId, senderKey: params.senderKey });
    },
    onShareEnded: async (params) => {
      const share = getShareByLocalId(params.shareLocalId);
      if (share) {
        await consumer.revokeShare(share).catch(() => undefined);
      }
      await dropKeptShareMessagesOfShare(params.shareLocalId).catch(keptNotDropped);
      await clearShareAlwaysForShare(params.shareLocalId, Date.now());
      await clearShareWakeOfGone({ shareLocalId: params.shareLocalId });
      if (share?.role === "member") {
        await clearShareJoinedBell(share);
      }
    },
  });
  installed = { consumer, stops };
}

/** For a restart in one process, and for tests. */
export function uninstallShareFiles(): void {
  for (const stop of installed?.stops ?? []) {
    stop();
  }
  installed = null;
  setShareFilesConsumer(null);
}
