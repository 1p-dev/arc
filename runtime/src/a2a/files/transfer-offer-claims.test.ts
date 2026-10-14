import { describe, expect, it } from "vitest";
import { LIMITS } from "../../instance-transfer/contract.js";
import { a2aTransferOfferPartJson, readA2aWireTransferOffer } from "../wire/transfer-offer.js";
import {
  A2A_TRANSFER_CLAIM_MAX_BYTES,
  A2A_TRANSFER_CLAIM_MAX_FILES,
  a2aTransferOfferClaims,
} from "./transfer-offer-claims.js";

const SET_ID = "a".repeat(64);
const offer = (fileCount: unknown, totalBytes: unknown) => ({
  v: 1,
  setId: SET_ID,
  manifestUrl: "https://x.example/m",
  fileCount,
  totalBytes,
});

describe("what an offer claims about itself", () => {
  it("reads a well-formed claim, up to the most one set could be, and nothing else an offer holds", () => {
    expect(a2aTransferOfferClaims({ ...offer(3, 30), relativePath: "secret-name.pdf" })).toEqual({
      setId: SET_ID,
      fileCount: 3,
      totalBytes: 30,
    });
    expect(a2aTransferOfferClaims(offer(A2A_TRANSFER_CLAIM_MAX_FILES, A2A_TRANSFER_CLAIM_MAX_BYTES))).toEqual({
      setId: SET_ID,
      fileCount: A2A_TRANSFER_CLAIM_MAX_FILES,
      totalBytes: A2A_TRANSFER_CLAIM_MAX_BYTES,
    });
  });

  it("reads NO claim out of a string, a negative, NaN, 1e308, a fraction, zero files or a bad set id", () => {
    for (const hostile of [
      offer("9", 10),
      offer(-1, 10),
      offer(Number.NaN, 10),
      offer(1e308, 10),
      offer(2, 1e308),
      offer(2, -5),
      offer(2.5, 10),
      offer(0, 0),
      offer(A2A_TRANSFER_CLAIM_MAX_FILES + 1, 10),
      offer(1, A2A_TRANSFER_CLAIM_MAX_BYTES + 1),
      { ...offer(2, 10), setId: "../../etc" },
      "an offer",
      null,
      [1],
    ]) {
      expect(a2aTransferOfferClaims(hostile), JSON.stringify(hostile)).toBeNull();
    }
  });

  it("reads NO claim out of a set id that only begins like one, is a character short or long, or is in capitals", () => {
    // A SET ID'S SHAPE IS 64 LOWER-CASE HEX, WHOLE. The id keys the refused set's entry in the chat, so a
    // peer's string that merely starts with one is no claim at all.
    for (const setId of [`${SET_ID}/../../etc`, SET_ID.slice(1), `${SET_ID}a`, SET_ID.toUpperCase()]) {
      expect(a2aTransferOfferClaims({ ...offer(2, 10), setId }), setId).toBeNull();
    }
  });

  it("is bounded by the component's own limits, never by numbers of its own", () => {
    // "The most files one set may hold" is the component's to say (`LIMITS`). Raised here alone, a claim that
    // no set could ever be would be read, and said in a chat as a set that never began.
    expect(A2A_TRANSFER_CLAIM_MAX_FILES).toBe(LIMITS.files);
    expect(A2A_TRANSFER_CLAIM_MAX_BYTES).toBe(LIMITS.files * LIMITS.fileBytes);
  });
});

describe("the offer on a part", () => {
  it("rides under the one Player One key, whole, and is read back without being looked into", () => {
    const made = { ...offer(2, 20), somethingNewer: [1, 2] };
    const part = a2aTransferOfferPartJson(made);
    expect(part).toEqual({
      filename: "player-one-transfer-manifest.json",
      mediaType: "application/json",
      url: "https://x.example/m",
      metadata: { "player-one.a2a": { transfer: made } },
    });
    expect(readA2aWireTransferOffer(part.metadata)).toBe(made);
    // Not validated here: `accept()` is the only validator, so even nonsense is handed on as it came.
    expect(readA2aWireTransferOffer({ "player-one.a2a": { transfer: "nonsense" } })).toBe("nonsense");
  });

  it("answers undefined for an ordinary part, another key, and a bag that is not one", () => {
    for (const metadata of [
      undefined,
      null,
      "x",
      [],
      {},
      { "player-one.a2a": null },
      { "player-one.a2a": [] },
      { "player-one.a2a": { file: {} } },
      { other: { transfer: 1 } },
      { "player-one.a2a": { transfer: null } },
    ]) {
      expect(readA2aWireTransferOffer(metadata)).toBeUndefined();
    }
  });
});
