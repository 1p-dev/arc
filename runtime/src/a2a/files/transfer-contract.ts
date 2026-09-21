/**
 * The receiving half of a content transfer: what a downloader may be told, what
 * it may spend, and which refusals end a reference rather than pausing it.
 *
 * SEPARATE FROM `content-contract.ts` AND IMPORTING IT. That module owns the
 * facts BOTH sides share -- the wire version, the header names, the sender's
 * refusal tokens, the ceilings. This one owns the facts only a receiver has:
 * the caps it gives its own fetch, and the terminal-versus-retryable split,
 * which is a judgement about what to do next and belongs to the side that acts.
 *
 * TERMINAL MEANS "THIS REFERENCE IS OVER". `docs/content-http-contract.md`
 * names four of them -- `content_changed`, `content_missing`,
 * `content_grant_expired`, `content_grant_revoked` -- and the reason they are
 * terminal rather than retryable is that each says the SHARE has ended, not
 * that the network was busy. Retrying one is a loop that cannot succeed, and
 * `docs/files.md` requires a changed or deleted source to need a new explicit
 * share rather than a quiet renewal.
 */

import crypto from "node:crypto";
import type { A2aOutboundCaps } from "../outbound-fetch.js";
import {
  A2A_CONTENT_IDLE_TIMEOUT_MS,
  A2A_CONTENT_REFUSALS,
  A2A_CONTENT_TOTAL_TIMEOUT_MS,
} from "./content-contract.js";

/**
 * Every way a download ends badly, in one vocabulary.
 *
 * The peer's own tokens are reused rather than renamed, so a reason shown in a
 * chat on this instance is the same word the other instance logged. The ones
 * below them are this side's: nothing the peer said, but something this
 * instance decided about what it was told.
 */
export const A2A_TRANSFER_REFUSALS = {
  // Echoed from the route. `content-contract.ts` owns the spellings.
  unknownContentGrant: A2A_CONTENT_REFUSALS.unknownContentGrant,
  contentGrantExpired: A2A_CONTENT_REFUSALS.contentGrantExpired,
  contentGrantRevoked: A2A_CONTENT_REFUSALS.contentGrantRevoked,
  contentMissing: A2A_CONTENT_REFUSALS.contentMissing,
  contentChanged: A2A_CONTENT_REFUSALS.contentChanged,
  rangeNotSatisfiable: A2A_CONTENT_REFUSALS.rangeNotSatisfiable,
  contentBusy: A2A_CONTENT_REFUSALS.contentBusy,
  /** The peer's own limiter. Its spelling is the protocol route's. */
  tooManyRequests: "too_many_requests",

  // This side's.
  /** A content version this build does not know. A closed union, default deny. */
  unsupportedContentVersion: "unsupported_content_version",
  /** The offer is missing the length, the digest or a usable location. */
  referenceUnusable: "reference_unusable",
  /** The uri is not on the origin a person approved for this connection. */
  destinationNotAllowed: "destination_not_allowed",
  /** The connection grant is gone, pending, or points the wrong way. */
  grantNotUsable: "grant_not_usable",
  /** There is not enough room, on this instance's own measurement. */
  storageRefused: "storage_refused",
  /** A 200 to a range request, or a `Content-Range` that is not the one asked for. */
  rangeNotHonoured: "range_not_honoured",
  /**
   * Something answered, and it was not the share.
   *
   * A 200 or 206 carrying NONE of this transfer's headers. The case that named
   * it is real and was seen on a live pair: during a peer's redeploy its reverse
   * proxy briefly answers everything with the UI's index page under 200, the
   * content route included. Those bytes are not the file and are not a refusal
   * either, so this is a TRANSPORT failure and retryable -- the peer is coming
   * back up, and ending the reference over a redeploy would need a new share for
   * a file that never changed. Distinct from `unsupported_content_version`,
   * which is an Easy route on a contract this build does not know and IS
   * terminal.
   */
  notTheContentRoute: "not_the_content_route",
  /** What the route says the file is, is not what the offer said. */
  lengthMismatch: "length_mismatch",
  /** The whole file did not hash to what was pinned. Nothing is published. */
  hashMismatch: "hash_mismatch",
  /** The verified file could not be written where it was meant to go. */
  destinationUnavailable: "destination_unavailable",
  /** The stream stopped: a socket, a deadline, a cap. */
  transferInterrupted: "transfer_interrupted",
  /**
   * SOMEBODY HERE STOPPED IT, which is not a fault and not the peer's doing.
   *
   * An `AbortError` used to fall through to `peer_unreachable`, so a person's
   * own cancellation was reported as the other instance being unreachable and
   * invited a retry against an instance that was answering perfectly well. The
   * two are told apart by asking THIS side's signal: the guard merges a caller's
   * signal with its own deadline, so an abort with an un-aborted caller signal is
   * a timeout and keeps saying so.
   */
  transferCancelled: "transfer_cancelled",
  /** No answer at all. */
  peerUnreachable: "peer_unreachable",
  /** This connection already has its bounded transfers running. */
  transferBudgetExceeded: "transfer_budget_exceeded",
  /**
   * The OTHER instance says it did not get the file, and did not say why.
   *
   * The one token a sender needs that a receiver never produces. A receipt
   * carries `verified: false` and a reason from this vocabulary, and both halves
   * of "no reason" end here: a peer that sent none, and a peer that sent a word
   * this build does not know (`wire/receipt.ts` degrades an unknown reason
   * rather than refusing the whole receipt, because `verified: false` is the
   * load-bearing half). Saying "it did not arrive and the other end did not say
   * why" is the truth; inventing a cause would not be.
   */
  peerDidNotSay: "peer_did_not_say",
} as const;

export type A2aTransferRefusal = (typeof A2A_TRANSFER_REFUSALS)[keyof typeof A2A_TRANSFER_REFUSALS];

/**
 * The ones a later attempt could get past, WITHOUT a new share.
 *
 * Everything not named here is terminal, which is the fail-closed direction: a
 * token this build does not recognise ends the reference rather than being
 * retried for ever against a peer that has already said no.
 */
const RETRYABLE: ReadonlySet<string> = new Set<string>([
  A2A_TRANSFER_REFUSALS.contentBusy,
  A2A_TRANSFER_REFUSALS.tooManyRequests,
  A2A_TRANSFER_REFUSALS.peerUnreachable,
  A2A_TRANSFER_REFUSALS.transferInterrupted,
  A2A_TRANSFER_REFUSALS.transferBudgetExceeded,
  // A cancellation is a decision somebody took here, so the share is untouched
  // and the partial is kept: whoever stopped it may start it again, and the
  // bytes already on disk are what makes that cheap. Terminal would destroy
  // them, which is the one thing a cancellation must not cost.
  A2A_TRANSFER_REFUSALS.transferCancelled,
  // A peer mid-redeploy, whose proxy is answering for a route that is not up
  // yet. Asking again in a minute is exactly the right thing to do.
  A2A_TRANSFER_REFUSALS.notTheContentRoute,
  // Somebody freeing space, or another transfer finishing, makes this work
  // without the sharer doing anything. It is still reported in both chats: a
  // retry that nobody asked for is not what "retryable" licenses here.
  A2A_TRANSFER_REFUSALS.storageRefused,
]);

export function isA2aTransferRefusalTerminal(refusal: string): boolean {
  return !RETRYABLE.has(refusal);
}

/**
 * A log-safe stand-in for a content-grant id.
 *
 * THE ID IS A CAPABILITY, NOT A NAME. It is the whole of what a peer needs to
 * ask for those bytes, so it does not belong in a log line, a refusal detail or
 * a metric -- the same reason the outbound guard has the PATH redacted out of
 * its own audit line for A2A destinations, since a content URL carries the id
 * in its path. Twelve hex characters of its digest correlate two lines about one
 * transfer and hand nobody anything.
 *
 * It lives here rather than in the downloader because BOTH sides now log about
 * a share: the receiver while it fetches, and the sender when a receipt comes
 * back. A second copy of this function is a second chance to write the id out
 * in clear.
 */
export function a2aTransferTag(contentGrantId: string): string {
  return crypto.createHash("sha256").update(contentGrantId).digest("hex").slice(0, 12);
}

/**
 * How long this instance waits before trying one transfer again, and when it
 * stops trying.
 *
 * R8 IS WHAT THIS CLOSES. The review of the receiver recorded that a retryable
 * answer had no bound anywhere -- no backoff, no ceiling, no read of
 * `Retry-After` -- and said chunk C owns it: "cap attempts per (share, digest),
 * honour `Retry-After`, and back off, before anything retries at all". These
 * are the numbers, and the row's `attempts` and `next_attempt_at` are where
 * they are kept, so the bound survives a restart rather than living in whatever
 * loop happened to be running.
 *
 * ONE COUNT OVER BOTH HALVES OF A TRANSFER, deliberately. A download retry and
 * a receipt retry are both this instance asking the SAME peer about the SAME
 * file, so a peer that is down should exhaust one budget and not two. The one
 * place the count is cleared is a transfer reaching `received`: the download can
 * never be claimed again from that state, and a transfer that actually arrived
 * deserves a full budget for telling the other chat so.
 *
 * FOUR WAITS AND THEN STOP. A minute covers a restart, an hour covers a
 * redeploy, and past that the share's own twelve-hour TTL is closing in and a
 * peer that has not answered in over an hour is not going to be fixed by asking
 * again. Stopping is a real answer: the row keeps its state and its reason, and
 * both chats have already been told what is known.
 */
export const A2A_TRANSFER_RETRY_BACKOFF_MS: readonly number[] = [60_000, 300_000, 900_000, 3_600_000];

/** Including the attempt that has just failed. */
export const A2A_TRANSFER_MAX_ATTEMPTS = A2A_TRANSFER_RETRY_BACKOFF_MS.length + 1;

/**
 * When a transfer that has just failed may be tried again, or null for never.
 *
 * `attempts` COUNTS THE ONE THAT JUST FAILED, which is what the row holds after
 * the store has been told about it. So the first failure waits the first
 * interval, and the attempt after the last interval is the one that stops.
 */
export function a2aTransferNextAttemptAt(params: { attempts: number; now: number }): number | null {
  const wait = A2A_TRANSFER_RETRY_BACKOFF_MS[params.attempts - 1];
  return wait === undefined ? null : params.now + wait;
}

/**
 * Whether a transfer may be tried now, from what its row says.
 *
 * Asked by every arm that could start one, so the bound holds whichever of them
 * is running: a boot sweep that asked only "is this row unfinished" would retry
 * a dead peer once per boot for ever, which is the unbounded loop R8 names.
 */
export function a2aTransferMayBeAttempted(params: {
  attempts: number;
  nextAttemptAtMs?: number;
  now: number;
}): boolean {
  if (params.attempts >= A2A_TRANSFER_MAX_ATTEMPTS) {
    return false;
  }
  return params.nextAttemptAtMs === undefined || params.nextAttemptAtMs <= params.now;
}

/**
 * The slowest link this instance will keep a transfer open for.
 *
 * It is the sender's own number read backwards: the route allows one hour for
 * its 1 GB ceiling, which is 280 KiB/s sustained, so a receiver that gave up
 * sooner would abandon transfers the sender is still happily serving. Rounded
 * down to 256 KiB/s so the receiver is the more patient of the two.
 */
export const A2A_DOWNLOAD_MIN_THROUGHPUT_BYTES_PER_SECOND = 256 * 1024;

/**
 * The floor under the derived deadline.
 *
 * A small file still needs the peer's agent-card round trip, the signature and
 * the route's pre-header chunk verification, and dividing a few kilobytes by a
 * throughput gives a deadline shorter than any of them.
 */
export const A2A_DOWNLOAD_MIN_TOTAL_MS = 30_000;

/**
 * How long this side waits for a byte before calling the transfer stalled.
 *
 * HALF AS LONG AGAIN AS THE SENDER'S, deliberately. The route destroys a
 * response that has made no progress for `A2A_CONTENT_IDLE_TIMEOUT_MS`, and two
 * timers set to the same value race: the one that fires first decides what the
 * operator is told, and the sender's refusal is the more informative of the two
 * because it knows why it stopped. This one is the backstop for a sender that
 * has gone away without saying so.
 */
export const A2A_DOWNLOAD_IDLE_MS = Math.round(A2A_CONTENT_IDLE_TIMEOUT_MS * 1.5);

/** What a `HEAD` may spend: no body worth the name, and a refusal is one line. */
export const A2A_DOWNLOAD_HEAD_CAPS: A2aOutboundCaps = { totalMs: 30_000, maxBytes: 64 * 1024 };

/**
 * What one ranged `GET` may spend, sized by what is left to fetch.
 *
 * THE BYTE CAP IS THE DECLARED LENGTH AND NOTHING MORE. A peer that sends more
 * than it said it would is either lying about the file or serving a different
 * one, and either way this instance stops reading at the number it admitted
 * storage against rather than at whatever arrives. `docs/files.md` calls this
 * enforcing the admitted byte bound while streaming, and the cap is where it is
 * enforced rather than in a counter that could be forgotten.
 */
export function a2aDownloadCaps(remainingBytes: number): A2aOutboundCaps {
  const derived = Math.ceil((remainingBytes / A2A_DOWNLOAD_MIN_THROUGHPUT_BYTES_PER_SECOND) * 1000);
  return {
    totalMs: Math.min(Math.max(derived, A2A_DOWNLOAD_MIN_TOTAL_MS), A2A_CONTENT_TOTAL_TIMEOUT_MS),
    idleMs: A2A_DOWNLOAD_IDLE_MS,
    maxBytes: remainingBytes,
  };
}
