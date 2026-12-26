/**
 * What each member verb does once the route has proved the sender against the
 * roster (lanes/core.md "Wire"). Each answers the JSON body the route sends,
 * or a wire refusal; none of them reads the request again.
 */

import { deliverPassiveRemoteInput } from "../agents/session-input/passive-remote-input.js";
import { shareFilesHooks } from "./files-hooks.js";
import { keepShareMessage } from "./kept-messages.js";
import { shareMemberProvenance } from "./labels.js";
import { SHARE_MEMBER_INPUT } from "./member-input.js";
import { receiveShareLeave } from "./membership.js";
import { noteShareTouched, receiveSharePresence } from "./presence.js";
import { answerRosterPull } from "./roster-push.js";
import { receiveRosterOnMember, receiveShareRefusal } from "./roster-receive.js";
import type { ShareRecord, ShareRosterMember } from "./store-rows.js";
import { SHARE_WIRE_VERSION, type ShareWireRefusal } from "./types.js";
import type { ShareAnnounceBody, ShareFetchBody, ShareMessageBody, ShareRosterVerb } from "./wire.js";

export type VerbAnswer =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; reason: ShareWireRefusal; extra?: Record<string, unknown> };

const NOT_ON_ROSTER: VerbAnswer = { ok: false, status: 401, reason: "not_on_roster" };

export async function handleRosterVerb(
  share: ShareRecord,
  sender: ShareRosterMember | null,
  verb: ShareRosterVerb,
  now: number,
): Promise<VerbAnswer> {
  if (share.role === "owner") {
    // On the owner's row the only roster verb is a current member's pull.
    if (verb.kind !== "pull" || !sender) {
      return NOT_ON_ROSTER;
    }
    const roster = await answerRosterPull(share, now);
    return roster ? { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true, roster } } : NOT_ON_ROSTER;
  }
  // On a member's row only the owner writes: a member's roster, and a pull to a member, are refused alike.
  if ((sender && !sender.isOwner) || verb.kind === "pull") {
    return NOT_ON_ROSTER;
  }
  if (verb.kind === "refused") {
    await receiveShareRefusal(share, verb.requestId, now);
    return { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true } };
  }
  if (share.state === "asked" && verb.welcome?.requestId !== share.requestId) {
    return NOT_ON_ROSTER;
  }
  const result = await receiveRosterOnMember({ share, signed: verb.roster, now });
  if (!result.ok) {
    return { ok: false, status: 400, reason: "bad_roster" };
  }
  return { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true, accepted: result.accepted } };
}

export async function handleAnnounceVerb(
  share: ShareRecord,
  sender: ShareRosterMember,
  announce: ShareAnnounceBody,
  bytes: number,
  now: number,
): Promise<VerbAnswer> {
  if (announce.kind === "presence") {
    // The receiver's clock, never the sender's `at` (security code review W-5):
    // a note dated in 2100 would otherwise hold last_active_at there for good,
    // as the leave verb already ignores its body's `at`.
    receiveSharePresence({
      shareLocalId: share.localId,
      participantId: sender.participantId,
      turn: announce.body.turn,
      at: now,
    });
    return { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true } };
  }
  const admitted = shareFilesHooks().admitShareArrival({ share, sender, kind: "send", bytes });
  if (!admitted.ok) {
    return { ok: false, status: 429, reason: "busy" };
  }
  const answer = await shareFilesHooks().onShareSendAnnounced({ share, sender, body: announce.body });
  return answer.ok
    ? { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true, verdict: answer.verdict } }
    : { ok: false, status: 400, reason: answer.reason };
}

export async function handleMessageVerb(
  share: ShareRecord,
  sender: ShareRosterMember,
  message: ShareMessageBody,
  bytes: number,
): Promise<VerbAnswer> {
  const sessionKey = share.localSessionKey;
  if (!sessionKey) {
    return NOT_ON_ROSTER;
  }
  const admitted = shareFilesHooks().admitShareArrival({ share, sender, kind: "message", bytes });
  if (!admitted.ok) {
    return { ok: false, status: 429, reason: "busy" };
  }
  const words = {
    sessionKey,
    text: message.text,
    provenance: shareMemberProvenance(share.shareId, sender),
    idempotencyKey: `share-message:${share.shareId}:${sender.participantId}:${message.messageId}`,
  };
  const outcome = await deliverPassiveRemoteInput({
    ...words,
    kept: keepShareMessage({ ...words, shareLocalId: share.localId }, Date.now()),
    principal: "share",
    mayInject: () => shareFilesHooks().reserveShareInjection({ sessionKey, senderKey: sender.keyId }),
    shareMember: SHARE_MEMBER_INPUT.shareMember,
  });
  if (outcome === "steered") {
    noteShareTouched({ sessionKey, shareLocalId: share.localId });
  }
  const verdict = await shareFilesHooks().noteShareArrival({
    sessionKey,
    shareLocalId: share.localId,
    senderParticipantId: sender.participantId,
    kind: "message",
    steered: outcome === "steered",
    bytes,
  });
  return { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true, verdict } };
}

export async function handleFetchVerb(
  share: ShareRecord,
  sender: ShareRosterMember,
  fetch: ShareFetchBody,
): Promise<VerbAnswer> {
  const answer = await shareFilesHooks().onShareFetchAsked({
    share,
    sender,
    body: { requestId: fetch.requestId, filename: fetch.filename },
  });
  if (answer.ok) {
    return { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true, sendId: answer.sendId } };
  }
  return {
    ok: false,
    status: 400,
    reason: answer.reason,
    ...(answer.lastSentSha256 ? { extra: { lastSentSha256: answer.lastSentSha256 } } : {}),
  };
}

export async function handleLeaveVerb(share: ShareRecord, sender: ShareRosterMember, now: number): Promise<VerbAnswer> {
  await receiveShareLeave(share, sender.participantId, now);
  return { ok: true, body: { v: SHARE_WIRE_VERSION, ok: true } };
}
