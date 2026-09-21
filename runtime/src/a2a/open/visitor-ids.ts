/**
 * The conversation id IS the capability, so it is minted here and stored hashed.
 *
 * THE HAZARD, EXACTLY. A conversation is keyed "<grantId>:<peerContextId>" and
 * a task "<grantId>:<peerTaskId>". On the paired wire the grant half separates
 * callers, because a grant belongs to one approved peer; on the open wire ONE
 * grant (`@open`) is shared by every visitor of that link, so the grant half
 * separates nobody and `role === "server"` is true for all of them. The
 * caller-chosen segment is the only thing left, and the paired handler admits a
 * NEW conversation for any unrecognised context id -- so a visitor sending
 * `contextId: "1"` would create the conversation keyed 1 and the next visitor
 * sending `contextId: "1"` would walk into it, read the first one's replies and
 * append to their chat. That is the whole reason the open route has a request
 * handler of its own rather than a flag on the paired one.
 *
 * THE DISCRIMINANT IS IN THE KEY, and it is 256 bits. The design rejected a
 * per-conversation secret the client presents, by name, because it is an
 * Easy-specific requirement on the caller and a client built from the published
 * specification alone would not know to send it. A second 256-bit secret beside
 * a 256-bit id would also double the bits and not the security: both ride the
 * same request through the same proxy and leak through the same holes. A2A
 * section 13.1 asks an implementer to state the authorisation model, and this
 * is it: possession of the server-issued conversation id, or of the
 * server-issued task id, is the authority, and there is no other.
 *
 * AND THE STORED FORM IS THE DIGEST, WHICH THE DESIGN DID NOT SAY. `a2a_contexts`
 * holds `peer_context_id` in the clear, correctly, because on the paired route
 * it is not a secret: it is a name the peer chose and sends every time. Here it
 * is the whole capability, so storing it in the clear would make a backup, a
 * support dump or easy.db on the PVC a hijack kit for every live conversation on
 * the link. So for an OPEN row the column holds the SHA-256 of the id and the
 * plaintext exists only in the request being served and its answer.
 *
 * NO MIGRATION, AND THAT IS A PROPERTY RATHER THAN A HOPE. Both columns are
 * already TEXT NOT NULL with UNIQUE (grant_id, peer_*_id). A 64-character hex
 * digest is a keyable segment by the existing grammar
 * (`conversation/correlation.ts` bounds a segment at 256 characters and refuses
 * control characters), so `a2aContextKey`, `a2aTaskKey`, `findA2aContext` and
 * `markA2aContextsRevoked` work unchanged, and the per-grant UNIQUE constraint
 * gives exactly one row per (open grant, hashed id). Grant scoping is also what
 * keeps paired plaintext and open digests apart in one table: they are never
 * compared, because a lookup always carries the grant.
 *
 * WHAT THE HANDLER OWES, which this module cannot enforce for it:
 *
 *   - a caller-chosen `contextId` on a FIRST message is REFUSED, never adopted.
 *     A2A section 3.4.1 requires this independently: an agent that cannot accept
 *     a client-provided contextId "MUST reject the request with an error and
 *     MUST NOT generate a new contextId for the response".
 *   - `contextId` and `taskId` must AGREE (section 3.4.2), so a leaked task id
 *     alone does not admit.
 *   - unknown and not-yours are one answer, in token, status, headers, timing
 *     class and budget effect.
 *   - the plaintext is threaded through to the SSE frames and to `resubscribe`
 *     from the request being served, because the row no longer holds it.
 */

import { isKeyableSegment } from "../conversation/correlation.js";
import {
  a2aOpenDigestHandle,
  a2aOpenServerSecretDigestMatches,
  hashA2aOpenServerSecret,
  mintA2aOpenServerSecret,
} from "./server-secret.js";

/**
 * A server-issued id and the form the row keeps.
 *
 * Two fields rather than one so a call site cannot put the wrong one in the
 * wrong place by passing a bare string: `id` goes back to the caller and into
 * the frames of the request being served, `storedId` goes into the column.
 */
export type A2aOpenVisitorId = {
  /** The plaintext. It exists in this request and its answer, and nowhere else. */
  id: string;
  /** The SHA-256 hex that `peer_context_id` or `peer_task_id` holds. */
  storedId: string;
};

/** A fresh conversation or task id for one visitor. */
export function mintA2aOpenVisitorId(): A2aOpenVisitorId {
  const minted = mintA2aOpenServerSecret();
  return { id: minted.secret, storedId: minted.digest };
}

/**
 * The stored form of an id a caller presented, or null when it is not one this
 * endpoint could have minted.
 *
 * Null is the same answer an id that never existed gets, which is the point: a
 * caller learns nothing from the difference between "malformed" and "unknown",
 * and the bound is taken before the digest so a stranger cannot buy hashing by
 * the megabyte. The keyable check is asked as well as the shape check, because
 * the digest is about to become half of a durable primary key and the grammar
 * that owns that question is `conversation/correlation.ts`, not this module.
 */
export function storedA2aOpenVisitorId(presented: unknown): string | null {
  const digest = hashA2aOpenServerSecret(presented);
  if (!digest || !isKeyableSegment(digest)) {
    return null;
  }
  return digest;
}

/**
 * Do a presented id and a stored one match, in constant time?
 *
 * Every production lookup is a point lookup on the digest, so this can only
 * fail on a read that raced a write. It exists so the day somebody scans
 * instead of looking up, the compare is already the right one.
 */
export function a2aOpenVisitorIdMatches(presentedDigest: string | null, storedDigest: string | undefined): boolean {
  return a2aOpenServerSecretDigestMatches(presentedDigest, storedDigest);
}

/**
 * How a conversation or a task is NAMED in a log line, a page row or a metric.
 *
 * Never the id. The first eight hex of the digest is stable across a
 * conversation's life, so an operator can follow one exchange through a log,
 * and non-reversible, so the journal is not a list of live capabilities. The
 * argument is the STORED digest, which is what every caller on this side
 * already holds -- a handle taken from a plaintext would mean the plaintext had
 * reached the logging call, which is the thing this exists to prevent.
 */
export function a2aOpenVisitorIdHandle(storedId: string | undefined): string {
  return a2aOpenDigestHandle(storedId);
}
