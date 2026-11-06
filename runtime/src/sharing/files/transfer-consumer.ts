/**
 * The `share-files` consumer of the shared instance transfer component
 * (private-repo/1p/plans/shared-documents/ D2): its registration, its one coarse timer, and
 * the offer, accept, cancel and revoke calls the send, fetch and arrival paths
 * make. The ports are `transfer-authority.ts` and `transfer-storage.ts`.
 *
 * A second registered consumer, never a case in A2A's ports: purpose kind
 * `share-files` with ref this side's share local id, peers `share:<shareId>:<participantId>`,
 * handles `share-files:` (the backup move is the worked precedent,
 * `backup/move/consumer.ts`).
 *
 * THE TIMER. The component has none: a retryable failure parks a set until
 * somebody calls `touch()`. While any share set is active this calls it once
 * a minute, never awaited, and stops when none is left. It is armed by every
 * offer, accept and event, and by `bind` after a restart.
 *
 * THE EVENTS are best effort and synchronous here: a settled set is handed on
 * by set id, and the handlers read `status(setId)` themselves, so a restart
 * that lost an event is reconciled from the rows (`reconcile` on bind).
 */

import {
  sharedInstanceTransfer,
  type InstanceTransferConsumer,
  type SharedInstanceTransfer,
} from "../../instance-transfer-host/consumers.js";
import type { TransferEvent, TransferOffer, TransferRefusal } from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { sharePeerId } from "../paths.js";
import type { ShareRecord } from "../store-rows.js";
import { SHARE_FILES_HANDLE_PREFIX, SHARE_FILES_PURPOSE_KIND, encodeShareFilesSourceRef } from "./destination.js";
import { createShareTransferAuthority } from "./transfer-authority.js";
import {
  admitShareFilesStorage,
  findExistingShareFile,
  openShareFilesSource,
  publishShareFile,
} from "./transfer-storage.js";

const log = createSubsystemLogger("sharing/files");

export const SHARE_FILES_CONSUMER_ID = "share-files";
export const SHARE_FILES_TICK_MS = 60_000;

export type ShareFilesSettledHandlers = {
  /** An inbound set arrived or failed for good. */
  inboundSettled: (setId: string) => void;
  /** An outbound set arrived, failed, was revoked or expired. */
  outboundSettled: (setId: string) => void;
  /** The component exists (boot, or a restart in one process): reconcile from the rows. */
  bound: () => void;
};

export type ShareFilesConsumer = {
  consumer: InstanceTransferConsumer;
  shared: () => SharedInstanceTransfer | null;
  offerSend: (params: {
    share: ShareRecord;
    recipientParticipantId: string;
    sendId: string;
    sendTag: string;
    filename: string;
    mediaType?: string;
  }) => Promise<{ ok: true; offer: TransferOffer } | TransferRefusal>;
  acceptSend: (params: {
    share: ShareRecord;
    senderParticipantId: string;
    offer: TransferOffer;
    destination: string;
  }) => Promise<{ ok: true; setId: string } | TransferRefusal>;
  cancelSet: (setId: string) => Promise<void>;
  /** A member left the roster: stop serving it and stop receiving from it. */
  revokeMember: (share: ShareRecord, participantId: string) => Promise<void>;
  /** The share ended, expired or this side left: every set of it stops. */
  revokeShare: (share: ShareRecord) => Promise<void>;
  /** Send ids of outbound sets still live, per share local id, for the outbox sweep. */
  liveOutboundRefs: () => Array<{ shareLocalId: string; sendId: string }>;
  tick: () => void;
  timerArmed: () => boolean;
  stop: () => void;
};

const NO_HANDLERS: ShareFilesSettledHandlers = {
  inboundSettled: () => {},
  outboundSettled: () => {},
  bound: () => {},
};

export function createShareFilesConsumer(
  options: {
    shared?: () => SharedInstanceTransfer | null;
    handlers?: () => ShareFilesSettledHandlers;
    now?: () => number;
    tickMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): ShareFilesConsumer {
  const shared = options.shared ?? sharedInstanceTransfer;
  const handlers = options.handlers ?? (() => NO_HANDLERS);
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | null = null;
  const authority = createShareTransferAuthority({
    shared,
    now,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  function component() {
    const current = shared();
    if (!current) {
      throw new Error("share_files_transfer_unavailable");
    }
    return current.component;
  }

  function shareSetsActive(): boolean {
    try {
      return (
        shared()
          ?.component.list({ active: true, summary: true })
          .some((set) => set.purpose.kind === SHARE_FILES_PURPOSE_KIND) ?? false
      );
    } catch {
      // A store that cannot be read is not a reason to stop retrying.
      return true;
    }
  }

  function tick(): void {
    // NEVER awaited: its promise settles only when that pass's downloads finish.
    void shared()
      ?.component.touch()
      .catch(() => log.warn("evt=share-files-touch-failed"));
  }

  function stopTimer(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function arm(): void {
    if (timer) {
      return;
    }
    timer = setInterval(() => {
      tick();
      if (!shareSetsActive()) {
        stopTimer();
      }
    }, options.tickMs ?? SHARE_FILES_TICK_MS);
    timer.unref?.();
  }

  function onEvent(event: TransferEvent): void {
    // SYNCHRONOUS AND NEVER THROWS, as the component asks of an observer.
    try {
      arm();
      if (event.type !== "arrived" && event.type !== "failed") {
        return;
      }
      log.info(
        `evt=share-files-settled set=${event.setId.slice(0, 12)} direction=${event.direction} state=${event.state}`,
      );
      if (event.direction === "inbound") {
        handlers().inboundSettled(event.setId);
      } else {
        handlers().outboundSettled(event.setId);
      }
    } catch {
      log.warn("evt=share-files-event-failed");
    }
  }

  const consumer: InstanceTransferConsumer = {
    id: SHARE_FILES_CONSUMER_ID,
    purposeKind: SHARE_FILES_PURPOSE_KIND,
    peerIdPrefixes: ["share:"],
    handlePrefix: SHARE_FILES_HANDLE_PREFIX,
    claimsRequest: (req) => authority.claimsRequest(req),
    ports: {
      verifyRequest: (req, body) => authority.verifyRequest(req, body),
      signedFetch: (peerId, url, init) => authority.signedFetch(peerId, url, init),
      mayServe: (q) => authority.mayServe(q),
      openSource: (sourceRef) => openShareFilesSource(sourceRef),
      admitStorage: (bytes, destination) => admitShareFilesStorage(bytes, destination),
      findExisting: (p) => findExistingShareFile(p),
      publish: (p) => publishShareFile(p),
      onEvent,
    },
    bind() {
      try {
        handlers().bound();
      } catch {
        log.warn("evt=share-files-bind-failed");
      }
      if (shareSetsActive()) {
        arm();
      }
    },
  };

  return {
    consumer,
    shared,
    async offerSend(params) {
      const offered = await component().offer({
        toPeerId: sharePeerId(params.share.shareId, params.recipientParticipantId),
        purpose: { kind: SHARE_FILES_PURPOSE_KIND, ref: params.share.localId },
        files: [
          {
            sourceRef: encodeShareFilesSourceRef(params.sendTag),
            relativePath: params.filename,
            ...(params.mediaType ? { mediaType: params.mediaType } : {}),
          },
        ],
        ref: params.sendId,
      });
      arm();
      return offered;
    },
    async acceptSend(params) {
      const accepted = await component().accept({
        fromPeerId: sharePeerId(params.share.shareId, params.senderParticipantId),
        offer: params.offer,
        purpose: { kind: SHARE_FILES_PURPOSE_KIND, ref: params.share.localId },
        destination: params.destination,
      });
      arm();
      return accepted;
    },
    async cancelSet(setId) {
      await component().cancel(setId);
    },
    async revokeMember(share, participantId) {
      const peerId = sharePeerId(share.shareId, participantId);
      const current = component();
      await current.revoke({ peerId });
      for (const set of current.list({ peerId, direction: "inbound", active: true, summary: true })) {
        if (set.purpose.kind === SHARE_FILES_PURPOSE_KIND && set.purpose.ref === share.localId) {
          await current.cancel(set.setId);
        }
      }
    },
    async revokeShare(share) {
      const purpose = { kind: SHARE_FILES_PURPOSE_KIND, ref: share.localId };
      const current = component();
      await current.revoke({ purpose });
      for (const set of current.list({ purpose, direction: "inbound", active: true, summary: true })) {
        await current.cancel(set.setId);
      }
    },
    liveOutboundRefs() {
      try {
        return (shared()?.component.list({ direction: "outbound", active: true, summary: true }) ?? []).flatMap((set) =>
          set.purpose.kind === SHARE_FILES_PURPOSE_KIND && set.ref
            ? [{ shareLocalId: set.purpose.ref, sendId: set.ref }]
            : [],
        );
      } catch {
        return [];
      }
    },
    tick,
    timerArmed: () => timer !== null,
    stop: stopTimer,
  };
}
