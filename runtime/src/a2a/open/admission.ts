/**
 * Admitting a stranger, which is the second admission class and its own path.
 *
 * `authorizeA2aRequest` answers "which authenticated peer is this, and were they
 * approved". This answers "does this token name a link somebody deliberately
 * opened, and is the agent behind it still safe to point at the public". The two
 * share a RESULT SHAPE so the two route handlers read alike, and share no code
 * path at all, which is the single decision that stops a paired publication
 * being reached the open way: there is no branch from here to a publication that
 * has no open row, and no branch from the paired arm to a grant whose grantee is
 * `@open`, because a peer id is a UUID the store minted and `@open` is not.
 *
 * NOTHING ABOUT THE CALLER IS READ. No signature, no envelope, no origin, no
 * peer. The caller's whole contribution is the token in the path, and the only
 * thing done with it is a bounded hash and a lookup.
 *
 * ONE ANSWER FOR EVERY REFUSAL, on the wire. A suspended publication, an agent
 * that left the jail, a revoked grant and a token that never existed are four
 * different operator facts and ONE caller-facing token, so the endpoint is not
 * an oracle for which links exist or what state they are in. The reason stays on
 * this side, in the row's counters and in the log line chunk B writes.
 *
 * THE ORDER IS THE DESIGN. Token, then state, then the grant behind it, then the
 * agent's principal, then the caps. Eligibility is asked here rather than
 * trusted from a column, for the same reason a cached authorization is wrong:
 * the fact a column would record can stop being true with nothing to tell the
 * row. An agent that has stopped answering `sandboxed` SUSPENDS its publication
 * with that reason recorded before it refuses, so an operator finds out from the
 * page rather than from the bill.
 */

import { isA2aGrantUsable } from "../../canon/a2a-grant-state.js";
import { getA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPublishedAgent } from "../store/types.js";
import { resolveA2aOpenEligibility } from "./eligibility.js";
import { recordA2aOpenRefusal } from "./refusal-tally.js";
import { findA2aOpenPublicationByTokenHash, suspendA2aOpenPublication } from "./store.js";
import { a2aOpenTokenHashMatches, hashA2aOpenToken } from "./token.js";
import {
  A2A_OPEN_GRANTEE_PEER_ID,
  A2A_OPEN_GRANT_DIRECTION,
  isA2aOpenGranteePeerId,
  type A2aOpenPublication,
} from "./types.js";

export type A2aOpenAdmissionDenialReason =
  /** The token names nothing: never minted, rotated away, or a link now closed. */
  | "unknown_open_token"
  /** The link exists and a person, or this instance, stopped it admitting. */
  | "publication_suspended"
  /** The link was never finished opening (no grant, no token), so it admits nobody. */
  | "publication_pending"
  /** The `@open` grant behind it is revoked or gone. */
  | "grant_unusable"
  /** The publication row behind it has gone. A broken chain, which fails closed. */
  | "unknown_publication"
  /** The agent stopped answering `sandboxed`. The publication suspends itself. */
  | "not_sandboxed"
  /**
   * The stored origin allowlist will not read.
   *
   * Refused rather than widened. The column only ever narrows what may reach the
   * endpoint, so treating an unparseable value as "no restriction" would be the
   * fail-open direction for the one browser control an operator set on purpose.
   */
  | "origin_allowlist_unreadable";

export const A2A_OPEN_ADMISSION_DENIAL_REASONS: readonly A2aOpenAdmissionDenialReason[] = [
  "unknown_open_token",
  "publication_suspended",
  "publication_pending",
  "grant_unusable",
  "unknown_publication",
  "not_sandboxed",
  "origin_allowlist_unreadable",
];

/**
 * The ONE token a refused caller is ever given, whatever went wrong.
 *
 * A function that discards its argument, deliberately: chunk B calls this
 * instead of echoing the reason, so the indistinguishability is a property
 * something can be tested against rather than a rule a route is asked to
 * remember. A2A section 13.1 requires exactly this of a server, that it "MUST
 * NOT reveal the existence of resources the client is not authorized to access".
 */
export const A2A_OPEN_ADMISSION_WIRE_REFUSAL = "unknown_open_publication";

export function a2aOpenAdmissionWireRefusal(_reason: A2aOpenAdmissionDenialReason): string {
  return A2A_OPEN_ADMISSION_WIRE_REFUSAL;
}

/**
 * What an admitted anonymous call carries, which is everything the paired
 * authorization carries except the two things there is no honest value for.
 *
 * No `peer`, because nobody authenticated and none was asked for. No
 * `signature`, for the same reason. `granteePeerId` is the reserved literal and
 * is on the result so chunk B never has to spell it.
 */
export type A2aOpenAdmittedRequest = {
  /** Always `export`: somebody else using an agent we published. */
  direction: typeof A2A_OPEN_GRANT_DIRECTION;
  /** Always `@open`. Never a peer, and never read off the wire. */
  granteePeerId: typeof A2A_OPEN_GRANTEE_PEER_ID;
  grant: A2aGrant;
  publication: A2aPublishedAgent;
  /** The open row: the limits, the visitor's notice and the tool switch. */
  open: A2aOpenPublication;
  /** The local agent that will execute, derived from the publication. */
  localAgentId: string;
};

export type A2aOpenAdmissionResult =
  | { ok: true; admitted: A2aOpenAdmittedRequest }
  | {
      ok: false;
      reason: A2aOpenAdmissionDenialReason;
      /**
       * 404 for every one of them. The caller addressed a resource by
       * possessing its identifier; either that resource is there for them or it
       * is not, and 403 would say "you are known and may not", which is a claim
       * about an identity nobody has.
       */
      status: 404;
      /**
       * THE OPERATOR'S FACTS, AND A FUNCTION SO THEY CANNOT REACH THE WIRE.
       *
       * These are exactly what the one-token rule exists to hide: whether a
       * person suspended the link or it suspended itself, that a grant was
       * revoked, what principal the agent now answers. Any one of them tells a
       * caller their token is real. Saying "never returned" in a comment did not
       * stop a handler spreading the refusal into a body, so it is a function
       * instead: `JSON.stringify` drops function-valued properties, so a careless
       * spread emits NOTHING rather than the operator's facts.
       *
       * Chunk B calls it for the log line and never for the reply.
       */
      operatorDetail?: () => string;
    };

function deny(reason: A2aOpenAdmissionDenialReason, detail?: string): A2aOpenAdmissionResult {
  return { ok: false, reason, status: 404, ...(detail ? { operatorDetail: () => detail } : {}) };
}

/**
 * Admit one anonymous request, or refuse it.
 *
 * The token is taken as the raw path segment and never leaves this function:
 * what goes to the store is its hash, what goes back is a reason, and neither
 * the result nor anything written to the row can carry the credential.
 */
export async function admitOpenA2aRequest(input: {
  /** The path segment, exactly as it arrived. Bounded and shaped before use. */
  token: string;
  now?: () => number;
}): Promise<A2aOpenAdmissionResult> {
  const now = input.now ?? Date.now;

  const tokenHash = hashA2aOpenToken(input.token);
  if (!tokenHash) {
    // Too long, empty, or not the shape this endpoint mints. Refused before the
    // digest, so a stranger cannot buy work by the megabyte.
    return deny("unknown_open_token");
  }
  const open = findA2aOpenPublicationByTokenHash(tokenHash);
  if (!open || !a2aOpenTokenHashMatches(tokenHash, open.tokenHash)) {
    return deny("unknown_open_token");
  }

  // EVERY REFUSAL FROM HERE ON COSTS THE SAME. The tally is in memory, so a
  // caller holding a real token for a suspended link pays exactly what a caller
  // holding nonsense pays: one map lookup. It used to be a database write on the
  // instance's single write slot, which was both a denial-of-service surface on
  // a public endpoint and a timing distinguisher that said "your token is real".
  const refuse = (reason: A2aOpenAdmissionDenialReason, detail?: string): A2aOpenAdmissionResult => {
    recordA2aOpenRefusal({ publicationId: open.publicationId, reason, atMs: now() });
    return deny(reason, detail);
  };

  if (open.state === "pending") {
    // Unreachable through the hash lookup as things stand, because a pending row
    // has no token. It is here because "no token yet" and "admits nobody" are
    // two facts, and only one of them is enforced by the absence of a column.
    return refuse("publication_pending");
  }
  if (open.state === "suspended") {
    return refuse(
      "publication_suspended",
      open.suspensionReason === "not_sandboxed"
        ? "the agent behind this link stopped being sandboxed, so the link suspended itself"
        : "an operator suspended this link",
    );
  }

  // FAIL CLOSED ON A LIST THAT WILL NOT READ, before anything else about the
  // request is considered. The column only ever narrows what may reach this
  // endpoint, so an unparseable value must not become "any origin".
  if (open.originAllowlistUnreadable) {
    return refuse(
      "origin_allowlist_unreadable",
      "this link's origin allowlist could not be read, so nothing is admitted until an operator sets it again",
    );
  }

  const grant = open.grantId ? getA2aGrant(open.grantId) : null;
  if (
    !grant ||
    grant.direction !== A2A_OPEN_GRANT_DIRECTION ||
    !isA2aGrantUsable(grant.state) ||
    // THE BELT THE PAIRED ARM WEARS, worn on this side too. Nothing should ever
    // put a paired grant's id on an open row, and if anything did, admission
    // would hand chunk B an `admitted` whose `granteePeerId` says `@open` while
    // its grant belongs to a peer somebody approved: a conversation keyed on a
    // paired grant, with a visitor author built for an approval.
    !isA2aOpenGranteePeerId(grant.granteePeerId)
  ) {
    // Unpublishing revokes every live export grant, and this is one of them, so
    // a link whose publication was withdrawn refuses here even if nothing got
    // round to taking its row away.
    return refuse("grant_unusable", "the grant behind this link is revoked, missing, or not an open grant");
  }

  const publication = getA2aPublishedAgent(grant.publicationId);
  if (!publication || publication.publicationId !== open.publicationId) {
    return refuse("unknown_publication", "the publication behind this link has gone");
  }

  const eligibility = resolveA2aOpenEligibility(publication.hostAgentId);
  if (!eligibility.eligible) {
    // SUSPEND FIRST, then refuse. The operator has to be able to find out why
    // their link stopped working, and the next request is what tells them.
    //
    // This is the ONE refusal that writes, and it is a state transition rather
    // than a counter: it happens once, on the first request after an agent
    // leaves the jail, and every request after it takes the `suspended` arm
    // above with no write at all. A caller cannot ask for it twice.
    await suspendA2aOpenPublication({ publicationId: open.publicationId, reason: "not_sandboxed", now });
    return refuse(
      "not_sandboxed",
      `the agent behind this link answers "${eligibility.principal}" rather than "sandboxed", so the link suspended itself`,
    );
  }

  // NO LIMIT IS ASKED HERE. Everything above decides whether this link exists
  // and may be served at all; whether THIS message may be taken needs the
  // conversation it names, which is known only once the request handler has
  // resolved the ids. That is the one acceptance point, `deliver` in
  // `request-handler.ts`: token, state, principal, the ids, then the limits.
  return {
    ok: true,
    admitted: {
      direction: A2A_OPEN_GRANT_DIRECTION,
      granteePeerId: A2A_OPEN_GRANTEE_PEER_ID,
      grant,
      publication,
      open,
      localAgentId: publication.hostAgentId,
    },
  };
}
