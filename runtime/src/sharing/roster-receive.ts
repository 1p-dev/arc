/**
 * The member side of the roster: the first roster that names this instance
 * (joining), every later one (members and documents moving, removal, the end),
 * the owner's refusal, and the pull a member makes when a body tells it a
 * newer roster exists (findings 1 to 4, 20, 22, 26; D11; A45).
 *
 * Every roster passes `checkRosterBody` against the owner key this row holds
 * before a row moves; an older or equal number changes nothing.
 */

import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveShareAgent } from "./agent.js";
import { ringShareJoinedBell } from "./bell.js";
import { memberShareChatFor } from "./chat.js";
import { postShareVerb } from "./client.js";
import { emitSharesChanged } from "./events.js";
import { fetchShareMemberFace } from "./faces.js";
import { shareFilesHooks } from "./files-hooks.js";
import { shareAllowsPlainHttp } from "./link.js";
import { appendShareNotice } from "./notices.js";
import { namesThisInstance } from "./own-host.js";
import { shareCopyPath, shareTag } from "./paths.js";
import { checkRosterBody, type ShareRosterBody, type ShareRosterBodyMember } from "./roster.js";
import { replaceOwnerDocumentsInTransaction } from "./store-documents.js";
import {
  listShareRoster,
  replaceRosterRowsInTransaction,
  setReceivedRosterInTransaction,
  type NewRosterRow,
} from "./store-roster.js";
import type { ShareRecord } from "./store-rows.js";
import { getShareByLocalId, listShares, runShareTransaction, updateShareInTransaction } from "./store.js";
import { SHARE_WIRE_VERSION, type ShareNoticeEvent } from "./types.js";
import { readShareRosterVerb, type SignedShareRoster } from "./wire.js";

const log = createSubsystemLogger("sharing");

export type RosterReceiveResult =
  | { ok: true; accepted: number }
  | { ok: false; reason: "bad_roster" | "duplicate_share_tag" | "agent_not_eligible" };

function rowsFrom(body: ShareRosterBody, selfKeyId: string): NewRosterRow[] {
  return body.members.map((member) => ({
    participantId: member.participantId,
    keyId: member.keyId,
    publicKey: member.publicKey,
    address: member.address,
    profile: member.profile,
    agent: member.agent,
    isOwner: member.isOwner,
    isSelf: member.keyId === selfKeyId,
    joinedAt: member.joinedAt,
  }));
}

/** Whether another share this instance holds would share this one's folder (finding 4). */
export function collidesWithHeldShareTag(share: Pick<ShareRecord, "localId" | "ownerKeyId" | "shareId">): boolean {
  const tag = shareTag(share.ownerKeyId, share.shareId);
  return listShares().some((held) => held.localId !== share.localId && shareTag(held.ownerKeyId, held.shareId) === tag);
}

const DOCUMENT_EVENTS: Record<string, ShareNoticeEvent> = {
  on: "document-on",
  off: "document-off",
  dropped: "document-dropped",
};

async function join(
  share: ShareRecord,
  body: ShareRosterBody,
  signed: SignedShareRoster,
  self: ShareRosterBodyMember,
  selfKeyId: string,
  now: number,
): Promise<RosterReceiveResult> {
  if (collidesWithHeldShareTag(share)) {
    return { ok: false, reason: "duplicate_share_tag" };
  }
  const agent = resolveShareAgent(share.agentId);
  if (!agent.ok) {
    log.warn(`evt=share-join-agent-refused share=${share.shareId}`);
    return { ok: false, reason: "agent_not_eligible" };
  }
  const { sessionKey } = await memberShareChatFor({
    agentId: agent.agentId,
    title: body.name,
    askedFromSessionKey: share.askedFromSessionKey,
  });
  await runShareTransaction((database) => {
    updateShareInTransaction(
      database,
      share.localId,
      {
        state: "active",
        localSessionKey: sessionKey,
        selfParticipantId: self.participantId,
        ownerParticipantId: body.owner.participantId,
        name: body.name,
        expiresAt: body.expiresAt,
      },
      now,
    );
    setReceivedRosterInTransaction(database, share.localId, { number: body.number, ...signed }, now);
    replaceRosterRowsInTransaction(database, share.localId, rowsFrom(body, selfKeyId));
    replaceOwnerDocumentsInTransaction(database, {
      shareLocalId: share.localId,
      ownerParticipantId: body.owner.participantId,
      documents: body.documents,
      local: (filename) => ({
        workspaceId: agent.workspaceId,
        path: shareCopyPath(share.ownerKeyId, share.shareId, filename),
      }),
      now,
    });
  });
  // The share chat, and the chat the ask came from when it is another one.
  for (const chat of new Set([sessionKey, share.askedFromSessionKey].filter((key): key is string => !!key))) {
    await appendShareNotice({
      sessionKey: chat,
      event: "joined",
      shareId: share.shareId,
      shareName: body.name,
      by: "owner",
      documents: body.documents.map((doc) => ({ filename: doc.filename })),
      idempotencyKey: `share-notice:${share.shareId}:joined:${chat}`,
      now,
    });
  }
  await ringShareJoinedBell({ shareId: share.shareId, shareName: body.name, agentId: agent.agentId, sessionKey });
  emitSharesChanged({ shareId: share.shareId, sessionKey });
  await shareFilesHooks().onShareJoined({ shareLocalId: share.localId, sessionKey });
  for (const member of body.members) {
    if (member.keyId !== selfKeyId) {
      void fetchShareMemberFace({ localId: share.localId, shareId: share.shareId }, { ...member, isSelf: false });
    }
  }
  return { ok: true, accepted: body.number };
}

async function endHere(
  share: ShareRecord,
  body: ShareRosterBody,
  signed: SignedShareRoster,
  state: "removed" | "ended" | "expired",
  now: number,
): Promise<RosterReceiveResult> {
  await runShareTransaction((database) => {
    updateShareInTransaction(database, share.localId, { state, endedAt: now }, now);
    setReceivedRosterInTransaction(database, share.localId, { number: body.number, ...signed }, now);
  });
  const event: ShareNoticeEvent = state === "removed" ? "removed" : state === "ended" ? "share-ended" : "share-expired";
  await appendShareNotice({
    sessionKey: share.localSessionKey,
    event,
    shareId: share.shareId,
    shareName: share.name,
    by: "owner",
    idempotencyKey: `share-notice:${share.shareId}:${event}`,
    now,
  });
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  await shareFilesHooks().onShareEnded({ shareLocalId: share.localId });
  return { ok: true, accepted: body.number };
}

/**
 * An ask the owner approved but had not reached when the share closed (the
 * second live journey, F4), or when the owner removed this instance (the Opus
 * review of the live fixes, R5): the closing roster ends the ask, recorded on
 * the asked row with its members, with one line in the chat the ask was made
 * from. It is no join: no share chat, no joined line or bell, no files hook,
 * no faces. The members are kept so the owner's next push of a closed share's
 * roster is answered `share_ended` (or `share_expired`), on which it stops
 * owing it (security code review S2); a removed row answers every call as a
 * stranger, as one removed after joining does.
 */
async function endAsk(
  share: ShareRecord,
  body: ShareRosterBody,
  signed: SignedShareRoster,
  state: "ended" | "expired" | "removed",
  selfKeyId: string,
  now: number,
): Promise<RosterReceiveResult> {
  await runShareTransaction((database) => {
    updateShareInTransaction(database, share.localId, { state, endedAt: now, name: body.name }, now);
    setReceivedRosterInTransaction(database, share.localId, { number: body.number, ...signed }, now);
    replaceRosterRowsInTransaction(database, share.localId, rowsFrom(body, selfKeyId));
  });
  const event: ShareNoticeEvent = state === "removed" ? "removed" : state === "ended" ? "share-ended" : "share-expired";
  await appendShareNotice({
    sessionKey: share.askedFromSessionKey,
    event,
    shareId: share.shareId,
    shareName: body.name,
    by: "owner",
    idempotencyKey: `share-notice:${share.shareId}:${event}`,
    now,
  });
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.askedFromSessionKey });
  return { ok: true, accepted: body.number };
}

async function update(
  share: ShareRecord,
  body: ShareRosterBody,
  signed: SignedShareRoster,
  selfKeyId: string,
  now: number,
): Promise<RosterReceiveResult> {
  const workspaceId = resolveShareAgent(share.agentId);
  const result = await runShareTransaction((database) => {
    updateShareInTransaction(database, share.localId, { name: body.name, expiresAt: body.expiresAt }, now);
    setReceivedRosterInTransaction(database, share.localId, { number: body.number, ...signed }, now);
    const members = replaceRosterRowsInTransaction(database, share.localId, rowsFrom(body, selfKeyId));
    const documents = replaceOwnerDocumentsInTransaction(database, {
      shareLocalId: share.localId,
      ownerParticipantId: body.owner.participantId,
      documents: body.documents,
      local: (filename) =>
        workspaceId.ok
          ? { workspaceId: workspaceId.workspaceId, path: shareCopyPath(share.ownerKeyId, share.shareId, filename) }
          : null,
      now,
    });
    return { members, documents };
  });
  const notice = (event: ShareNoticeEvent, extra: Partial<Parameters<typeof appendShareNotice>[0]>, key: string) =>
    appendShareNotice({
      sessionKey: share.localSessionKey,
      event,
      shareId: share.shareId,
      shareName: body.name,
      by: "owner",
      idempotencyKey: `share-notice:${share.shareId}:${body.number}:${key}`,
      now,
      ...extra,
    });
  for (const participantId of result.members.joined) {
    const member = body.members.find((candidate) => candidate.participantId === participantId);
    if (member && member.keyId !== selfKeyId) {
      await notice("member-joined", { member }, `joined:${participantId}`);
      void fetchShareMemberFace({ localId: share.localId, shareId: share.shareId }, { ...member, isSelf: false });
    }
  }
  for (const gone of result.members.gone) {
    await notice("member-left", { member: gone }, `left:${gone.participantId}`);
    await shareFilesHooks().onShareMemberGone({
      shareLocalId: share.localId,
      participantId: gone.participantId,
      senderKey: gone.keyId,
    });
  }
  for (const change of result.documents) {
    const event = change.from === null ? "document-added" : (DOCUMENT_EVENTS[change.to] ?? "document-off");
    await notice(event, { documents: [{ filename: change.filename }] }, `doc:${change.filename}:${change.to}`);
  }
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  return { ok: true, accepted: body.number };
}

/** A roster pushed or pulled to a member row. */
export async function receiveRosterOnMember(params: {
  share: ShareRecord;
  signed: SignedShareRoster;
  now: number;
}): Promise<RosterReceiveResult> {
  const { share, signed, now } = params;
  const check = checkRosterBody(signed, {
    shareId: share.shareId,
    ownerKeyId: share.ownerKeyId,
    ownerPublicKey: share.ownerPublicKey,
    held: listShareRoster(share.localId),
    allowPlainHttp: shareAllowsPlainHttp(),
  });
  if (!check.ok) {
    log.warn(`evt=share-roster-refused share=${share.shareId} detail=${check.detail}`);
    return { ok: false, reason: "bad_roster" };
  }
  const body = check.body;
  if (body.number <= share.rosterNumber) {
    return { ok: true, accepted: share.rosterNumber };
  }
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return { ok: false, reason: "bad_roster" };
  }
  const selfKeyId = identity.identity.keyId;
  // Every other member, the owner among them, is another instance (the Fable
  // review of the LAN reach, LAN-2): one at this instance's own host would carry
  // the share calls to another service on this box. Refused before a row moves.
  if (body.members.some((member) => member.keyId !== selfKeyId && namesThisInstance(member.address))) {
    log.warn(`evt=share-roster-refused share=${share.shareId} detail=own_host`);
    return { ok: false, reason: "bad_roster" };
  }
  const self = body.members.find((member) => member.keyId === selfKeyId);
  if (share.state === "asked") {
    if (body.state !== "active") {
      return await endAsk(share, body, signed, body.state, selfKeyId, now);
    }
    // A roster reaches an ask only with the welcome of the request it made
    // (verbs.ts), and the owner sends that welcome only with a roster naming
    // this instance, or with the one that removed it before reaching it (R5).
    return self
      ? await join(share, body, signed, self, selfKeyId, now)
      : await endAsk(share, body, signed, "removed", selfKeyId, now);
  }
  if (share.state !== "active") {
    return { ok: true, accepted: share.rosterNumber };
  }
  if (!self) {
    return await endHere(share, body, signed, "removed", now);
  }
  if (body.state !== "active") {
    return await endHere(share, body, signed, body.state, now);
  }
  return await update(share, body, signed, selfKeyId, now);
}

/** The owner said no (finding 21): one line, no reason. */
export async function receiveShareRefusal(share: ShareRecord, requestId: string, now: number): Promise<void> {
  if (share.state !== "asked" || share.requestId !== requestId) {
    return;
  }
  await runShareTransaction((database) => updateShareInTransaction(database, share.localId, { state: "refused" }, now));
  await appendShareNotice({
    sessionKey: share.askedFromSessionKey,
    event: "refused",
    shareId: share.shareId,
    shareName: share.name,
    by: "owner",
    idempotencyKey: `share-notice:${share.shareId}:refused:${requestId}`,
    now,
  });
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.askedFromSessionKey });
}

/**
 * The last pull per share (security code review W-1): when a pull within the
 * last minute answered a number not above the one held, a body claiming a
 * newer roster is a lie or a race, and pulling again would let one member spend
 * this instance's request allowance at the owner and make the owner answer its
 * whole roster for every body. In memory, as presence's coalescing is.
 */
const ROSTER_PULL_MEMO_MS = 60_000;
const lastPullByShare = new Map<string, { pulledAt: number; answered: number }>();

function pulledRecently(share: ShareRecord, now: number): boolean {
  const last = lastPullByShare.get(share.localId);
  if (!last) {
    return false;
  }
  if (now - last.pulledAt >= ROSTER_PULL_MEMO_MS || now < last.pulledAt) {
    lastPullByShare.delete(share.localId);
    return false;
  }
  return last.answered <= share.rosterNumber;
}

/** Ask the owner for the roster it holds (finding 3); applies the answer as a push. */
export async function pullRosterFromOwner(shareLocalId: string, now: number): Promise<RosterReceiveResult | null> {
  const share = getShareByLocalId(shareLocalId);
  if (!share || share.role !== "member" || share.state !== "active" || !share.ownerParticipantId) {
    return null;
  }
  if (pulledRecently(share, now)) {
    return { ok: true, accepted: share.rosterNumber };
  }
  lastPullByShare.set(share.localId, { pulledAt: now, answered: share.rosterNumber });
  const result = await postShareVerb(share.localId, share.ownerParticipantId, "roster", {
    v: SHARE_WIRE_VERSION,
    kind: "pull",
    rosterNumber: share.rosterNumber,
  });
  if (!result.ok) {
    log.info(`evt=share-roster-pull-failed share=${share.shareId} reason=${result.reason}`);
    return null;
  }
  const verb = readShareRosterVerb({ v: SHARE_WIRE_VERSION, kind: "roster", roster: result.body.roster });
  if (!verb.ok || verb.value.kind !== "roster") {
    return { ok: false, reason: "bad_roster" };
  }
  const received = await receiveRosterOnMember({ share, signed: verb.value.roster, now });
  if (received.ok) {
    lastPullByShare.set(share.localId, { pulledAt: now, answered: received.accepted });
  }
  return received;
}
