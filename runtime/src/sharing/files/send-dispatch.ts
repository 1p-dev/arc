/**
 * One send on its way out (private-repo/1p/plans/shared-documents/ D2, D19; lanes/files-
 * and-wake.md "Send"): the sent row, then for each recipient, four at a time,
 * a transfer offer of the snapshot and the signed `announce` that carries it,
 * then each recipient's outcome on the row.
 *
 * A recipient that cannot be reached has its set cancelled; one that refuses
 * says why, and the reason reaches the sender's tool result. The snapshot is
 * released as soon as no live set names the send, which is at once when no
 * offer was taken up at all.
 */

import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { postShareVerb } from "../client.js";
import { shareMemberAuthorName } from "../labels.js";
import { releaseOutboxSnapshot } from "../outbox.js";
import type { ShareSendDetails } from "../send-details.js";
import { insertSentSend, updateShareSend, type ShareSendRecipient, type ShareSendRowReason } from "../sends.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { SHARE_WIRE_VERSION } from "../types.js";
import { shareFilesConsumer } from "./consumer-instance.js";
import type { SnapshotTaken } from "./send-copy.js";

const log = createSubsystemLogger("sharing/files");

export type ShareRecipientOutcome = {
  participantId: string;
  name: string;
  outcome: "taken_up" | "waiting" | "unconfirmed" | "unreachable" | "refused";
  reason?: string;
};

export type ShareSendPlan = {
  share: ShareRecord;
  snapshot: SnapshotTaken;
  filename: string;
  note: string;
  details: ShareSendDetails;
  builtOnSha256: string | null;
  mediaType?: string;
  reason: ShareSendRowReason;
  newDocument: boolean;
  chain: { id: string; hop: number };
  recipients: readonly ShareRosterMember[];
  requesterParticipantId?: string;
  now: number;
};

/** A fresh causal chain, for a send the operator or this side's own agent started (L10). */
export function newShareChain(): { id: string; hop: number } {
  return { id: randomUUID(), hop: 0 };
}

async function toOne(
  plan: ShareSendPlan,
  member: ShareRosterMember,
): Promise<ShareRecipientOutcome & { setId: string | null }> {
  const name = shareMemberAuthorName(member);
  const consumer = shareFilesConsumer();
  if (!consumer) {
    return {
      participantId: member.participantId,
      name,
      outcome: "unreachable",
      reason: "transfer_unavailable",
      setId: null,
    };
  }
  let offered: Awaited<ReturnType<typeof consumer.offerSend>>;
  try {
    offered = await consumer.offerSend({
      share: plan.share,
      recipientParticipantId: member.participantId,
      sendId: plan.snapshot.sendId,
      sendTag: plan.snapshot.sendTag,
      filename: plan.filename,
      ...(plan.mediaType ? { mediaType: plan.mediaType } : {}),
    });
  } catch {
    offered = { ok: false, reason: "unavailable" };
  }
  if (!offered.ok) {
    return { participantId: member.participantId, name, outcome: "unreachable", reason: offered.reason, setId: null };
  }
  const setId = offered.offer.setId;
  const answer = await postShareVerb(plan.share.localId, member.participantId, "announce", {
    v: SHARE_WIRE_VERSION,
    kind: "send",
    rosterNumber: plan.share.rosterNumber,
    sendId: plan.snapshot.sendId,
    filename: plan.filename,
    newDocument: plan.newDocument,
    sha256: plan.snapshot.sha256,
    builtOnSha256: plan.builtOnSha256,
    size: plan.snapshot.size,
    ...(plan.mediaType ? { mediaType: plan.mediaType } : {}),
    note: plan.note,
    details: plan.details,
    reason: plan.reason,
    offer: offered.offer,
    chain: plan.chain,
    sentAt: plan.now,
  });
  if (answer.ok) {
    const verdict = answer.body.verdict === "taken_up" ? "taken_up" : "waiting";
    return { participantId: member.participantId, name, outcome: verdict, setId };
  }
  const outcome =
    answer.status === null ? (answer.reason === "unconfirmed" ? "unconfirmed" : "unreachable") : "refused";
  if (outcome !== "unconfirmed") {
    // Nobody will fetch it: stop serving it now rather than at the offer's expiry.
    await consumer.cancelSet(setId).catch(() => {});
  }
  return {
    participantId: member.participantId,
    name,
    outcome,
    reason: answer.reason,
    setId,
  };
}

/** Record the send, offer and announce it to each recipient, and answer each outcome. */
export async function dispatchShareSend(plan: ShareSendPlan): Promise<ShareRecipientOutcome[]> {
  const selfId = plan.share.selfParticipantId;
  if (!selfId) {
    throw new Error("share has no participant id for this instance");
  }
  const pending: ShareSendRecipient[] = plan.recipients.map((member) => ({
    participantId: member.participantId,
    setId: null,
    outcome: "pending",
  }));
  await insertSentSend({
    shareLocalId: plan.share.localId,
    sendId: plan.snapshot.sendId,
    senderParticipantId: selfId,
    filename: plan.filename,
    note: plan.note,
    details: plan.details,
    sha256: plan.snapshot.sha256,
    builtOnSha256: plan.builtOnSha256,
    size: plan.snapshot.size,
    mediaType: plan.mediaType ?? null,
    reason: plan.reason,
    requesterParticipantId: plan.requesterParticipantId ?? null,
    recipients: pending,
    state: plan.reason === "fetch" ? "fetched" : "sent",
    now: plan.now,
  });
  const { results } = await runTasksWithConcurrency({
    tasks: plan.recipients.map((member) => () => toOne(plan, member)),
    limit: 4,
  });
  const outcomes = results.map((result, index) => {
    const member = plan.recipients[index];
    return (
      result ?? {
        participantId: member?.participantId ?? "",
        name: member ? shareMemberAuthorName(member) : "",
        outcome: "unreachable" as const,
        reason: "failed",
        setId: null,
      }
    );
  });
  await updateShareSend(
    { shareLocalId: plan.share.localId, senderParticipantId: selfId, sendId: plan.snapshot.sendId },
    {
      recipients: outcomes.map((outcome) => ({
        participantId: outcome.participantId,
        setId: outcome.setId,
        outcome: outcome.outcome,
      })),
    },
    plan.now,
  );
  const live = shareFilesConsumer()?.liveOutboundRefs() ?? [];
  if (!live.some((ref) => ref.shareLocalId === plan.share.localId && ref.sendId === plan.snapshot.sendId)) {
    await releaseOutboxSnapshot(plan.snapshot.sendTag);
  }
  log.info(
    `evt=share-send-dispatched share=${plan.share.shareId} reason=${plan.reason} recipients=${outcomes.length} taken=${
      outcomes.filter((o) => o.outcome === "taken_up" || o.outcome === "waiting").length
    }`,
  );
  return outcomes.map(({ setId: _setId, ...rest }) => rest);
}
