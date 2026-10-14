/**
 * What the RECEIVER of a shared file says about it, once it has the file.
 *
 * THE RULING THIS IMPLEMENTS (`{a80}`, 2026-09-21). Receipt is a typed, signed
 * notice riding the EXISTING conversation exchange in the Player One envelope, naming
 * the content grant id, the sha256 and `verified: true`. The receiver sends it
 * only AFTER whole-file verification and publication; it is never inferred from
 * the HTTP transfer finishing, there is no new route, and it is idempotent on
 * (content grant id, sha256).
 *
 * WHY IT IS A MEMBER OF THE ENVELOPE AND NOT A SECOND KEY. `player-one.a2a` is the one
 * namespace Player One writes into an A2A metadata bag, and a message's bag already
 * carries the envelope. A second top-level key on the same bag would be a second
 * writer for one namespace and could not be versioned with it. So the receipt is
 * a MEMBER, read and written here and composed by `envelope.ts`.
 *
 * WHY IT CARRIES ITS OWN VERSION ANYWAY. The receipt is part of the CONTENT
 * contract -- it names a share and a digest -- and that contract moves for
 * different reasons than the conversation envelope's. `A2A_CONTENT_VERSION`
 * covers the route's headers and this, so a peer that gains a part kind has not
 * changed its content contract and a receiver is never made to refuse a
 * conversation because a file header gained a field.
 *
 * NO FREE TEXT, WHICH IS HOW THE PATH RULE IS KEPT. `docs/files.md` forbids a
 * private filesystem path or an unrelated storage detail crossing with a failure
 * reason. A notice that can carry a sentence has to be filtered every time one is
 * written; a notice that carries only a TOKEN from a closed vocabulary cannot
 * carry a path at all. Each chat renders its own sentence from the token, which
 * is also the rule against gating behaviour on English: the wire carries runtime
 * state and the words are made where they are read.
 *
 * TWO WAYS TO NOT UNDERSTAND, THE ENVELOPE'S OWN. A receipt whose content
 * version this build does not know is refused rather than half-read: it names a
 * digest under rules this build cannot see. A REASON this build does not know
 * degrades instead -- the load-bearing fact is `verified: false`, and a chat that
 * said nothing because it did not recognise a word would be less honest than one
 * that says the file did not arrive and cannot say why.
 */

import { A2A_CONTENT_VERSION } from "../files/content-contract.js";
import { A2A_TRANSFER_REFUSALS, type A2aTransferRefusal } from "../files/transfer-contract.js";

/** A lower-case hex SHA-256, and nothing that merely looks like one. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The shape of a content-grant id, checked because it arrives from a peer. */
const CONTENT_GRANT_ID = /^a2a_[A-Za-z0-9_-]{1,128}$/;

const KNOWN_REASONS: ReadonlySet<string> = new Set<string>(Object.values(A2A_TRANSFER_REFUSALS));

/**
 * One file's outcome, as the side that received it reports it.
 *
 * `verified` is true only after the WHOLE file hashed to `sha256` and was
 * published locally. It is never set from an HTTP transfer finishing.
 */
export type A2aWireReceipt = {
  /** Which share. The sender minted it; it means nothing to anyone else. */
  contentGrantId: string;
  /** The digest the sender pinned, echoed so (share, version) is exact. */
  sha256: string;
  verified: boolean;
  /**
   * Why not, from the transfer vocabulary. Absent when verified, and absent
   * when the word is one this build does not know.
   */
  reason?: A2aTransferRefusal;
  /** The content contract this receipt belongs to. */
  contentVersion: number;
};

export type A2aWireReceiptRead =
  | { ok: true; receipt: A2aWireReceipt }
  | {
      ok: false;
      /**
       * `absent`               the envelope carries no receipt
       * `malformed`            a receipt that cannot be read as one
       * `unsupported_version`  a content version outside what this build knows
       */
      reason: "absent" | "malformed" | "unsupported_version";
      observedVersion?: number;
    };

/** The member this build writes. The version is this build's own. */
export function writeA2aWireReceipt(receipt: Omit<A2aWireReceipt, "contentVersion">): Record<string, unknown> {
  return {
    cv: A2A_CONTENT_VERSION,
    contentGrantId: receipt.contentGrantId,
    sha256: receipt.sha256,
    verified: receipt.verified,
    // Never written beside `verified: true`: a reason on a success is a
    // contradiction, and the reader below would have to decide which half to
    // believe.
    ...(receipt.verified || !receipt.reason ? {} : { reason: receipt.reason }),
  };
}

/** Read one back, or say why not. Never throws, never partially succeeds. */
export function readA2aWireReceipt(raw: unknown): A2aWireReceiptRead {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: "absent" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "malformed" };
  }
  const row = raw as Record<string, unknown>;
  const contentVersion = typeof row.cv === "number" && Number.isInteger(row.cv) ? row.cv : null;
  if (contentVersion === null) {
    return { ok: false, reason: "malformed" };
  }
  if (contentVersion !== A2A_CONTENT_VERSION) {
    return { ok: false, reason: "unsupported_version", observedVersion: contentVersion };
  }
  const contentGrantId = typeof row.contentGrantId === "string" ? row.contentGrantId : "";
  if (!CONTENT_GRANT_ID.test(contentGrantId)) {
    return { ok: false, reason: "malformed", observedVersion: contentVersion };
  }
  const sha256 = typeof row.sha256 === "string" ? row.sha256 : "";
  if (!SHA256_HEX.test(sha256)) {
    return { ok: false, reason: "malformed", observedVersion: contentVersion };
  }
  if (typeof row.verified !== "boolean") {
    // The one fact that decides what the chat says. A missing or truthy-ish
    // value is not a receipt, because "it arrived" must never be inferred.
    return { ok: false, reason: "malformed", observedVersion: contentVersion };
  }
  const reason = typeof row.reason === "string" && KNOWN_REASONS.has(row.reason) ? row.reason : undefined;
  return {
    ok: true,
    receipt: {
      contentGrantId,
      sha256,
      verified: row.verified,
      ...(row.verified || !reason ? {} : { reason: reason as A2aTransferRefusal }),
      contentVersion,
    },
  };
}

/**
 * The key a receipt is recorded under, on either side.
 *
 * THE SHARE AND THE VERSION, because the ruling says idempotent on exactly that
 * pair: one share re-offered after its bytes changed is a different transfer and
 * deserves its own line, and the same share verified twice is one fact said
 * twice.
 */
export function a2aReceiptKey(receipt: Pick<A2aWireReceipt, "contentGrantId" | "sha256">): string {
  return `${receipt.contentGrantId}:${receipt.sha256}`;
}
