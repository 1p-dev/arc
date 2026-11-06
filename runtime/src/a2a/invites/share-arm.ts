/**
 * The `chat` kind's arm of the sharing service: a chat invite managed as a
 * share (private-repo/1p/plans/shared-documents/ D8, D13, D29; lanes/fold.md F3, F4, F6, F12).
 *
 * Every function checks the D8 authority FIRST, through core's helpers, then
 * runs the invite's own checks, which are today's (a hosted chat of a local
 * publication holding paired conversations only, the limits, the origin).
 * Making an invite and joining with one are widening: a person's own
 * connection or an approved card, never an agent on its own say. A rotation
 * and an end are narrowing: any operator connection, a card, or the hosted
 * chat's own agent.
 *
 * WHAT EACH ONE KEEPS. A rotation moves the share's generation, so the old
 * token stops matching and answers `join_invalid`, and keeps the use count
 * (Q21). An end sets the share `ended` and keeps the row, so its token answers
 * `join_revoked` (F6). The admission itself is `join-host.ts`, unchanged: an
 * invite never grants access, it only places a conversation that a paired
 * grant of the same publication already carries.
 *
 * Refusals are core's envelope `{ ok: false, code, message }` with today's
 * tokens as codes. A link is returned only to a person's connection or an
 * approved card, as core's `linkFor` does.
 */

import type { InputProvenance } from "../../sessions/input-provenance.js";
import { requireNarrowing, requireWidening } from "../../sharing/authority.js";
import { emitSharesChanged } from "../../sharing/events.js";
import { deriveShareToken, shareLinkDigest, type ParsedShareLink } from "../../sharing/link.js";
import type { ShareRecord } from "../../sharing/store-rows.js";
import { getShareByLocalId } from "../../sharing/store.js";
import type { ShareAuthority, ShareRefusal } from "../../sharing/types.js";
import { resolveA2aExpectedOrigin } from "../http/request-url.js";
import { createA2aChatInvite, type A2aChatInviteRefusal } from "./invites.js";
import type { A2aChatJoinRefusal } from "./join-refusals.js";
import { joinA2aChat, type A2aChatJoinFrom } from "./join.js";
import { a2aChatShareUrl } from "./link.js";
import type { ChatShareView } from "./share-view.js";
import { getA2aChatInvite, revokeA2aChatInvite, rotateA2aChatInviteDigest } from "./store.js";

export { chatShareView, type ChatShareView } from "./share-view.js";

export type ChatShareResult<T> = ({ ok: true } & T) | ShareRefusal;

/** What each refusal says to whoever asked; the code is the token a page or a tool reads. */
const SAYS: Readonly<Record<A2aChatInviteRefusal | A2aChatJoinRefusal, string>> = {
  not_hosted_chat:
    "Only a chat another installation started with an agent published here can be joined, and never a public link's chat.",
  invalid_invite: "That expiry or use limit is not one an invite takes.",
  no_origin: "This instance has no public address a joiner could reach.",
  identity_unavailable: "This instance cannot read its own identity or link secret.",
  bad_join_link: "That is not a chat invite link.",
  join_no_grant:
    "This installation has no live connection to the agent that link is for, and an invite gives no access by itself: pair with that agent first.",
  join_unconfirmed: "The other installation could not be asked, or did not confirm the join. Nothing was joined.",
  already_in_conversation: "This chat already talks to that agent, and a join is a new conversation.",
  join_invalid: "Their installation does not recognise that link for this connection.",
  join_revoked: "Their operator took that invite back.",
  join_expired: "That invite has run out.",
  join_used_up: "That invite has been used as many times as it allows.",
  join_chat_gone: "The chat that invite was for is not there any more.",
};

function refusal(code: A2aChatInviteRefusal | A2aChatJoinRefusal, detail?: string): ShareRefusal {
  return { ok: false, code, message: detail ? `${SAYS[code]} (${detail})` : SAYS[code] };
}

function notFound(): ShareRefusal {
  return { ok: false, code: "share_not_found", message: "No chat invite with that share id here." };
}

/** An owned chat share, or null: the one row every narrowing call starts from. */
function inviteShare(shareId: string): ShareRecord | null {
  const share = getShareByLocalId(shareId);
  return share && share.kind === "chat" && share.role === "owner" ? share : null;
}

/** Whether this authority may be handed the link: a person's connection or an approved card. */
function mayReadLink(authority: ShareAuthority): boolean {
  return requireWidening(authority).ok;
}

export type ChatShareCreateInput = { sessionKey: string; expiresInDays?: unknown; maxUses?: unknown };

/** Invite another installation into a hosted chat: widening. Answers the share, its view and its link. */
export async function createChatShare(
  authority: ShareAuthority,
  input: ChatShareCreateInput,
  now: number = Date.now(),
): Promise<ChatShareResult<{ share: ShareRecord; chat: ChatShareView; link: string | null }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  const created = await createA2aChatInvite({
    sessionKey: input.sessionKey,
    expiresInDays: input.expiresInDays,
    maxUses: input.maxUses,
    origin: resolveA2aExpectedOrigin(),
    now: () => now,
  });
  if (!created.ok) {
    return refusal(created.reason, created.detail);
  }
  const share = getShareByLocalId(created.invite.inviteId);
  if (!share) {
    return notFound();
  }
  emitSharesChanged({ shareId: share.shareId });
  return { ok: true, share, chat: created.invite, link: created.url };
}

/**
 * A new link for an invite: narrowing. The generation moves, so the link sent
 * before stops working (`join_invalid`); the uses taken are kept, and nobody
 * already in the chat is affected.
 */
export async function rotateChatShare(
  authority: ShareAuthority,
  input: { shareId: string },
  now: number = Date.now(),
): Promise<ChatShareResult<{ share: ShareRecord; link: string | null }>> {
  const share = inviteShare(input.shareId);
  if (!share) {
    return notFound();
  }
  const allowed = requireNarrowing(authority, share);
  if (!allowed.ok) {
    return allowed;
  }
  const invite = getA2aChatInvite(share.localId);
  if (!invite || share.state !== "active" || invite.expiresAtMs <= now) {
    return { ok: false, code: "share_not_live", message: "Only a live invite has a link to replace." };
  }
  const generation = share.linkGeneration + 1;
  const token = deriveShareToken(share.shareId, generation); // secret-scan-ok: a derived value, not a literal
  const tokenDigest = token ? shareLinkDigest(token) : null;
  if (!token || !tokenDigest) {
    return refusal("identity_unavailable", "this instance's share link secret cannot be read");
  }
  const moved = await rotateA2aChatInviteDigest({
    inviteId: share.localId,
    tokenDigest,
    linkGeneration: generation,
    now,
  });
  if (!moved) {
    return { ok: false, code: "share_not_live", message: "Only a live invite has a link to replace." };
  }
  emitSharesChanged({ shareId: share.shareId });
  const origin = resolveA2aExpectedOrigin();
  return {
    ok: true,
    share: getShareByLocalId(share.localId) ?? share,
    link: origin && mayReadLink(authority) ? a2aChatShareUrl({ origin, token, hostAgentId: share.agentId }) : null,
  };
}

/**
 * Withdraw an invite: narrowing. The share is `ended` and its row kept, so the
 * link answers `join_revoked` from now on; nobody already in the chat is
 * affected. Ending an ended invite answers it as it is.
 */
export async function endChatShare(
  authority: ShareAuthority,
  input: { shareId: string },
  now: number = Date.now(),
): Promise<ChatShareResult<{ share: ShareRecord }>> {
  const share = inviteShare(input.shareId);
  if (!share) {
    return notFound();
  }
  const allowed = requireNarrowing(authority, share);
  if (!allowed.ok) {
    return allowed;
  }
  await revokeA2aChatInvite(share.localId, now);
  emitSharesChanged({ shareId: share.shareId });
  return { ok: true, share: getShareByLocalId(share.localId) ?? share };
}

export type ChatShareJoinInput = {
  /** Core's parse of the pasted link, carrying the host agent's id. */
  link: ParsedShareLink;
  /** For an approved card: the chat that asked and its agent, which joins from there. */
  sessionKey?: string;
  agentId?: string;
  agentDisplayName?: string;
  provenance?: InputProvenance;
};

export type ChatShareJoined = { kind: "chat"; sessionKey: string; importedAgentId: string; agentName?: string };

/**
 * Where a join lands: a person gets a new direct chat with the imported agent;
 * an approved card joins from the chat that asked, with its agent, the way the
 * `teammate` consult works.
 */
function joinFrom(authority: ShareAuthority, input: ChatShareJoinInput): A2aChatJoinFrom {
  if (authority.kind === "decision" && input.sessionKey && input.agentId) {
    return {
      kind: "local_agent",
      sessionKey: input.sessionKey,
      localAgentId: input.agentId,
      ...(input.agentDisplayName ? { agentDisplayName: input.agentDisplayName } : {}),
    };
  }
  return { kind: "new_direct_chat" };
}

/** Join a hosted chat on another installation from its invite link: widening. Nothing is written on a refusal. */
export async function joinChatShare(
  authority: ShareAuthority,
  input: ChatShareJoinInput,
): Promise<ChatShareResult<ChatShareJoined>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  const joined = await joinA2aChat({
    link: input.link,
    from: joinFrom(authority, input),
    ...(input.provenance ? { provenance: input.provenance } : {}),
  });
  if (!joined.ok) {
    return refusal(joined.reason);
  }
  return {
    ok: true,
    kind: "chat",
    sessionKey: joined.sessionKey,
    importedAgentId: joined.importedAgentId,
    ...(joined.agentName ? { agentName: joined.agentName } : {}),
  };
}
