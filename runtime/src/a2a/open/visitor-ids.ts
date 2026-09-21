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
 *   - `contextId` and `taskId` must AGREE (section 3.4.2). That stops a caller
 *     pairing its own conversation with another visitor's task. It does NOT
 *     make a leaked task id harmless, and an earlier draft of this line said it
 *     did: see `A2aOpenTaskId` below for why no conformant endpoint can.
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
 * THE SEPARATOR IN A TASK ID, and it is deliberately not in the secret alphabet.
 *
 * base64url is `[A-Za-z0-9_-]`, so a full stop cannot occur inside either half
 * and the split is unambiguous however the caller mangles it.
 */
const TASK_ID_SEPARATOR = ".";

/**
 * A task id CARRIES ITS CONVERSATION, and A2A left no other way.
 *
 * `tasks/get`, `tasks/cancel` and `tasks/subscribe` give the server a task id
 * and nothing else -- there is no `contextId` on any of the three request types
 * -- and `Task.contextId` is a REQUIRED field of the answer. On the paired
 * route that is free, because the row holds the peer's own context id in the
 * clear. Here the row holds a digest, and a digest cannot be turned back into
 * the id the visitor holds. A server that answered with the digest, or with an
 * empty string, would either leak the stored form or hand a conformant client a
 * `contextId` that fails the moment it sends with it.
 *
 * So an open task id is two server-issued secrets joined by a separator:
 * `<conversation secret>.<task secret>`. A2A says a client SHOULD treat a
 * server-generated id as opaque, and this one is: 87 characters the caller
 * echoes and never parses.
 *
 * WHAT IT BUYS. The pair agreement A2A section 3.4.2 requires stops being a
 * lookup and becomes STRUCTURAL: the conversation half is hashed and compared
 * against the row's own `context_key`, so a caller cannot pair its own
 * conversation with another visitor's task, and cannot tamper with either half
 * without the comparison failing.
 *
 * WHAT IT COSTS, SAID PLAINLY. Possession of an open task id implies
 * possession of its conversation id, so a leaked task id admits to sending in
 * that conversation and not only to reading that one task. An earlier corollary
 * of this design, that "a leaked task id alone does not admit", is WITHDRAWN
 * (`{a80}`, 2026-09-21): on this endpoint both ids are BEARER CAPABILITIES, and
 * whoever holds a visitor's task id is that visitor. That is what "no
 * Easy-specific requirement on the caller" costs.
 *
 * AND NO STORAGE TRICK BUYS IT BACK, which an earlier draft of this comment got
 * wrong. It said a stronger property was available and unbuilt: encrypt the
 * conversation half under an instance key, so only the server can read it. That
 * changes nothing a caller can observe. `tasks/get` is REQUIRED to answer with
 * the task's `contextId`, so any conformant endpoint hands the plaintext
 * conversation id to whoever presents the task id, however the server kept it.
 * The property is not unbuilt, it is unavailable. `tasks/subscribe` on a live
 * task streams that conversation's replies besides, so a task id was never only
 * a state probe.
 *
 * What an implementer is owed instead is the sentence: both ids are secrets of
 * one visitor's session, and belong in the page's memory and never in a URL.
 */
export type A2aOpenTaskId = {
  /** `<conversation secret>.<task secret>`. What the caller is given. */
  id: string;
  /** The digest of the TASK half, which is what `peer_task_id` holds. */
  storedId: string;
  /** The conversation this task belongs to, in plaintext. */
  contextId: string;
};

/** A fresh task id inside one conversation. */
export function mintA2aOpenTaskId(contextId: string): A2aOpenTaskId {
  const task = mintA2aOpenVisitorId();
  return { id: `${contextId}${TASK_ID_SEPARATOR}${task.id}`, storedId: task.storedId, contextId };
}

/**
 * Split a presented task id into the two digests it claims, or null.
 *
 * Null for anything that is not two well-formed halves, which is the same
 * answer an id that never existed gets. The CALLER still has to compare
 * `contextStoredId` against the row's own conversation before acting: this
 * function reads the claim, it does not believe it.
 */
export function readA2aOpenTaskId(
  presented: unknown,
): { contextId: string; contextStoredId: string; taskStoredId: string } | null {
  if (typeof presented !== "string") {
    return null;
  }
  const separator = presented.indexOf(TASK_ID_SEPARATOR);
  if (separator <= 0) {
    return null;
  }
  const contextId = presented.slice(0, separator);
  const taskId = presented.slice(separator + 1);
  const contextStoredId = storedA2aOpenVisitorId(contextId);
  const taskStoredId = storedA2aOpenVisitorId(taskId);
  if (!contextStoredId || !taskStoredId) {
    return null;
  }
  return { contextId, contextStoredId, taskStoredId };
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
