/**
 * The owner side of the roster: sign the current roster, push it, and answer
 * a member's pull (lanes/core.md "Flows").
 *
 * Pushes are made by the detached sender (`deliveries.ts`) and the sweep, never
 * by a tool call or an RPC (LOG.md, the ruling of 2026-10-26 22:50, rule three).
 * A push that misses is owed: the row's next push backs off from ten minutes
 * to once a day and is re-pushed by the sweep for as long as the share lives,
 * never given up while it is live (findings 3 and 20). A push that is answered
 * `accepted` at or past the number clears the owe. A closed share's final
 * roster is given up seven days after it closed, or at once when the member
 * answers that the share is closed (security code review S2).
 */

import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { postShareVerb } from "./client.js";
import { nextPushAt, shareStateAt } from "./decide.js";
import type { ShareDeliveryOutcome } from "./delivery-counts.js";
import { buildRosterBody, signRoster } from "./roster.js";
import { listShareDocuments } from "./store-documents.js";
import {
  clearRosterPushOwed,
  listShareRoster,
  markRosterAcked,
  markRosterPushDueInTransaction,
  markRosterPushMissed,
  storeSignedRoster,
} from "./store-roster.js";
import type { ShareRecord, ShareRosterMember } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction } from "./store.js";
import { SHARE_WIRE_VERSION } from "./types.js";
import type { SignedShareRoster } from "./wire.js";

const log = createSubsystemLogger("sharing");

function rosterState(share: ShareRecord, now: number): "active" | "ended" | "expired" {
  const state = shareStateAt(share, now);
  return state === "expired" ? "expired" : state === "active" ? "active" : "ended";
}

/**
 * Sign the roster this owner row holds now and store it. Null when this
 * instance's identity is unreadable or is not the share's owner key.
 */
export async function signCurrentRoster(share: ShareRecord, now: number): Promise<SignedShareRoster | null> {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok || share.role !== "owner" || identity.identity.keyId !== share.ownerKeyId) {
    return null;
  }
  const members = listShareRoster(share.localId);
  const documents = listShareDocuments(share.localId)
    .filter((doc) => doc.addedByParticipantId === share.ownerParticipantId && doc.state !== "dropped")
    .map((doc) => ({ filename: doc.filename, state: doc.state === "on" ? ("on" as const) : ("off" as const) }));
  const body = buildRosterBody({
    shareId: share.shareId,
    number: share.rosterNumber,
    state: rosterState(share, now),
    name: share.name,
    issuedAt: now,
    expiresAt: share.expiresAt,
    ownerParticipantId: share.ownerParticipantId ?? "",
    ownerKeyId: share.ownerKeyId,
    members,
    documents,
  });
  const signed = signRoster(body, identity.identity.privateKeyPem);
  await storeSignedRoster(share.localId, { number: share.rosterNumber, ...signed }, now);
  return signed;
}

/** The stored signed roster for the row's current number, signing it when it is missing or stale. */
async function currentSignedRoster(share: ShareRecord, now: number): Promise<SignedShareRoster | null> {
  if (share.rosterJson && share.rosterSignature) {
    try {
      const stored = JSON.parse(share.rosterJson) as { number?: unknown };
      if (stored.number === share.rosterNumber) {
        return { body: share.rosterJson, signature: share.rosterSignature };
      }
    } catch {
      // Re-signed below.
    }
  }
  return await signCurrentRoster(share, now);
}

/**
 * Push the current roster to one member. `reached` when it was accepted at
 * this number; `given_up` when the member of a closed share answered that the
 * share is closed, so nothing more is owed; `missed` when it is still owed.
 * `holdAck` leaves a reached push's ack for the caller to record: a
 * newcomer's first ack is written once its join is done (deliveries.ts).
 */
export async function pushRosterTo(
  share: ShareRecord,
  member: Pick<ShareRosterMember, "participantId" | "pushAttempts">,
  options: { now: number; welcome?: { requestId: string }; holdAck?: boolean },
): Promise<ShareDeliveryOutcome> {
  const signed = await currentSignedRoster(share, options.now);
  if (!signed) {
    return "missed";
  }
  const result = await postShareVerb(share.localId, member.participantId, "roster", {
    v: SHARE_WIRE_VERSION,
    kind: "roster",
    roster: signed,
    ...(options.welcome ? { welcome: options.welcome } : {}),
  });
  const accepted = result.ok && typeof result.body.accepted === "number" ? result.body.accepted : -1;
  if (accepted >= share.rosterNumber) {
    if (!options.holdAck) {
      await markRosterAcked(share.localId, member.participantId, share.rosterNumber);
    }
    return "reached";
  }
  // A member of a closed share that answers it is closed already holds the
  // final roster; only the answer was missed (security code review S2).
  if (share.state !== "active" && !result.ok && result.status === 403 && CLOSED_ANSWERS.has(result.reason)) {
    await giveUpRosterPush(share, member.participantId);
    return "given_up";
  }
  await markRosterPushMissed(share.localId, member.participantId, nextPushAt(member.pushAttempts, options.now));
  log.info(
    `evt=share-roster-push-missed share=${share.shareId} number=${share.rosterNumber} reason=${result.ok ? "not_accepted" : result.reason}`,
  );
  return "missed";
}

const CLOSED_ANSWERS: ReadonlySet<string> = new Set(["share_ended", "share_expired"]);

/** Stop owing a closed share's final roster to one member (S2). */
export async function giveUpRosterPush(share: ShareRecord, participantId: string): Promise<void> {
  await clearRosterPushOwed(share.localId, participantId);
  log.info(`evt=share-roster-push-given-up share=${share.shareId} number=${share.rosterNumber}`);
}

/** Push the current roster to every member but this instance and those named, four at a time. */
export async function pushRosterToMembers(
  shareLocalId: string,
  options: { now: number; except?: ReadonlySet<string> },
): Promise<void> {
  const share = getShareByLocalId(shareLocalId);
  if (!share || share.role !== "owner") {
    return;
  }
  const targets = listShareRoster(shareLocalId).filter(
    (member) => !member.isSelf && !options.except?.has(member.participantId),
  );
  for (let index = 0; index < targets.length; index += 4) {
    await Promise.all(
      targets.slice(index, index + 4).map((member) => pushRosterTo(share, member, { now: options.now })),
    );
  }
}

/** A current member's pull (finding 3): the stored signed roster. */
export async function answerRosterPull(share: ShareRecord, now: number): Promise<SignedShareRoster | null> {
  return await currentSignedRoster(share, now);
}

/**
 * The roster changed: sign the new number and record its push as owed to
 * everyone. The caller starts the sender (`startShareDeliveries`), which makes
 * the calls; nothing here waits for another instance (LOG.md, the ruling of
 * 2026-10-26 22:50, rule three).
 */
export async function publishShareRoster(shareLocalId: string, now: number): Promise<ShareRecord | null> {
  const share = getShareByLocalId(shareLocalId);
  if (!share) {
    return null;
  }
  await runShareTransaction((database) => markRosterPushDueInTransaction(database, shareLocalId, null, now));
  await signCurrentRoster(getShareByLocalId(shareLocalId) ?? share, now);
  return getShareByLocalId(shareLocalId);
}
