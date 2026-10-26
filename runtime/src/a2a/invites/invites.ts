/**
 * Inviting another connection into one hosted chat: the team room's door.
 *
 * THE RULE (`planning/a2a-agent-sharing/contacts-for-remote-parties.md`, "Team
 * room"): joining a specific chat is by an invite token bound to that chat and
 * published agent, usable only by an installation that already holds a live
 * grant for it. An invite never grants access to the agent itself; it only
 * places an already granted conversation in that chat. So creating one is
 * ordinary management, under the same authorisation as publishing: the people
 * it can reach have been approved already, by a person entering a code.
 *
 * ONLY A HOSTED CHAT OF A PUBLISHED AGENT, WITH PAIRED INSTALLATIONS IN IT. The
 * chat a paired installation started with an agent this instance published: a
 * live server-role conversation in it names the grant, and the grant names the
 * publication the invite is bound to. An operator's own chat, a direct chat with
 * an agent we imported and a teammate thread have no publication, and a public
 * link's chat holds a stranger (`a2aChatHoldsOnlyPairedConversations`); all are
 * refused.
 *
 * THE LINK IS SHOWN ONCE. The row keeps the token's digest, never the token
 * (`store.ts`), so a lost link is replaced by a new invite rather than read
 * back, the way an open link's address is replaced by a rotation.
 */

import { randomUUID } from "node:crypto";
import { listA2aHostedConversations } from "../conversation/admission.js";
import { mintA2aOpenServerSecret } from "../open/server-secret.js";
import { readA2aShareOwner } from "../open/share-owner.js";
import { isA2aOpenGranteePeerId } from "../open/types.js";
import { authorizeA2aPairingManagement, type A2aPairingCaller } from "../pairing/authz.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import { getSelfA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aPublishedAgent } from "../store/types.js";
import { a2aChatJoinUrl } from "./link.js";
import {
  a2aChatInviteState,
  getA2aChatInvite,
  insertA2aChatInvite,
  listA2aChatInvites,
  revokeA2aChatInvite,
  type A2aChatInvite,
  type A2aChatInviteState,
} from "./store.js";

/** A week, unless the person asks for another length (operator brief, 2026-09-23). */
export const A2A_CHAT_INVITE_DEFAULT_DAYS = 7;
/** The longest an invite may live. A standing door is a rotation away, not a year-long token. */
export const A2A_CHAT_INVITE_MAX_DAYS = 90;
/** The most joins one invite may be limited to; beyond that "unlimited" is the honest answer. */
export const A2A_CHAT_INVITE_MAX_USES = 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export type A2aChatInviteRefusal =
  | "missing_scope"
  /** The chat is not one a paired installation started with an agent published here. */
  | "not_hosted_chat"
  /** An expiry or a use limit that is not a whole number in range. */
  | "invalid_invite"
  /** This instance has no public address, so there is no link a joiner could read. */
  | "no_origin"
  | "unknown_invite";

type Failure = { ok: false; reason: A2aChatInviteRefusal; detail?: string };

/** An invite as a page or a tool may see it: no token and no digest, ever. */
export type A2aChatInviteView = {
  inviteId: string;
  sessionKey: string;
  publicationId: string;
  hostAgentId?: string;
  state: A2aChatInviteState;
  uses: number;
  maxUses?: number;
  expiresAtMs: number;
  revokedAtMs?: number;
  createdAtMs: number;
};

export function a2aChatInviteView(invite: A2aChatInvite, now: number): A2aChatInviteView {
  const publication = getA2aPublishedAgent(invite.publicationId);
  return {
    inviteId: invite.inviteId,
    sessionKey: invite.localSessionKey,
    publicationId: invite.publicationId,
    ...(publication ? { hostAgentId: publication.hostAgentId } : {}),
    state: a2aChatInviteState(invite, now),
    uses: invite.uses,
    ...(invite.maxUses === undefined ? {} : { maxUses: invite.maxUses }),
    expiresAtMs: invite.expiresAtMs,
    ...(invite.revokedAtMs === undefined ? {} : { revokedAtMs: invite.revokedAtMs }),
    createdAtMs: invite.createdAtMs,
  };
}

function authorize(caller: A2aPairingCaller): Failure | null {
  const authorized = authorizeA2aPairingManagement(caller);
  return authorized.ok ? null : { ok: false, reason: "missing_scope" };
}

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

export type A2aChatInviteCreated = { ok: true; invite: A2aChatInviteView; url: string };

export async function createA2aChatInvite(input: {
  sessionKey: string;
  expiresInDays?: unknown;
  maxUses?: unknown;
  /** This instance's public origin, or null when it has none. */
  origin: string | null;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aChatInviteCreated | Failure> {
  const refused = authorize(input.caller);
  if (refused) {
    return refused;
  }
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
    return { ok: false, reason: "no_origin", detail: owner.detail };
  }
  const now = (input.now ?? Date.now)();
  const minted = mintA2aOpenServerSecret();
  const invite: A2aChatInvite = {
    // A chat invite is a share of kind `chat` (D13): this is its share id.
    inviteId: randomUUID(),
    tokenDigest: minted.digest,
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
    // The one place the token exists after this function returns.
    url: a2aChatJoinUrl({ origin: input.origin, hostAgentId: publication.hostAgentId, token: minted.secret }),
  };
}

export function listA2aChatInvitesForCaller(input: {
  sessionKey?: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): { ok: true; invites: A2aChatInviteView[] } | Failure {
  const refused = authorize(input.caller);
  if (refused) {
    return refused;
  }
  const now = (input.now ?? Date.now)();
  return {
    ok: true,
    invites: listA2aChatInvites(input.sessionKey ? { localSessionKey: input.sessionKey } : {}).map((invite) =>
      a2aChatInviteView(invite, now),
    ),
  };
}

export async function revokeA2aChatInviteForCaller(input: {
  inviteId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<{ ok: true; invite: A2aChatInviteView } | Failure> {
  const refused = authorize(input.caller);
  if (refused) {
    return refused;
  }
  if (!getA2aChatInvite(input.inviteId)) {
    return { ok: false, reason: "unknown_invite" };
  }
  const now = (input.now ?? Date.now)();
  const revoked = await revokeA2aChatInvite(input.inviteId, now);
  return revoked ? { ok: true, invite: a2aChatInviteView(revoked, now) } : { ok: false, reason: "unknown_invite" };
}
