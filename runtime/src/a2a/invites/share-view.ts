/**
 * A chat invite as a page or a tool may see it: the `chat` slot of a share
 * view (private-repo/1p/plans/shared-documents/ A16, lanes/fold.md "Data shapes"). No token
 * and no digest, ever: the owner's person reads the link through `shares.get`.
 */

import { getA2aPublishedAgent } from "../store/publications.js";
import { a2aChatInviteState, getA2aChatInvite, type A2aChatInvite, type A2aChatInviteState } from "./store.js";

export type ChatShareView = {
  /** The id the invite is known by: its share id. */
  inviteId: string;
  /** The hosted chat a join lands in. */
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

export function a2aChatInviteView(invite: A2aChatInvite, now: number): ChatShareView {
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

/** The invite a share of kind `chat` is, or null when the share is not one. */
export function chatShareView(shareId: string, now: number = Date.now()): ChatShareView | null {
  const invite = getA2aChatInvite(shareId);
  return invite ? a2aChatInviteView(invite, now) : null;
}
