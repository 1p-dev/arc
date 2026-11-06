/**
 * One of this side's own sets settled (private-repo/1p/plans/shared-documents/ D15): the
 * recipient's outcome goes on the sent row, and the send's snapshot goes as
 * soon as no live set names it. A restart sweeps any snapshot no live set
 * names (`reconcileShareFiles`).
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { releaseOutboxSnapshot, sweepOutbox } from "../outbox.js";
import { getShareSend, updateShareSend } from "../sends.js";
import { getShareByLocalId } from "../store.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { shareFilesConsumer } from "./consumer-instance.js";
import { shareFilesDeps } from "./deps.js";
import { ownSendTag } from "./send-copy.js";
import { inFlightReceivedSends } from "./sends-queries.js";
import { shareForPurpose } from "./transfer-authority.js";

const log = createSubsystemLogger("sharing/files");

export async function settleOutboundShareSet(setId: string): Promise<void> {
  const consumer = shareFilesConsumer();
  const status = consumer?.shared()?.component.status(setId);
  const share = status?.direction === "outbound" ? shareForPurpose(status.purpose) : null;
  const sendId = status?.ref;
  if (!consumer || !status || !share || !sendId || !share.selfParticipantId) {
    return;
  }
  const row = getShareSend(share.localId, share.selfParticipantId, sendId);
  if (row?.recipients) {
    const outcome = status.state === "arrived" ? "arrived" : "failed";
    await updateShareSend(
      { shareLocalId: share.localId, senderParticipantId: share.selfParticipantId, sendId },
      { recipients: row.recipients.map((entry) => (entry.setId === setId ? { ...entry, outcome } : entry)) },
      shareFilesDeps().now(),
    );
  }
  if (!consumer.liveOutboundRefs().some((ref) => ref.shareLocalId === share.localId && ref.sendId === sendId)) {
    await releaseOutboxSnapshot(ownSendTag(share, sendId));
  }
  shareFilesDeps().emitChanged({ shareId: share.shareId });
}

/** After a restart: settle received sets that finished while nobody listened, and sweep the outbox. */
export async function reconcileShareFiles(): Promise<void> {
  const consumer = shareFilesConsumer();
  const component = consumer?.shared()?.component;
  if (!consumer || !component) {
    return;
  }
  for (const row of inFlightReceivedSends()) {
    if (row.setId) {
      await settleInboundShareSet(row.setId).catch(() => undefined);
    }
  }
  const live = new Set<string>();
  for (const ref of consumer.liveOutboundRefs()) {
    const share = getShareByLocalId(ref.shareLocalId);
    if (share?.selfParticipantId) {
      live.add(ownSendTag(share, ref.sendId));
    }
  }
  const swept = await sweepOutbox(live);
  if (swept.removed > 0) {
    log.info(`evt=share-outbox-swept removed=${swept.removed}`);
  }
}
