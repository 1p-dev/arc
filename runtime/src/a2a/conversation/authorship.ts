/**
 * Who said it, converted once, at the boundary.
 *
 * `docs/conversations.md` asks for a small namespaced authorship payload in the
 * A2A metadata, converted ONCE into native provenance, with the UI rendering the
 * native identity and never the wire. This is that one conversion: everything
 * downstream -- the transcript record, the converter, the card -- reads a
 * `TeamChatRemoteAuthor` and has no idea an envelope exists.
 *
 * THE PEER ID IS OURS, NOT THEIRS. It comes from the authenticated request, not
 * from the envelope, so a label is namespaced to the connection that vouched for
 * it. A peer cannot name itself as somebody else's peer, because it does not get
 * to supply the field at all.
 *
 * AND IT CONFERS NOTHING. A remote human is a display fact. No local authority
 * reads this block; the ingress stamps `remote_peer` provenance, which is what
 * keeps a peer from minting or inheriting the session's owner authority.
 *
 * DEGRADES, NEVER GUESSES. An absent, malformed or too-new envelope becomes an
 * honest remote agent named after the published agent. Never an invented person,
 * and never the viewing operator: "you" is only ever the person reading the chat,
 * which is why nothing here can produce a local identity.
 */

import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { presentRemoteAuthorName } from "../../sessions/remote-author.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant } from "../store/types.js";
import { type A2aWireEnvelopeRead, resolveA2aWireAuthor } from "../wire/envelope.js";

export type A2aAuthorshipInput = {
  /** The envelope as read. Its failure modes are already classified. */
  envelope: A2aWireEnvelopeRead;
  /** Section 01's stable peer identity, from the AUTHENTICATED request. */
  peerId: string;
  /** What the published agent is called, for the degrade path. */
  publishedAgentName: string;
  /**
   * A locally resolved avatar for this peer-scoped author, when one exists.
   *
   * Deliberately an input rather than something derived here: a remote URL is
   * never rendered, and the profile exchange and its cache are section 04's. Left
   * unset, the existing presentation falls back the way it already does for an
   * agent with no avatar, which is truthful rather than blank.
   */
  avatarRef?: string;
};

/**
 * The native author block for one shared message.
 *
 * Total: there is always an author, because a message with no attribution at all
 * would render as though the local operator had said it.
 */
export function toTeamChatRemoteAuthor(input: A2aAuthorshipInput): TeamChatRemoteAuthor {
  const author = resolveA2aWireAuthor(input.envelope, input.publishedAgentName);
  return {
    kind: author.kind,
    // AS THIS INSTANCE SHOWS AND SAYS IT. The row is what the page and the
    // model both read, so a person whose instance sent the role for want of a
    // name is written down as "Remote Operator" once, here, rather than mapped
    // at every surface (`sessions/remote-author.ts`).
    displayName: presentRemoteAuthorName(author),
    peerId: input.peerId,
    ...(input.avatarRef ? { avatarRef: input.avatarRef } : {}),
  };
}

/**
 * Did this message come from a person on the other instance?
 *
 * The one question a surface asks about the block. It decides PRESENTATION only:
 * a remote human and a remote agent both wake the receiving agent on identical
 * terms, because `docs/conversations.md` rejects deciding that on author kind.
 */
export function isRemoteHumanAuthor(author: TeamChatRemoteAuthor | undefined): boolean {
  return author?.kind === "human";
}

/**
 * Which peer is on the other end of this grant.
 *
 * Derived from the grant rather than taken as an argument, so the peer an
 * author is namespaced to is the one the approval names and never one a caller
 * passed in. `direction` is the AUTHORIZATION direction: on an export grant the
 * peer is the grantee we let in, and on an import grant it is the host that
 * published the agent we imported. Null when the publication row behind an
 * import grant cannot be read, which is a broken chain and fails closed like
 * every other one.
 */
export function resolveA2aGrantPeerId(grant: A2aGrant): string | null {
  if (grant.direction === A2A_INCOMING_GRANT_DIRECTION) {
    return grant.granteePeerId;
  }
  return getA2aPublishedAgent(grant.publicationId)?.hostPeerId ?? null;
}
