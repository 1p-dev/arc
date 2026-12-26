/**
 * Join requests on the owner's side (D6, findings 14, 19, 20, 21, 30): the ask
 * a link holder makes, and the person's answer.
 *
 * The ask is no existence oracle: every way of not reaching a real request
 * (an unknown, rotated, ended or expired token, another kind's, a share at its
 * pending cap, a sixth pending ask from one client address) answers the same
 * `waiting` with a derived decoy and writes nothing. A refusal sticks for its
 * key and link generation; a key on the roster gets its approved request back
 * and is owed its first roster again, with that request's welcome. Nothing is fetched from, or sent to, the
 * asker's address before a person approves.
 */

import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { cancelShareRequestBell, ringShareRequestBell } from "./bell.js";
import { shareStateAt } from "./decide.js";
import { emitSharesChanged } from "./events.js";
import { findShareByToken } from "./link.js";
import { appendShareRequestEntry } from "./notices.js";
import { namesThisInstance } from "./own-host.js";
import {
  countPendingShareRequests,
  findShareRequestByKey,
  getShareRequest,
  insertPendingShareRequestInTransaction,
} from "./store-requests.js";
import { findShareRosterMemberByKey, markFirstRosterDueAgainInTransaction } from "./store-roster.js";
import type { ShareRecord, ShareRequestRecord } from "./store-rows.js";
import { claimShareRequestBell, runShareTransaction } from "./store.js";
import {
  SHARE_MAX_PENDING_PER_CLIENT_ADDRESS,
  SHARE_MAX_PENDING_REQUESTS,
  SHARE_REQUEST_BELL_QUIET_MS,
  shareKeyFingerprint,
  type ShareRequestEntryData,
} from "./types.js";
import type { ShareAskBody } from "./wire.js";

const log = createSubsystemLogger("sharing");

/**
 * What the ask route answers: a real request or the decoy, indistinguishable on
 * the wire, or a refused address, which is decided before the token is read
 * and so says nothing about the link.
 */
export type ShareAskOutcome =
  | { kind: "real"; requestId: string; shareId: string }
  | { kind: "decoy" }
  | { kind: "refused"; reason: "bad_address" };

function hostOf(address: string): string {
  try {
    // `host`, never `hostname`: the port is part of what a person approves (the Fable review, LAN-2).
    return new URL(address).host;
  } catch {
    return address;
  }
}

export function requestEntryAsker(
  request: Pick<ShareRequestRecord, "profile" | "agent" | "askerAddress" | "askerKeyId" | "claimedSender">,
): ShareRequestEntryData["asker"] {
  return {
    displayName: request.profile.displayName,
    installation: request.profile.installation,
    agentName: request.agent.name,
    host: hostOf(request.askerAddress),
    keyFingerprint: shareKeyFingerprint(request.askerKeyId),
    claimedSender: request.claimedSender,
    avatarUrl: null,
  };
}

/**
 * The owner's half of an ask, after the route proved the asker's key. The
 * route answers a decoy for every outcome but `real`.
 */
export async function receiveShareAsk(params: {
  token: string;
  askerKeyId: string;
  body: ShareAskBody;
  clientAddress: string | null;
  now: number;
}): Promise<ShareAskOutcome> {
  // A member is another instance, never this one (the Fable review of the LAN
  // reach, LAN-2): this instance's own host on another port would carry the
  // share calls to another service on this box. Before the token is read, so
  // the refusal is the same for every link, and before any row is written.
  if (namesThisInstance(params.body.address)) {
    log.info("evt=share-ask-refused reason=own_host");
    return { kind: "refused", reason: "bad_address" };
  }
  const share = findShareByToken(params.token);
  if (!share || shareStateAt(share, params.now) !== "active") {
    return { kind: "decoy" };
  }
  // On the roster already: the approval stands. The same approved request, and its first roster is owed again.
  const member = findShareRosterMemberByKey(share.localId, params.askerKeyId);
  if (member && !member.isSelf) {
    const approved = findShareRequestByKey({
      shareLocalId: share.localId,
      askerKeyId: params.askerKeyId,
      state: "approved",
    });
    await runShareTransaction((database) =>
      markFirstRosterDueAgainInTransaction(database, share.localId, member.participantId, params.now),
    );
    return approved ? { kind: "real", requestId: approved.requestId, shareId: share.shareId } : { kind: "decoy" };
  }
  // A refusal sticks for this key and this link generation (finding 19).
  const refused = findShareRequestByKey({
    shareLocalId: share.localId,
    askerKeyId: params.askerKeyId,
    state: "refused",
    linkGeneration: share.linkGeneration,
  });
  if (refused) {
    return { kind: "real", requestId: refused.requestId, shareId: share.shareId };
  }
  const pending = findShareRequestByKey({
    shareLocalId: share.localId,
    askerKeyId: params.askerKeyId,
    state: "pending",
  });
  if (pending) {
    return { kind: "real", requestId: pending.requestId, shareId: share.shareId };
  }
  if (
    countPendingShareRequests(share.localId) >= SHARE_MAX_PENDING_REQUESTS ||
    (params.clientAddress !== null &&
      countPendingShareRequests(share.localId, params.clientAddress) >= SHARE_MAX_PENDING_PER_CLIENT_ADDRESS)
  ) {
    log.info(`evt=share-ask-capped share=${share.shareId}`);
    return { kind: "decoy" };
  }
  const inserted = await runShareTransaction((database) =>
    insertPendingShareRequestInTransaction(database, {
      requestId: randomUUID(),
      shareLocalId: share.localId,
      linkGeneration: share.linkGeneration,
      askerKeyId: params.askerKeyId,
      askerPublicKey: params.body.publicKey,
      askerAddress: params.body.address,
      clientAddress: params.clientAddress,
      profile: params.body.profile,
      agent: params.body.agent,
      claimedSender: params.body.claimedSender,
      now: params.now,
    }),
  );
  if (inserted.created) {
    // After the answer, not before it: the route answers a real ask and a decoy
    // behind one floor, and the card and the bell must not stretch the real one.
    void announceNewRequest(share, inserted.requestId, params.now).catch((error: unknown) => {
      log.warn(`evt=share-request-announce-failed share=${share.shareId}: ${String(error)}`);
    });
  }
  return { kind: "real", requestId: inserted.requestId, shareId: share.shareId };
}

/** The card in the owner's chat, the bell once per quiet period, and the event. The owner's agent is not woken. */
async function announceNewRequest(share: ShareRecord, requestId: string, now: number): Promise<void> {
  const request = getShareRequest(requestId);
  if (!request) {
    return;
  }
  await appendShareRequestEntry({
    sessionKey: share.localSessionKey,
    data: {
      event: "requested",
      requestId,
      shareId: share.shareId,
      shareName: share.name,
      asker: requestEntryAsker(request),
      requestedAt: request.createdAt,
      expiresAt: share.expiresAt,
    },
    now,
  });
  if (await claimShareRequestBell(share.localId, now, SHARE_REQUEST_BELL_QUIET_MS)) {
    await ringShareRequestBell({
      shareId: share.shareId,
      shareName: share.name,
      agentId: share.agentId,
      sessionKey: share.localSessionKey,
      pending: countPendingShareRequests(share.localId),
    });
  }
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
}

/** After an answer: take the bell down when nothing is left pending. */
export async function settleShareRequestBell(share: ShareRecord): Promise<void> {
  if (countPendingShareRequests(share.localId) === 0) {
    await cancelShareRequestBell(share.shareId);
  }
}
