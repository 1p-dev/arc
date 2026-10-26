/**
 * The views the RPCs answer (lanes/core.md "RPCs and the event"): what a page
 * and the e2e read. A link never appears here; a request carries no picture
 * before approval (finding 14) and names the asker's host (finding 20).
 */

import { chatShareView } from "../a2a/invites/share-view.js";
import { agentShareView } from "../a2a/open/share-view.js";
import { shareStateAt } from "./decide.js";
import { shareMemberAvatarUrl } from "./faces.js";
import { requestEntryAsker } from "./requests.js";
import { listShareDocuments } from "./store-documents.js";
import { countPendingShareRequests } from "./store-requests.js";
import { listShareRoster } from "./store-roster.js";
import type { ShareDocumentRecord, ShareRecord, ShareRequestRecord, ShareRosterMember } from "./store-rows.js";
import type { ShareDocumentView, ShareMemberView, ShareRequestView, ShareView } from "./types.js";

function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
}

export function shareMemberView(share: ShareRecord, member: ShareRosterMember): ShareMemberView {
  return {
    participantId: member.participantId,
    senderKey: member.keyId,
    displayName: member.profile.displayName,
    installation: member.profile.installation,
    agentName: member.agent.name,
    host: hostOf(member.address),
    isOwner: member.isOwner,
    isSelf: member.isSelf,
    joinedAt: member.joinedAt,
    lastActiveAt: member.lastActiveAt,
    presence: member.presenceTurn,
    avatarUrl: member.isSelf ? null : shareMemberAvatarUrl(member),
    reached: share.role === "owner" ? member.isSelf || member.ackedRosterNumber >= share.rosterNumber : true,
  };
}

export function shareDocumentView(doc: ShareDocumentRecord): ShareDocumentView {
  return {
    filename: doc.filename,
    state: doc.state,
    local: doc.workspaceId && doc.path ? { workspaceId: doc.workspaceId, path: doc.path } : null,
    addedBy: doc.addedByParticipantId,
    baseSha256: doc.baseSha256,
  };
}

/** Fold's kinds ride on the view (A16): a public link's terms and counters, a chat invite's uses and expiry. Never a link or a digest. */
function foldedKindSlots(share: ShareRecord, now: number): Pick<ShareView, "agent" | "chat"> {
  const agent = share.kind === "agent" ? agentShareView(share.shareId) : null;
  if (agent) {
    return { agent };
  }
  const chat = share.kind === "chat" ? chatShareView(share.localId, now) : null;
  return chat ? { chat } : {};
}

export function shareView(share: ShareRecord, now: number): ShareView {
  const roster = listShareRoster(share.localId);
  const owner = roster.find((member) => member.isOwner);
  return {
    shareId: share.shareId,
    kind: share.kind,
    role: share.role,
    state: shareStateAt(share, now),
    name: share.name,
    sessionKey: share.localSessionKey,
    askedFromSessionKey: share.askedFromSessionKey,
    agentId: share.agentId,
    ownerDisplayName: owner?.profile.displayName ?? null,
    ownerInstallation: owner?.profile.installation ?? null,
    ownerHost: hostOf(share.ownerAddress),
    expiresAt: share.expiresAt,
    linkRotatedAt: share.linkRotatedAt,
    hasLink: share.role === "owner" && share.linkDigest !== null,
    showPresence: share.showPresence,
    rosterNumber: share.rosterNumber,
    members: roster.map((member) => shareMemberView(share, member)),
    documents: listShareDocuments(share.localId).map(shareDocumentView),
    pendingRequests: share.role === "owner" ? countPendingShareRequests(share.localId) : 0,
    ...foldedKindSlots(share, now),
    rev: share.rev,
    createdAt: share.createdAt,
    updatedAt: share.updatedAt,
    endedAt: share.endedAt,
  };
}

export function shareRequestView(share: ShareRecord, request: ShareRequestRecord): ShareRequestView {
  const asker = requestEntryAsker(request);
  return {
    requestId: request.requestId,
    shareId: share.shareId,
    shareName: share.name,
    sessionKey: share.localSessionKey,
    displayName: asker.displayName,
    installation: asker.installation,
    agentName: asker.agentName,
    host: asker.host,
    keyFingerprint: asker.keyFingerprint,
    claimedSender: asker.claimedSender,
    avatarUrl: null,
    state: request.state,
    createdAt: request.createdAt,
    expiresAt: share.expiresAt,
  };
}
