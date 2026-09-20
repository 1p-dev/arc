/**
 * A grant id resolved to a place on the network, or a refusal.
 *
 * EVERY OUTBOUND CALL STARTS HERE, and it starts from the GRANT rather than
 * from a URL, because `transport/types.ts` deliberately has no method that
 * takes a bare peer id or address: a transport that could be handed one could
 * act outside the grant it was given. `docs/access.md` says the same thing from
 * the other end -- every operation rechecks the current grant scope, resumed
 * downloads and late deliveries included -- so this runs per call and is never
 * cached.
 *
 * THE ADDRESS IS THE ONE A PERSON PASTED. `publication.cardUrl` is the share
 * URL the operator was sent and typed in (`pairing/outgoing.ts:172`), so it is
 * the address a human vouched for rather than one a peer asserted later. An
 * agent card that named a different endpoint would move a conversation to a
 * host nobody approved, which is why the card is FETCHED from this URL and the
 * URL is never taken from the card.
 *
 * REUSE. `getA2aGrant`, `getA2aPublishedAgent`, `getA2aPeer` (01's store) and
 * `isA2aGrantUsable` (the canon). Nothing about a grant's usability is decided
 * here; this module only asks.
 */

import { A2A_OUTGOING_GRANT_DIRECTION, isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import { getA2aGrant } from "../store/grants.js";
import { getA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPeer, A2aPublishedAgent } from "../store/types.js";
import type { A2aTransportRefusal } from "./types.js";

export type A2aClientTarget = {
  grant: A2aGrant;
  publication: A2aPublishedAgent;
  /** The peer that HOSTS the agent. Never this instance. */
  hostPeer: A2aPeer;
  /** Where the peer's agent card is fetched from. The pasted share URL. */
  cardUrl: string;
};

export type A2aClientTargetResolution =
  | { ok: true; target: A2aClientTarget }
  | { ok: false; reason: A2aTransportRefusal; detail: string };

/**
 * Resolve one grant to a target this instance may call.
 *
 * Four things have to hold and each has its own answer: the grant exists, it is
 * usable, it points OUTWARD (an export grant authorises a peer to call us, not
 * the reverse), and the chain behind it is whole. Every failure is
 * `grant_not_usable` except the last, which is `peer_unreachable`: a broken
 * chain is not an authorisation problem and an operator sent looking for a
 * revoked grant would be looking in the wrong place.
 */
export function resolveA2aClientTarget(grantId: string): A2aClientTargetResolution {
  const grant = getA2aGrant(grantId);
  if (!grant) {
    return { ok: false, reason: "grant_not_usable", detail: `no grant ${grantId}` };
  }
  if (grant.direction !== A2A_OUTGOING_GRANT_DIRECTION) {
    return {
      ok: false,
      reason: "grant_not_usable",
      detail: `grant ${grantId} does not authorise this instance to call a peer`,
    };
  }
  if (!isA2aGrantUsable(grant.state)) {
    return { ok: false, reason: "grant_not_usable", detail: `grant ${grantId} is ${grant.state}` };
  }
  const publication = getA2aPublishedAgent(grant.publicationId);
  if (!publication) {
    return { ok: false, reason: "peer_unreachable", detail: `grant ${grantId} names no publication` };
  }
  const hostPeer = getA2aPeer(publication.hostPeerId);
  if (!hostPeer) {
    return { ok: false, reason: "peer_unreachable", detail: `publication ${publication.publicationId} names no peer` };
  }
  if (!publication.cardUrl) {
    // Nothing invented. A publication with no recorded address is one this
    // instance has no way to reach, and guessing an origin from a peer row
    // would be building a destination nobody approved.
    return {
      ok: false,
      reason: "peer_unreachable",
      detail: `publication ${publication.publicationId} has no recorded address`,
    };
  }
  return { ok: true, target: { grant, publication, hostPeer, cardUrl: publication.cardUrl } };
}

/** Is this grant still usable right now? Asked again before every request. */
export function isA2aGrantStillUsable(grantId: string): boolean {
  const grant = getA2aGrant(grantId);
  return Boolean(grant && grant.direction === A2A_OUTGOING_GRANT_DIRECTION && isA2aGrantUsable(grant.state));
}
