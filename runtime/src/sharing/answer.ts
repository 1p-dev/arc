/**
 * A person's answer to a join request (D6; findings 2, 14, 20, 21, 30).
 *
 * Approve: one write takes the request, puts the asker on the roster under a
 * fresh participant id no row of the share has held, and moves the roster
 * number; then the roster goes to the newcomer alone with its welcome, and
 * only once it acks do the others hear of it, its face get fetched and
 * files-and-wake offer it the documents. Refuse: the request stays as the
 * sticky record for that key and link generation, and one refusal goes to the
 * asker's address now and one more at the next sweep, then nothing.
 */

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { postShareVerbToAddress } from "./client.js";
import { isShareLive } from "./decide.js";
import { emitSharesChanged } from "./events.js";
import { fetchShareMemberFace } from "./faces.js";
import { shareFilesHooks } from "./files-hooks.js";
import { appendShareNotice, appendShareRequestEntry } from "./notices.js";
import { requestEntryAsker, settleShareRequestBell } from "./requests.js";
import { pushRosterTo, pushRosterToMembers, signCurrentRoster } from "./roster-push.js";
import { answerShareRequestInTransaction, getShareRequest, recordShareRefusalAttempt } from "./store-requests.js";
import {
  bumpRosterNumberInTransaction,
  getShareRosterMember,
  insertRosterRowInTransaction,
  listShareRoster,
  markRosterPushDueInTransaction,
} from "./store-roster.js";
import type { ShareRecord, ShareRequestRecord } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction } from "./store.js";
import { SHARE_MAX_MEMBERS, SHARE_WIRE_VERSION, type ShareRefusal, type ShareRequestEntryEvent } from "./types.js";

const log = createSubsystemLogger("sharing");

export type ShareAnswerResult = { ok: true; request: ShareRequestRecord; share: ShareRecord } | ShareRefusal;

function refuse(code: ShareRefusal["code"], message: string): ShareRefusal {
  return { ok: false, code, message };
}

/** A participant id no roster row and no request of this share has held (finding 2). */
function freshParticipantId(database: DatabaseSync, shareLocalId: string): string {
  for (;;) {
    const candidate = randomUUID();
    const held =
      database
        .prepare("SELECT 1 FROM share_roster WHERE share_local_id = ? AND participant_id = ?")
        .get(shareLocalId, candidate) ??
      database
        .prepare("SELECT 1 FROM share_requests WHERE share_local_id = ? AND participant_id = ?")
        .get(shareLocalId, candidate);
    if (!held) {
      return candidate;
    }
  }
}

async function lifecycleEntry(
  share: ShareRecord,
  request: ShareRequestRecord,
  event: ShareRequestEntryEvent,
  now: number,
) {
  await appendShareRequestEntry({
    sessionKey: share.localSessionKey,
    data: {
      event,
      requestId: request.requestId,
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

/** Send one refusal to the asker's address; settled on success or on the last attempt. */
export async function deliverShareRefusal(
  share: ShareRecord,
  request: ShareRequestRecord,
  now: number,
  lastAttempt: boolean,
) {
  const result = await postShareVerbToAddress({
    address: request.askerAddress,
    shareId: share.shareId,
    verb: "roster",
    body: { v: SHARE_WIRE_VERSION, kind: "refused", requestId: request.requestId },
  });
  await recordShareRefusalAttempt(request.requestId, { settled: result.ok || lastAttempt, now });
  if (!result.ok && lastAttempt) {
    log.info(`evt=share-refusal-given-up share=${share.shareId}`);
  }
}

/** Approve or refuse a pending request. The caller has checked the person (`requirePerson`). */
export async function answerPendingShareRequest(params: {
  requestId: string;
  answer: "approve" | "refuse";
  now: number;
}): Promise<ShareAnswerResult> {
  const request = getShareRequest(params.requestId);
  const share = request ? getShareByLocalId(request.shareLocalId) : null;
  if (!request || !share || share.role !== "owner") {
    return refuse("request_not_found", "No such join request.");
  }
  if (request.state === "expired") {
    return refuse("request_expired", "That request expired.");
  }
  if (request.state !== "pending") {
    return refuse("request_answered", "That request was already answered.");
  }
  if (!isShareLive(share, params.now)) {
    return refuse("share_not_live", "The share has ended or expired.");
  }
  return params.answer === "approve"
    ? await approve(share, request, params.now)
    : await refuseRequest(share, request, params.now);
}

async function approve(share: ShareRecord, request: ShareRequestRecord, now: number): Promise<ShareAnswerResult> {
  if (listShareRoster(share.localId).length >= SHARE_MAX_MEMBERS) {
    return refuse("roster_full", `A share holds at most ${SHARE_MAX_MEMBERS} members.`);
  }
  const participantId = await runShareTransaction((database) => {
    const id = freshParticipantId(database, share.localId);
    if (!answerShareRequestInTransaction(database, request.requestId, { state: "approved", participantId: id, now })) {
      return null;
    }
    insertRosterRowInTransaction(database, share.localId, {
      participantId: id,
      keyId: request.askerKeyId,
      publicKey: request.askerPublicKey,
      address: request.askerAddress,
      profile: request.profile,
      agent: request.agent,
      isOwner: false,
      isSelf: false,
      joinedAt: now,
    });
    bumpRosterNumberInTransaction(database, share.localId, now);
    markRosterPushDueInTransaction(database, share.localId, id, now);
    return id;
  });
  if (!participantId) {
    return refuse("request_answered", "That request was already answered.");
  }
  const current = getShareByLocalId(share.localId) ?? share;
  await signCurrentRoster(current, now);
  const signedShare = getShareByLocalId(share.localId) ?? current;
  const member = getShareRosterMember(share.localId, participantId);
  const reached = member
    ? await pushRosterTo(signedShare, member, { now, welcome: { requestId: request.requestId } })
    : false;
  const answered = getShareRequest(request.requestId) ?? request;
  await lifecycleEntry(signedShare, answered, "approved", now);
  await settleShareRequestBell(signedShare);
  if (member) {
    // O1: the approval says whether the member's instance was reached; the
    // joined line waits for its first roster ack (`onNewMemberAcked`), which a
    // missed push leaves to the sweep.
    await appendShareNotice({
      sessionKey: signedShare.localSessionKey,
      event: "member-approved",
      shareId: signedShare.shareId,
      shareName: signedShare.name,
      by: "operator",
      member,
      detail: reached
        ? "their instance has the roster"
        : "their instance has not been reached yet; a joined line follows when it confirms",
      idempotencyKey: `share-notice:${signedShare.shareId}:member-approved:${participantId}`,
      now,
    });
  }
  if (reached) {
    await onNewMemberAcked(signedShare, participantId, now);
  }
  emitSharesChanged({ shareId: signedShare.shareId, sessionKey: signedShare.localSessionKey });
  return { ok: true, request: answered, share: signedShare };
}

/**
 * The newcomer acked its first roster (finding 20): only now do the others
 * hear of it, its face is fetched from its roster address (finding 14), and
 * files-and-wake offers it the documents, and the owner's chat reads that it
 * joined (O1).
 */
export async function onNewMemberAcked(share: ShareRecord, participantId: string, now: number): Promise<void> {
  await pushRosterToMembers(share.localId, { now, except: new Set([participantId]) });
  const member = getShareRosterMember(share.localId, participantId);
  if (member) {
    void fetchShareMemberFace(share, member);
    await appendShareNotice({
      sessionKey: share.localSessionKey,
      event: "member-joined",
      shareId: share.shareId,
      shareName: share.name,
      by: "operator",
      member,
      idempotencyKey: `share-notice:${share.shareId}:member-joined:${participantId}`,
      now,
    });
  }
  await shareFilesHooks().onShareMemberApproved({ shareLocalId: share.localId, participantId });
}

async function refuseRequest(share: ShareRecord, request: ShareRequestRecord, now: number): Promise<ShareAnswerResult> {
  const answered = await runShareTransaction((database) =>
    answerShareRequestInTransaction(database, request.requestId, { state: "refused", now }),
  );
  if (!answered) {
    return refuse("request_answered", "That request was already answered.");
  }
  const refused = getShareRequest(request.requestId) ?? request;
  await deliverShareRefusal(share, refused, now, false);
  await lifecycleEntry(share, refused, "refused", now);
  await settleShareRequestBell(share);
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  return { ok: true, request: getShareRequest(request.requestId) ?? refused, share };
}
