/**
 * The receipt, read and written, and what it refuses.
 *
 * NOTHING SENDS ONE YET. This is the shape landing dark, as the round asks, so
 * that chunk C's sender and receiver are written against a contract that is
 * already pinned rather than one they invent between them.
 */

import { describe, expect, it } from "vitest";
import { A2A_CONTENT_VERSION } from "../files/content-contract.js";
import { A2A_TRANSFER_REFUSALS } from "../files/transfer-contract.js";
import { readPlayerOneWireEnvelope, readPlayerOneWireReceipt, writePlayerOneWireEnvelope } from "./envelope.js";
import { a2aReceiptKey, readA2aWireReceipt, writeA2aWireReceipt } from "./receipt.js";

const SHARE = "a2a_AAAABBBBCCCCDDDD-_";
const SHA = "a".repeat(64);
const AUTHOR = { kind: "human", displayName: "Ada" } as const;

function bagWith(receipt: unknown): Record<string, unknown> {
  return { "player-one.a2a": { v: 1, author: AUTHOR, receipt } };
}

describe("a receipt on the wire", () => {
  it("round-trips a verified one", () => {
    const written = writeA2aWireReceipt({ contentGrantId: SHARE, sha256: SHA, verified: true });
    expect(written).toEqual({ cv: A2A_CONTENT_VERSION, contentGrantId: SHARE, sha256: SHA, verified: true });

    const read = readA2aWireReceipt(written);
    expect(read).toEqual({
      ok: true,
      receipt: { contentGrantId: SHARE, sha256: SHA, verified: true, contentVersion: A2A_CONTENT_VERSION },
    });
  });

  it("carries a failure as a token and never as a sentence", () => {
    const written = writeA2aWireReceipt({
      contentGrantId: SHARE,
      sha256: SHA,
      verified: false,
      reason: A2A_TRANSFER_REFUSALS.hashMismatch,
    });
    expect(written.reason).toBe("hash_mismatch");
    // NO FREE TEXT IS THE POINT. A notice that cannot carry a sentence cannot
    // carry a filesystem path, which is what `docs/files.md` forbids crossing
    // with a failure reason; each chat renders its own words from the token.
    expect(Object.keys(written).toSorted()).toEqual(["contentGrantId", "cv", "reason", "sha256", "verified"]);
  });

  it("never writes a reason beside a success", () => {
    const written = writeA2aWireReceipt({
      contentGrantId: SHARE,
      sha256: SHA,
      verified: true,
      reason: A2A_TRANSFER_REFUSALS.hashMismatch,
    });
    expect(written.reason).toBeUndefined();
  });

  it("refuses a content version it does not know rather than half-reading it", () => {
    expect(
      readA2aWireReceipt({ ...writeA2aWireReceipt({ contentGrantId: SHARE, sha256: SHA, verified: true }), cv: 99 }),
    ).toEqual({
      ok: false,
      reason: "unsupported_version",
      observedVersion: 99,
    });
  });

  it("refuses a receipt whose `verified` is missing or not a boolean", () => {
    for (const verified of [undefined, "true", 1, null]) {
      expect(
        readA2aWireReceipt({ cv: A2A_CONTENT_VERSION, contentGrantId: SHARE, sha256: SHA, verified }),
      ).toMatchObject({ ok: false, reason: "malformed" });
    }
  });

  it("refuses a share id or a digest that is not one", () => {
    expect(
      readA2aWireReceipt({ cv: A2A_CONTENT_VERSION, contentGrantId: "../etc", sha256: SHA, verified: true }),
    ).toMatchObject({ ok: false, reason: "malformed" });
    expect(
      readA2aWireReceipt({ cv: A2A_CONTENT_VERSION, contentGrantId: SHARE, sha256: SHA.toUpperCase(), verified: true }),
    ).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("drops a reason it does not know and keeps the fact that it failed", () => {
    // A REASON DEGRADES WHERE `verified` REFUSES. A chat that said nothing
    // because a newer peer used a word this build has not got would be less
    // honest than one saying the file did not arrive and it cannot say why.
    const read = readA2aWireReceipt({
      cv: A2A_CONTENT_VERSION,
      contentGrantId: SHARE,
      sha256: SHA,
      verified: false,
      reason: "something_this_build_has_never_heard_of",
    });
    expect(read).toEqual({
      ok: true,
      receipt: { contentGrantId: SHARE, sha256: SHA, verified: false, contentVersion: A2A_CONTENT_VERSION },
    });
  });

  it("keys on the share AND the version, so re-offered bytes are their own transfer", () => {
    expect(a2aReceiptKey({ contentGrantId: SHARE, sha256: SHA })).toBe(`${SHARE}:${SHA}`);
    expect(a2aReceiptKey({ contentGrantId: SHARE, sha256: "b".repeat(64) })).not.toBe(
      a2aReceiptKey({ contentGrantId: SHARE, sha256: SHA }),
    );
  });
});

describe("the receipt inside the conversation envelope", () => {
  it("rides the one key Player One owns, and round-trips through it", () => {
    const bag = writePlayerOneWireEnvelope({
      author: AUTHOR,
      receipt: { contentGrantId: SHARE, sha256: SHA, verified: true, contentVersion: A2A_CONTENT_VERSION },
    });
    expect(Object.keys(bag)).toEqual(["player-one.a2a"]);
    expect(readPlayerOneWireReceipt(bag)).toMatchObject({ ok: true, receipt: { verified: true } });
    expect(readPlayerOneWireEnvelope(bag)).toMatchObject({ ok: true, envelope: { receipt: { verified: true } } });
  });

  it("leaves an ordinary message's envelope untouched", () => {
    const bag = writePlayerOneWireEnvelope({ author: AUTHOR });
    expect(readPlayerOneWireEnvelope(bag)).toMatchObject({ ok: true, envelope: { author: AUTHOR } });
    expect(readPlayerOneWireReceipt(bag)).toEqual({ ok: false, reason: "absent" });
  });

  it("does not let an unreadable receipt cost a message its author", () => {
    const bag = bagWith({ cv: A2A_CONTENT_VERSION, contentGrantId: SHARE, sha256: "not a digest", verified: true });
    const read = readPlayerOneWireEnvelope(bag);
    expect(read).toMatchObject({ ok: true, envelope: { author: AUTHOR } });
    expect(read.ok && read.envelope.receipt).toBeUndefined();
    // And the caller whose behaviour depends on it is told WHY, rather than
    // being handed an absence it cannot tell from an ordinary message.
    expect(readPlayerOneWireReceipt(bag)).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("carries no receipt out of an envelope version this build cannot read", () => {
    const bag = {
      "player-one.a2a": {
        v: 99,
        author: AUTHOR,
        receipt: writeA2aWireReceipt({ contentGrantId: SHARE, sha256: SHA, verified: true }),
      },
    };
    expect(readPlayerOneWireReceipt(bag)).toMatchObject({ ok: false, reason: "malformed" });
  });
});
