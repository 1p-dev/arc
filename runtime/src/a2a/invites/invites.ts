/**
 * Inviting another connection into one hosted chat: the team room's door.
 *
 * THE RULE (`private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md`, "Team
 * room"): joining a specific chat is by an invite token bound to that chat and
 * published agent, usable only by an installation that already holds a live
 * grant for it. An invite never grants access to the agent itself; it only
 * places an already granted conversation in that chat. So creating one is
 * ordinary management, under the same authorisation as publishing: the people
 * it can reach have been approved already, by a person entering a code. Since
 * the sharing round an invite is a share of kind `chat` (private-repo/1p/plans/shared-documents/
 * D13, D29), and who may make one is its share arm's question (`share-arm.ts`):
 * a person's own connection or an approved card.
 *
 * ONLY A HOSTED CHAT OF A PUBLISHED AGENT, WITH PAIRED INSTALLATIONS IN IT. The
 * chat a paired installation started with an agent this instance published: a
 * live server-role conversation in it names the grant, and the grant names the
 * publication the invite is bound to. An operator's own chat, a direct chat with
 * an agent we imported and a teammate thread have no publication, and a public
 * link's chat holds a stranger (`a2aChatHoldsOnlyPairedConversations`); all are
 * refused.
 *
 * THE TOKEN IS DERIVED, NOT KEPT (Q12, lanes/fold.md F12): the share link's
 * derivation over the invite's share id and its generation. The row keeps the
 * digest (`store.ts`); the owner's person can have the link re-derived, and a
 * rotation moves the generation, which kills the old token and keeps the uses.
 */

import { randomUUID } from "node:crypto";
import { deriveShareToken, shareLinkDigest } from "../../sharing/link.js";
import { listA2aHostedConversations } from "../conversation/admission.js";
import { readA2aShareOwner } from "../open/share-owner.js";
import { isA2aOpenGranteePeerId } from "../open/types.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import { getSelfA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aPublishedAgent } from "../store/types.js";
import { a2aChatShareUrl } from "./link.js";
import { a2aChatInviteView, type ChatShareView } from "./share-view.js";
import { insertA2aChatInvite, type A2aChatInvite } from "./store.js";

/** A week, unless the person asks for another length (operator brief, 2026-09-23). */
export const A2A_CHAT_INVITE_DEFAULT_DAYS = 7;
/** The longest an invite may live. A standing door is a rotation away, not a year-long token. */
export const A2A_CHAT_INVITE_MAX_DAYS = 90;
/** The most joins one invite may be limited to; beyond that "unlimited" is the honest answer. */
export const A2A_CHAT_INVITE_MAX_USES = 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export type A2aChatInviteRefusal =
  /** The chat is not one a paired installation started with an agent published here. */
  | "not_hosted_chat"
  /** An expiry or a use limit that is not a whole number in range. */
  | "invalid_invite"
  /** This instance has no public address, so there is no link a joiner could read. */
  | "no_origin"
  /** This instance cannot read its own identity or its share link secret. */
  | "identity_unavailable";

type Failure = { ok: false; reason: A2aChatInviteRefusal; detail?: string };

/**
 * The publication behind a hosted chat, or null when the chat is not one.
 *
 * Through the chat's live server-role conversations and their grants, never
 * the key's spelling alone: a key of the hosted shape with no conversation
 * behind it is a chat nobody on the other side is in.
 *
 * EVERY CONVERSATION, NOT THE FIRST. It is a fact about the room, and a room's
 * conversations all came in on one publication: the opener's, and each join is
 * admitted only on a grant of the invite's (`join-host.ts`). So all of them
 * must name the same one, and a room where they do not, or where one grant is
 * gone, answers null: an invite is refused rather than made for whichever
 * conversation happened to be oldest.
 */
export function resolveA2aHostedChatPublication(sessionKey: string): A2aPublishedAgent | null {
  const publicationIds = new Set(
    listA2aHostedConversations(sessionKey).map((conversation) => getA2aGrant(conversation.grantId)?.publicationId),
  );
  const [publicationId] = publicationIds;
  const publication = publicationIds.size === 1 && publicationId ? getA2aPublishedAgent(publicationId) : null;
  const self = getSelfA2aPeer();
  // Ours, or nothing: a hosted chat is for an agent this instance publishes.
  if (!publication || !self || publication.hostPeerId !== self.peerId) {
    return null;
  }
  return a2aChatHoldsOnlyPairedConversations(sessionKey) ? publication : null;
}

/**
 * Whether every conversation in a chat is with a PAIRED installation.
 *
 * A PUBLIC LINK'S CHAT IS NEVER A ROOM. A visitor's chat belongs to a sandboxed
 * agent, and a chat holding more than one conversation sends that agent's
 * ordinary replies to every party in it (the team room's addressed sends,
 * `lane/a2a-tr1`): a visitor's words and the agent's answers to them would
 * reach whoever joined. So a chat with any conversation on a public link's
 * grant cannot be invited into, and a join is admitted over a paired grant
 * only (`join-host.ts`).
 */
export function a2aChatHoldsOnlyPairedConversations(sessionKey: string): boolean {
  return listA2aContextsForSession(sessionKey)
    .filter((context) => context.role === "server")
    .every((context) => {
      const grant = getA2aGrant(context.grantId);
      return grant !== null && !isA2aOpenGranteePeerId(grant.granteePeerId);
    });
}

/** A whole number in range, the default when absent, or null when it is neither. */
function wholeNumber(value: unknown, fallback: number | undefined, max: number): number | undefined | null {
  if (value === undefined || value === null) {
    return fallback;
  }
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max ? value : null;
}

export type A2aChatInviteCreated = { ok: true; invite: ChatShareView; url: string };

export async function createA2aChatInvite(input: {
  sessionKey: string;
  expiresInDays?: unknown;
  maxUses?: unknown;
  /** This instance's public origin, or null when it has none. */
  origin: string | null;
  now?: () => number;
}): Promise<A2aChatInviteCreated | Failure> {
  const publication = resolveA2aHostedChatPublication(input.sessionKey);
  if (!publication) {
    return {
      ok: false,
      reason: "not_hosted_chat",
      detail:
        "only a chat another installation started with an agent published here can be joined, and never a public link's chat",
    };
  }
  const days = wholeNumber(input.expiresInDays, A2A_CHAT_INVITE_DEFAULT_DAYS, A2A_CHAT_INVITE_MAX_DAYS);
  const maxUses = wholeNumber(input.maxUses, undefined, A2A_CHAT_INVITE_MAX_USES);
  if (days === null || days === undefined || maxUses === null) {
    return {
      ok: false,
      reason: "invalid_invite",
      detail: `expiresInDays is a whole number from 1 to ${A2A_CHAT_INVITE_MAX_DAYS}, and maxUses from 1 to ${A2A_CHAT_INVITE_MAX_USES} or left out for no limit`,
    };
  }
  if (!input.origin) {
    return { ok: false, reason: "no_origin" };
  }
  const owner = readA2aShareOwner(input.origin);
  if (!owner.ok) {
    return { ok: false, reason: "identity_unavailable", detail: owner.detail };
  }
  const now = (input.now ?? Date.now)();
  // A chat invite is a share of kind `chat` (D13): this is its share id, and
  // its token is that share's derived link at generation 0 (Q12).
  const inviteId = randomUUID();
  const token = deriveShareToken(inviteId, 0); // secret-scan-ok: a derived value, not a literal
  const tokenDigest = token ? shareLinkDigest(token) : null;
  if (!token || !tokenDigest) {
    return { ok: false, reason: "identity_unavailable", detail: "this instance's share link secret cannot be read" };
  }
  const invite: A2aChatInvite = {
    inviteId,
    tokenDigest,
    localSessionKey: input.sessionKey,
    publicationId: publication.publicationId,
    ...(maxUses === undefined ? {} : { maxUses }),
    uses: 0,
    expiresAtMs: now + days * DAY_MS,
    createdAtMs: now,
    updatedAtMs: now,
  };
  await insertA2aChatInvite(invite, {
    name: publication.displayName ?? publication.hostAgentId,
    agentId: publication.hostAgentId,
    ...owner.owner,
  });
  return {
    ok: true,
    invite: a2aChatInviteView(invite, now),
    url: a2aChatShareUrl({ origin: input.origin, token, hostAgentId: publication.hostAgentId }),
  };
}
