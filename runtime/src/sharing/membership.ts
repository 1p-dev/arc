/**
 * The narrowing acts: rotate the link, end or expire a share, remove a member,
 * leave, and the owner taking a member's leave (lanes/core.md "Flows"; findings
 * 3, 19, 21, 25). Each writes in one transaction, moves the roster when the
 * roster changed, pushes it (to the removed member too, so its side ends),
 * writes its notice with who acted, calls the files-and-wake hook and emits.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { cancelShareRequestBell } from "./bell.js";
import { postShareVerbToAddress } from "./client.js";
import { nextPushAt } from "./decide.js";
import { emitSharesChanged } from "./events.js";
import { shareFilesHooks } from "./files-hooks.js";
import { mintShareLinkDigest } from "./link.js";
import { appendShareNotice, appendShareRequestEntry } from "./notices.js";
import { requestEntryAsker } from "./requests.js";
import { pushRosterToMembers, signCurrentRoster } from "./roster-push.js";
import { expirePendingShareRequestsInTransaction, getShareRequest } from "./store-requests.js";
import { bumpRosterNumberInTransaction, deleteRosterRowInTransaction, getShareRosterMember } from "./store-roster.js";
import type { ShareRecord } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction, updateShareInTransaction } from "./store.js";
import { SHARE_LEAVE_GIVE_UP_MS, SHARE_WIRE_VERSION, type ShareNoticeBy, type ShareRefusal } from "./types.js";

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
    return expirePendingShareRequestsInTransaction(database, share.localId, now);
  });
  await closeExpiredRequests(share, expired, now);
  const closed = getShareByLocalId(share.localId) ?? share;
  if (closed.kind === "files") {
    await signCurrentRoster(closed, now);
    await pushRosterToMembers(closed.localId, { now });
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
  });
  const updated = getShareByLocalId(share.localId) ?? share;
  const signed = await signCurrentRoster(updated, now);
  await pushRosterToMembers(updated.localId, { now });
  if (event === "member-removed" && signed) {
    // The removed member is off the roster, so it is told at the address it had, once.
    await postShareVerbToAddress({
      address: member.address,
      shareId: share.shareId,
      verb: "roster",
      body: { v: SHARE_WIRE_VERSION, kind: "roster", roster: signed },
    });
  }
  await appendShareNotice({
    sessionKey: share.localSessionKey,
    event,
    shareId: share.shareId,
    shareName: share.name,
    by,
    member,
    idempotencyKey: `share-notice:${share.shareId}:${event}:${participantId}:${updated.rosterNumber}`,
    now,
  });
  await shareFilesHooks().onShareMemberGone({ shareLocalId: share.localId, participantId, senderKey: member.keyId });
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

/** Try the owed leave once more; settled on an answer or after seven days. */
export async function deliverOwedLeave(share: ShareRecord, now: number): Promise<void> {
  const result = await postShareVerbToAddress({
    address: share.ownerAddress,
    shareId: share.shareId,
    verb: "leave",
    body: { v: SHARE_WIRE_VERSION, at: now },
  });
  const settled =
    result.ok || result.reason === "not_on_roster" || now - (share.endedAt ?? now) >= SHARE_LEAVE_GIVE_UP_MS;
  await runShareTransaction((database) =>
    updateShareInTransaction(
      database,
      share.localId,
      settled
        ? { leaveSettledAt: now, leaveNextAt: null, leaveAttempts: share.leaveAttempts + 1 }
        : { leaveAttempts: share.leaveAttempts + 1, leaveNextAt: nextPushAt(share.leaveAttempts, now) },
      now,
    ),
  );
  if (!result.ok && settled) {
    log.info(`evt=share-leave-given-up share=${share.shareId}`);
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
    updateShareInTransaction(database, share.localId, { state: "left", endedAt: now, leaveNextAt: now }, now),
  );
  const left = getShareByLocalId(share.localId) ?? share;
  if (!wasAsked) {
    await deliverOwedLeave(left, now);
  }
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
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey ?? share.askedFromSessionKey });
  return { ok: true, share: getShareByLocalId(share.localId) ?? left };
}
