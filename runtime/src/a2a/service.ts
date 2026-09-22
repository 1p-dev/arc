/**
 * The A2A authorization surface. Sections 02, 03, 04, 05 and 06 consume these
 * four contracts and nothing else from this directory:
 *
 *   authorizeA2aRequest        an incoming HTTP request -> authenticated peer + active grant
 *   lookupA2aGrantForTarget    which grant covers this peer and this publication
 *   revokeA2aGrantById         end a grant, immediately, in both directions of travel
 *   resolveImportedA2aTarget   a local agent id -> peer, publication, grant, dispatchable
 *
 * FAIL CLOSED is the whole contract. Every path that cannot prove admission
 * returns a denial with a reason; none returns a partial result, a default
 * agent, or a local fallback. An imported agent whose store mapping is missing
 * does NOT run locally and does NOT fall back to main -- it fails, visibly,
 * which is what `docs/architecture.md` requires of every incomplete execution
 * surface.
 *
 * THE CALLER'S WORD IS NOT EVIDENCE. `authorizeA2aRequest` takes the addressed
 * agent from the ROUTE, not from the request body, and derives the executing
 * local agent from the grant rather than from anything the peer sent. A peer
 * that names a different agent, a local agent id or an operator principal in
 * its payload changes nothing here.
 *
 * REGISTRATION AND DISPATCH ELIGIBILITY ARE SEPARATE CLAIMS
 * (`engram/concepts/decisions/agent-registration-authority.md`).
 * `resolveImportedA2aTarget` resolves a revoked or pending import: the roster
 * keeps showing it with its state, per `docs/access.md` ("a remote registration
 * remains present while offline or revoked"), and `dispatchable` is false. A
 * caller that dispatches on existence rather than on `dispatchable` is the bug
 * this shape exists to make obvious.
 */

import { isImportedAgentId } from "../agents/policy/imported-agents.js";
import { A2A_INCOMING_GRANT_DIRECTION, type A2aGrantDirection, isA2aGrantUsable } from "../canon/a2a-grant-state.js";
import {
  A2A_REMOTE_DISPATCH_AVAILABLE,
  A2A_TARGET_UNAVAILABLE_REASONS,
  type A2aTargetUnavailableReason,
} from "./contract.js";
import { type A2aIdentityUnavailableReason, loadA2aInstanceIdentity } from "./identity.js";
import { isA2aOpenGranteePeerId } from "./open/types.js";
import { type A2aSignatureDenialReason, verifyA2aRequestSignature } from "./request-auth.js";
import {
  findLatestA2aGrant,
  findLiveA2aGrant,
  getA2aGrant,
  getA2aImportedAgent,
  revokeA2aGrant,
} from "./store/grants.js";
import { consumeA2aNonce } from "./store/nonces.js";
import { getA2aPeer, getA2aPeerByKeyId, getSelfA2aPeer, moveA2aPeerToKey, upsertA2aPeer } from "./store/peers.js";
import { findA2aPublishedAgent, getA2aPublishedAgent } from "./store/publications.js";
import type { A2aGrant, A2aImportedAgent, A2aPeer, A2aPublishedAgent } from "./store/types.js";
import { getA2aTransport } from "./transport/types.js";

export type A2aAuthorizationDenialReason =
  | A2aSignatureDenialReason
  /** Signed by this instance's own key. A public URL grants nothing, owner included. */
  | "self_peer"
  /** The route named an agent this instance has not published. */
  | "unknown_publication"
  /** Authenticated, but this peer was never granted this publication. */
  | "no_grant"
  /** The grant existed and a human ended it. */
  | "grant_revoked"
  /** The grant exists but no human has approved it yet. */
  | "grant_pending"
  /**
   * The request arrived at an authority this instance does not answer for.
   * `@authority` and `@scheme` are signed, but a signature only binds them to
   * whatever the verifier reconstructed: without comparing that against a
   * configured origin, a proxy or a second hostname pointed at this instance
   * lets a peer's signature verify for a host it never meant to address.
   */
  | "wrong_origin"
  /**
   * This instance cannot read its own identity, so it cannot be sure which key
   * is its own and cannot sign anything back. Not the caller's fault and not
   * fixable by retrying: a person has to restore or rotate the key file.
   */
  | "identity_unavailable";

export type A2aAuthorizedRequest = {
  /** The authenticated peer. Never this instance. */
  peer: A2aPeer;
  /** State `active`, and always an INCOMING grant: a peer using an agent we published. */
  grant: A2aGrant;
  publication: A2aPublishedAgent;
  /** The local agent that will execute, derived from the grant. */
  localAgentId: string;
  signature: { keyId: string; nonce: string; createdAtMs: number };
};

export type A2aAuthorizationResult =
  | { ok: true; authorized: A2aAuthorizedRequest }
  | {
      ok: false;
      reason: A2aAuthorizationDenialReason;
      /**
       * 401 when we could not establish who is calling, 403 when we could and
       * they may not, 503 when this instance is the thing that is broken.
       */
      status: 401 | 403 | 503;
      /** Operator-facing detail for the denials a person has to act on. */
      detail?: string;
    };

export type A2aAuthorizeInput = {
  method: string;
  /**
   * The absolute URL this request arrived at, as the ingress reconstructed it.
   *
   * `@authority` and `@path` are signed, so behind a proxy that rewrites either
   * one the reconstruction must reproduce what the peer signed. That belongs to
   * the ingress; this function does not guess and does not repair.
   */
  url: string;
  headers: Record<string, string | string[] | undefined>;
  /** The raw body bytes, exactly as received, before any parsing. */
  body: string | Uint8Array;
  /** The local agent id the ROUTE addressed. Never read from the body. */
  targetAgentId: string;
  /**
   * The origin this instance answers for, as `https://host[:port]`.
   *
   * REQUIRED, and required rather than optional on purpose: an optional
   * audience check is one nobody remembers to pass. The ingress resolves it
   * from the instance's configured public base URL and reconstructs `url` to
   * match; the two have to agree or every request fails, which is the loud
   * failure to prefer over a quiet one.
   */
  expectedOrigin: string;
  now?: () => number;
};

/**
 * An origin in the one form both sides compare.
 *
 * MOVED to `./origin.ts` and re-exported here. The store normalises a grant's
 * return origin now, and a store importing this module would be a cycle; the
 * name stays because section 01's handoff lists it as a public contract and
 * every caller reaches it through here.
 */
export { normalizeA2aOrigin } from "./origin.js";
import { normalizeA2aOrigin } from "./origin.js";

/** Signature failures we cannot attribute to a caller are 401; the rest are 403. */
const UNAUTHENTICATED_REASONS = new Set<A2aAuthorizationDenialReason>([
  "wrong_origin",
  "missing_signature",
  "malformed_signature",
  "unknown_peer",
  "bad_signature",
  "stale_signature",
  "wrong_tag",
  "digest_mismatch",
  "replayed_nonce",
]);

function deny(reason: A2aAuthorizationDenialReason, detail?: string): Extract<A2aAuthorizationResult, { ok: false }> {
  const status = reason === "identity_unavailable" ? 503 : UNAUTHENTICATED_REASONS.has(reason) ? 401 : 403;
  return { ok: false, reason, status, ...(detail ? { detail } : {}) };
}

/**
 * Authorize one incoming A2A request.
 *
 * The order matters and is deliberate: prove the signature before touching the
 * grant tables, so an unauthenticated caller cannot probe which agents exist or
 * which peers hold grants by reading the difference between refusals.
 */
export async function authorizeA2aRequest(input: A2aAuthorizeInput): Promise<A2aAuthorizationResult> {
  const authentication = await authenticateA2aPeerRequest(input);
  if (!authentication.ok) {
    return authentication;
  }
  const { peer, signature } = authentication.authenticated;

  // ONE ARM: a peer using an agent WE published. An id that names anything else
  // -- an agent we imported, a local agent we never shared, nothing at all --
  // gets one answer, so a caller cannot tell from the refusal which kind of
  // agent an id is. A host has no way to call back about an agent we imported:
  // a late reply is fetched by US, over our own outbound exchange, after a
  // contentless poke (`conversation/reply-poke.ts`).
  const self = getSelfA2aPeer();
  const publication = self ? findA2aPublishedAgent(self.peerId, input.targetAgentId) : null;
  if (!publication) {
    return deny("unknown_publication");
  }
  return authorizeInboundToOurPublication({ peer, publication, signature });
}

/** Who signed a request, proved, and nothing about what they may do. */
export type A2aAuthenticatedPeer = {
  /** A PAIRED peer. Never this instance. */
  peer: A2aPeer;
  signature: { keyId: string; nonce: string; createdAtMs: number };
};

export type A2aAuthenticationResult =
  | { ok: true; authenticated: A2aAuthenticatedPeer }
  | Extract<A2aAuthorizationResult, { ok: false }>;

/**
 * Prove WHO sent one request, and decide nothing about what they may do.
 *
 * THE AUTHENTICATION HALF OF `authorizeA2aRequest`, CALLABLE ON ITS OWN, and the
 * same statements in the same order: this instance's own identity, the origin
 * the request arrived at, the RFC 9421 signature against a PAIRED peer's key
 * with its nonce consumed, the peer row, and the refusal of this instance's own
 * key. `authorizeA2aRequest` calls it and adds its one arm, so there is one
 * copy of the rule.
 *
 * WHY IT IS SEPARATE. That arm asks for an agent WE published, which is the
 * right question for a conversation and the wrong one for a file: a host
 * fetching a set from an importer is a paired peer that uses no publication of
 * the importer's. A caller of this function OWES ITS OWN AUTHORISATION, asked
 * after it and on every request, because a verified signature says who is
 * calling and never that they may.
 */
export async function authenticateA2aPeerRequest(
  input: Omit<A2aAuthorizeInput, "targetAgentId">,
): Promise<A2aAuthenticationResult> {
  const now = input.now ?? Date.now;

  // Before anything else: can this instance still read its own key? If not it
  // cannot tell its own signature from a peer's, cannot sign a reply, and must
  // not guess. Denying here keeps a damaged key file from being answered as an
  // ordinary authorization failure, which is what would send an operator
  // hunting for a revoked grant that is not revoked.
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return deny("identity_unavailable", identity.detail);
  }

  // Before the crypto: is this request even addressed to us? The signature
  // covers the authority the VERIFIER reconstructed, so on its own it proves
  // the peer and the reconstruction agree, not that either is this instance.
  const expected = normalizeA2aOrigin(input.expectedOrigin);
  const arrived = normalizeA2aOrigin(input.url);
  if (!expected || !arrived || expected !== arrived) {
    return deny(
      "wrong_origin",
      `this instance answers for ${expected ?? "no configured origin"}; the request was reconstructed at ${arrived ?? "an unreadable origin"}`,
    );
  }

  const verification = await verifyA2aRequestSignature({
    method: input.method,
    url: input.url,
    headers: input.headers,
    body: input.body,
    now,
    lookupPeerPublicKey: (keyId) => getA2aPeerByKeyId(keyId)?.publicKey ?? null,
    consumeNonce: (params) => consumeA2aNonce({ ...params, now }),
  });
  if (!verification.ok) {
    return deny(verification.reason);
  }

  const peer = getA2aPeerByKeyId(verification.keyId);
  if (!peer) {
    // The key verified a moment ago and the row is gone: a concurrent removal.
    // Treat it as an unknown peer rather than continuing on a stale read.
    return deny("unknown_peer");
  }
  if (peer.isSelf) {
    // `docs/access.md`: a public URL never grants access, including to the same
    // owner. Our own key proves possession of our own private key and nothing
    // about an approval.
    return deny("self_peer");
  }

  return {
    ok: true,
    authenticated: {
      peer,
      signature: {
        keyId: verification.keyId,
        nonce: verification.nonce,
        createdAtMs: verification.createdAtMs,
      },
    },
  };
}

/** A peer using an agent WE published. The only thing this surface authorises. */
function authorizeInboundToOurPublication(params: {
  peer: A2aPeer;
  publication: A2aPublishedAgent;
  signature: { keyId: string; nonce: string; createdAtMs: number };
}): A2aAuthorizationResult {
  const live = findLiveA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: params.peer.peerId,
    publicationId: params.publication.publicationId,
  });
  if (!live) {
    const latest = findLatestA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: params.peer.peerId,
      publicationId: params.publication.publicationId,
    });
    return deny(latest?.state === "revoked" ? "grant_revoked" : "no_grant");
  }
  if (!isA2aGrantUsable(live.state)) {
    return deny("grant_pending");
  }
  if (isA2aOpenGranteePeerId(live.granteePeerId)) {
    // AN OPEN GRANT IS NOT REACHABLE FROM THIS ARM, and this is the belt beside
    // the braces. The lookup above is keyed on `peer.peerId`, which the store
    // mints as a UUID, and `@open` is not one, so nothing should ever get here;
    // saying so explicitly makes the property a line of code rather than an
    // accident of two id shapes, and it is the direction a mistake must fall.
    // The open route has its own admission and never calls this function.
    return deny("no_grant");
  }
  return {
    ok: true,
    authorized: {
      peer: params.peer,
      grant: live,
      publication: params.publication,
      localAgentId: params.publication.hostAgentId,
      signature: params.signature,
    },
  };
}

/**
 * The live grant covering one peer and one publication in one direction, or
 * null. Callers recheck this on every operation, including a resumed download
 * and a reply delivered after the fact, because a revocation between the first
 * check and the last byte must stop the transfer.
 */
export function lookupA2aGrantForTarget(params: {
  direction: A2aGrantDirection;
  granteePeerId: string;
  publicationId: string;
}): A2aGrant | null {
  const grant = findLiveA2aGrant(params);
  return grant && isA2aGrantUsable(grant.state) ? grant : null;
}

/**
 * End a grant.
 *
 * Terminal and idempotent. It stops new access and outbound delivery for that
 * grant only: the peer's other grants, and the opposite-direction grant of a
 * reciprocal pair, are untouched. It cannot retract what the peer already
 * received, and no caller should tell an operator otherwise.
 */
export async function revokeA2aGrantById(grantId: string, now: () => number = Date.now): Promise<A2aGrant | null> {
  return await revokeA2aGrant(grantId, now);
}

/** Owned by the contract, re-exported here because the target type carries it. */
export type { A2aTargetUnavailableReason };

export type A2aImportedTarget = {
  localAgentId: string;
  registration: A2aImportedAgent;
  peer: A2aPeer;
  publication: A2aPublishedAgent;
  grant: A2aGrant;
  /** False when the registration exists but no work may be sent through it. */
  dispatchable: boolean;
  reason?: A2aTargetUnavailableReason;
};

export type A2aTargetResolution =
  | { ok: true; target: A2aImportedTarget }
  /**
   * `not_imported`  the id is not registered with the `a2a` execution kind
   * `unmapped`      registered as `a2a` but the store has no mapping for it
   * `unknown_grant` / `unknown_publication` / `unknown_peer`  a broken chain
   */
  | { ok: false; reason: "not_imported" | "unmapped" | "unknown_grant" | "unknown_publication" | "unknown_peer" };

/**
 * Resolve a local agent id to the remote agent behind it.
 *
 * `not_imported` is returned for ordinary local agents, which is how a caller
 * distinguishes "dispatch this here" from "this is somebody else's". Every
 * other failure is a broken chain, and all of them deny: an `a2a` registration
 * with no mapping must never quietly execute on the local runtime, because a
 * remote agent running locally is exactly the confusion the resource boundary
 * exists to prevent.
 */
export function resolveImportedA2aTarget(localAgentId: string): A2aTargetResolution {
  if (!isImportedAgentId(localAgentId)) {
    return { ok: false, reason: "not_imported" };
  }
  const registration = getA2aImportedAgent(localAgentId);
  if (!registration) {
    return { ok: false, reason: "unmapped" };
  }
  const grant = getA2aGrant(registration.grantId);
  if (!grant) {
    return { ok: false, reason: "unknown_grant" };
  }
  const publication = getA2aPublishedAgent(grant.publicationId);
  if (!publication) {
    return { ok: false, reason: "unknown_publication" };
  }
  const peer = getA2aPeer(publication.hostPeerId);
  if (!peer) {
    return { ok: false, reason: "unknown_peer" };
  }
  // Three questions, and all three have to say yes. The grant is authority,
  // the build's constant is capability, and a transport BOUND IN THIS PROCESS
  // is the third: a roster row that says reachable in a process that never
  // installed the routes is a badge a person acts on and a send that cannot
  // happen. `dispatch/remote-execution.ts` asks the same three at the moment of
  // dispatch, so the refusal was always truthful and only the row over-claimed
  // -- which is the half a person reads. Asking here costs a module-level read
  // (`getA2aTransport` returns a bound variable), so the old reason for leaving
  // it out, that a roster row is read far more often than a turn is sent, does
  // not buy anything.
  const authorized = isA2aGrantUsable(grant.state);
  const canDispatch = A2A_REMOTE_DISPATCH_AVAILABLE && getA2aTransport() !== null;
  const reason = !authorized
    ? grant.state === "revoked"
      ? A2A_TARGET_UNAVAILABLE_REASONS.grantRevoked
      : A2A_TARGET_UNAVAILABLE_REASONS.grantPending
    : canDispatch
      ? undefined
      : A2A_TARGET_UNAVAILABLE_REASONS.noTransport;
  return {
    ok: true,
    target: {
      localAgentId,
      registration,
      peer,
      publication,
      grant,
      dispatchable: authorized && canDispatch,
      ...(reason ? { reason } : {}),
    },
  };
}

/**
 * Make sure this instance has a peer row for its own key.
 *
 * Its own row is what lets an export grant name a publication this instance
 * hosts, and what lets `authorizeA2aRequest` recognise and refuse a request
 * signed by our own key.
 */
export type A2aSelfPeerResult =
  | { ok: true; peer: A2aPeer }
  | { ok: false; reason: A2aIdentityUnavailableReason; detail: string };

export async function ensureSelfA2aPeer(now: () => number = Date.now): Promise<A2aSelfPeerResult> {
  const loaded = loadA2aInstanceIdentity();
  if (!loaded.ok) {
    return { ok: false, reason: loaded.reason, detail: loaded.detail };
  }
  const identity = loaded.identity;
  const existing = getSelfA2aPeer();
  if (existing && existing.keyId === identity.keyId) {
    return { ok: true, peer: existing };
  }
  if (existing) {
    // A local rotation. The row moves onto the new key rather than a second
    // self row appearing, so our publications keep their ids and no stale key
    // is left behind as an ordinary peer that could still be granted access.
    const moved = await moveA2aPeerToKey({
      peerId: existing.peerId,
      publicKey: identity.publicKey,
      now,
    });
    if (moved) {
      return { ok: true, peer: moved };
    }
  }
  return {
    ok: true,
    peer: await upsertA2aPeer({
      publicKey: identity.publicKey,
      isSelf: true,
      now,
    }),
  };
}
