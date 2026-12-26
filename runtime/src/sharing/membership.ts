/**
 * The narrowing acts: rotate the link, end or expire a share, remove a member,
 * leave, and the owner taking a member's leave (lanes/core.md "Flows"; findings
 * 3, 19, 21, 25). Each writes in one transaction, moves the roster when the
 * roster changed and records the push owed to every member, writes its notice
 * with who acted, calls the files-and-wake hook, emits, and starts the
 * detached sender (`deliveries.ts`), which makes the calls (the removed member
 * is told too, so its side ends). None of them waits for another instance
 * (LOG.md, the ruling of 2026-10-26 22:50, rule three): the share tool calls
 * them from inside a turn.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { cancelShareRequestBell } from "./bell.js";
import { startShareDeliveries, tellRemovedShareMember } from "./deliveries.js";
import { emitSharesChanged } from "./events.js";
import { shareFilesHooks } from "./files-hooks.js";
import { mintShareLinkDigest } from "./link.js";
import { appendShareNotice, appendShareRequestEntry } from "./notices.js";
import { requestEntryAsker } from "./requests.js";
import { signCurrentRoster } from "./roster-push.js";
import {
  expirePendingShareRequestsInTransaction,
  findApprovedShareRequestForParticipant,
  getShareRequest,
} from "./store-requests.js";
import {
  bumpRosterNumberInTransaction,
  deleteRosterRowInTransaction,
  getShareRosterMember,
  markRosterPushDueInTransaction,
} from "./store-roster.js";
import type { ShareRecord } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction, updateShareInTransaction } from "./store.js";
import type { ShareNoticeBy, ShareRefusal } from "./types.js";

// Named in LOG.md's core surface as membership.ts's; it lives with the leave's sender now (owed-tells.ts).
export { deliverOwedLeave } from "./owed-tells.js";

const log = createSubsystemLogger("sharing");

function refuse(code: ShareRefusal["code"], message: string): ShareRefusal {
  return { ok: false, code, message };
}

/** Expire the pending requests' cards and take the bell down. */
async function closeExpiredRequests(share: ShareRecord, requestIds: readonly string[], now: number): Promise<void> {
  for (const requestId of requestIds) {
    const request = getShareRequest(requestId);
    if (request) {
      await appendShareRequestEntry({
        sessionKey: share.localSessionKey,
        data: {
          event: "expired",
          requestId,
          shareId: share.shareId,
          shareName: share.name,
          asker: requestEntryAsker(request),
          requestedAt: request.createdAt,
          expiresAt: share.expiresAt,
          answeredAt: now,
        },
        now,
      });
    }
  }
  if (requestIds.length > 0) {
    await cancelShareRequestBell(share.shareId);
  }
}

/** A new link: the generation moves, the old token dies, pending asks on it expire (Q12, finding 19). */
export async function rotateOwnedShareLink(
  share: ShareRecord,
  by: ShareNoticeBy,
  now: number,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  if (share.role !== "owner" || share.kind !== "files") {
    return refuse("not_owner", "Only the share's owner rotates its link.");
  }
  const generation = share.linkGeneration + 1;
  const digest = mintShareLinkDigest(share.shareId, generation);
  if (!digest) {
    return refuse("link_unavailable", "The link secret cannot be read on this instance.");
  }
  const expired = await runShareTransaction((database) => {
    updateShareInTransaction(
      database,
      share.localId,
      { linkGeneration: generation, linkDigest: digest, linkRotatedAt: now },
      now,
    );
    return expirePendingShareRequestsInTransaction(database, share.localId, now);
  });
  await closeExpiredRequests(share, expired, now);
  await appendShareNotice({
    sessionKey: share.localSessionKey,
    event: "link-rotated",
    shareId: share.shareId,
    shareName: share.name,
    by,
    ...(expired.length > 0 ? { detail: `${expired.length} pending join requests expired` } : {}),
    idempotencyKey: `share-notice:${share.shareId}:rotated:${generation}`,
    now,
  });
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  return { ok: true, share: getShareByLocalId(share.localId) ?? share };
}

/** End or expire a share this instance owns: the final roster says so to everyone. */
export async function closeOwnedShare(
  share: ShareRecord,
  state: "ended" | "expired",
  by: ShareNoticeBy,
  now: number,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  if (share.role !== "owner") {
    return refuse("not_owner", "Only the share's owner ends it.");
  }
  if (share.state === "ended" || share.state === "expired") {
    return { ok: true, share };
  }
  const expired = await runShareTransaction((database) => {
    updateShareInTransaction(database, share.localId, { state, endedAt: now }, now);
    bumpRosterNumberInTransaction(database, share.localId, now);
    if (share.kind === "files") {
      // The final roster is owed to everyone; the `chat` kind has none (U9).
      markRosterPushDueInTransaction(database, share.localId, null, now);
    }
    return expirePendingShareRequestsInTransaction(database, share.localId, now);
  });
  await closeExpiredRequests(share, expired, now);
  const closed = getShareByLocalId(share.localId) ?? share;
  if (closed.kind === "files") {
    await signCurrentRoster(closed, now);
  }
  await appendShareNotice({
    sessionKey: share.localSessionKey,
    event: state === "ended" ? "share-ended" : "share-expired",
    shareId: share.shareId,
    shareName: share.name,
    by,
    idempotencyKey: `share-notice:${share.shareId}:${state}`,
    now,
  });
  await shareFilesHooks().onShareEnded({ shareLocalId: share.localId });
  if (closed.kind === "files") {
    startShareDeliveries(share.localId, now);
  }
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  return { ok: true, share: getShareByLocalId(share.localId) ?? closed };
}

/** Take a member off the roster: by the owner's removal, or on the member's own leave. */
async function dropMember(
  share: ShareRecord,
  participantId: string,
  event: "member-removed" | "member-left",
  by: ShareNoticeBy,
  now: number,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  const member = getShareRosterMember(share.localId, participantId);
  if (!member) {
    return refuse("member_not_found", "That member is not on the share.");
  }
  if (member.isOwner || member.isSelf) {
    return refuse("cannot_remove_owner", "The owner cannot be removed from its own share.");
  }
  await runShareTransaction((database) => {
    deleteRosterRowInTransaction(database, share.localId, participantId);
    bumpRosterNumberInTransaction(database, share.localId, now);
    markRosterPushDueInTransaction(database, share.localId, null, now);
  });
  const updated = getShareByLocalId(share.localId) ?? share;
  const signed = await signCurrentRoster(updated, now);
  if (event === "member-removed" && signed) {
    // The removed member is off the roster, so it is told at the address it had, once. One never
    // reached is still `asked` there and takes the roster only with its approved request's welcome;
    // with it, this roster, which no longer names it, ends its ask (the Opus review of the live fixes, R5).
    const welcome =
      member.ackedRosterNumber === 0 ? findApprovedShareRequestForParticipant(share.localId, participantId) : null;
    tellRemovedShareMember({
      address: member.address,
      shareId: share.shareId,
      signed,
      ...(welcome ? { welcome: { requestId: welcome.requestId } } : {}),
    });
  }
  await appendShareNotice({
    sessionKey: share.localSessionKey,
    event,
    shareId: share.shareId,
    shareName: share.name,
    by,
    member,
    ...(by === "member" ? { causedBy: member.keyId } : {}),
    idempotencyKey: `share-notice:${share.shareId}:${event}:${participantId}:${updated.rosterNumber}`,
    now,
  });
  await shareFilesHooks().onShareMemberGone({ shareLocalId: share.localId, participantId, senderKey: member.keyId });
  startShareDeliveries(share.localId, now);
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  return { ok: true, share: getShareByLocalId(share.localId) ?? updated };
}

export async function removeOwnedShareMember(
  share: ShareRecord,
  participantId: string,
  by: ShareNoticeBy,
  now: number,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  if (share.role !== "owner") {
    return refuse("not_owner", "Only the share's owner removes a member.");
  }
  return await dropMember(share, participantId, "member-removed", by, now);
}

/** The owner side of a member's signed leave. */
export async function receiveShareLeave(share: ShareRecord, participantId: string, now: number): Promise<void> {
  const result = await dropMember(share, participantId, "member-left", "member", now);
  if (!result.ok) {
    log.info(`evt=share-leave-ignored share=${share.shareId} reason=${result.code}`);
  }
}

/** Leave a share this instance is a member of; the owner is told, and the tell is owed until it lands. */
export async function leaveMemberShare(
  share: ShareRecord,
  by: ShareNoticeBy,
  now: number,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  if (share.role !== "member") {
    return refuse("not_member", "The owner ends a share; it does not leave it.");
  }
  if (share.state === "left") {
    return { ok: true, share };
  }
  const wasAsked = share.state === "asked";
  await runShareTransaction((database) =>
    updateShareInTransaction(
      database,
      share.localId,
      // Each leave is told afresh, whatever an earlier one settled: its answer may have been written after a new ask.
      { state: "left", endedAt: now, leaveNextAt: now, leaveAttempts: 0, leaveSettledAt: null },
      now,
    ),
  );
  const left = getShareByLocalId(share.localId) ?? share;
  await appendShareNotice({
    sessionKey: share.localSessionKey ?? share.askedFromSessionKey,
    event: "left",
    shareId: share.shareId,
    shareName: share.name,
    by,
    idempotencyKey: `share-notice:${share.shareId}:left:${now}`,
    now,
  });
  await shareFilesHooks().onShareEnded({ shareLocalId: share.localId });
  if (!wasAsked) {
    // The owner is told by the sender; an ask nobody answered has no owner to tell yet.
    startShareDeliveries(share.localId, now);
  }
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey ?? share.askedFromSessionKey });
  return { ok: true, share: getShareByLocalId(share.localId) ?? left };
}
