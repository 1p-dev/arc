import { describe, expect, it } from "vitest";
import { a2aTransferOfferPartJson, readA2aWireTransferOffer } from "../wire/transfer-offer.js";
import {
  A2A_TRANSFER_CLAIM_MAX_BYTES,
  A2A_TRANSFER_CLAIM_MAX_FILES,
  a2aTextWithArrivalStatement,
  a2aTransferArrivalStatement,
  a2aTransferOfferClaims,
} from "./transfer-arrival-statement.js";

const SET_ID = "a".repeat(64);
const offer = (fileCount: unknown, totalBytes: unknown) => ({ v: 1, setId: SET_ID, manifestUrl: "https://x.example/m", fileCount, totalBytes });

describe("what a message that carries files says about them", () => {
  it("says a count and a size, in the singular and the plural, and never anything else an offer holds", () => {
    expect(a2aTransferArrivalStatement([offer(1, 10)])).toBe(
      "[1 file was attached to this message on the other instance (10 B). It is being fetched into this chat's workspace," +
        " separately from this message, and this chat is told when it has arrived or could not be fetched.]",
    );
    const two = a2aTransferArrivalStatement([offer(2, 1024), { ...offer(1, 1024), relativePath: "secret-name.pdf" }]);
    expect(two).toContain("[3 files were attached");
    expect(two).toContain("(2.0 KB)");
    expect(two).not.toContain("secret-name");
    expect(two).not.toContain("x.example");
  });

  it("says SOME FILES, with no number at all, for a claim it cannot read: a string, a negative, NaN, 1e308", () => {
    const unnumbered =
      "[Some files were attached to this message on the other instance. They are being fetched into this chat's workspace," +
      " separately from this message, and this chat is told when they have arrived or could not be fetched.]";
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
      expect(a2aTransferArrivalStatement([hostile]), JSON.stringify(hostile)).toBe(unnumbered);
      // ONE unreadable claim beside a good one, and no number is said for either.
      expect(a2aTransferArrivalStatement([offer(3, 30), hostile])).toBe(unnumbered);
    }
    // Two claims that are each plausible and together are more than one set could hold.
    expect(a2aTransferArrivalStatement([offer(A2A_TRANSFER_CLAIM_MAX_FILES, 1), offer(1, 1)])).toBe(unnumbered);
    expect(a2aTransferOfferClaims(offer(A2A_TRANSFER_CLAIM_MAX_FILES, A2A_TRANSFER_CLAIM_MAX_BYTES))).toEqual({
      setId: SET_ID,
      fileCount: A2A_TRANSFER_CLAIM_MAX_FILES,
      totalBytes: A2A_TRANSFER_CLAIM_MAX_BYTES,
    });
    expect(a2aTransferArrivalStatement([])).toBeNull();
  });

  it("leaves a message with no files exactly as it was, and lets files stand in for words", () => {
    expect(a2aTextWithArrivalStatement("  just words ", [])).toBe("  just words ");
    expect(a2aTextWithArrivalStatement("", [offer(1, 10)]).startsWith("[1 file was attached")).toBe(true);
    expect(a2aTextWithArrivalStatement("read this", [offer(1, 10)]).startsWith("read this\n\n[1 file was")).toBe(true);
  });
});

describe("the offer on a part", () => {
  it("rides under the one Easy key, whole, and is read back without being looked into", () => {
    const made = { ...offer(2, 20), somethingNewer: [1, 2] };
    const part = a2aTransferOfferPartJson(made);
    expect(part).toEqual({
      filename: "easy-transfer-manifest.json",
      mediaType: "application/json",
      url: "https://x.example/m",
      metadata: { "easy.a2a": { transfer: made } },
    });
    expect(readA2aWireTransferOffer(part.metadata)).toBe(made);
    // Not validated here: `accept()` is the only validator, so even nonsense is handed on as it came.
    expect(readA2aWireTransferOffer({ "easy.a2a": { transfer: "nonsense" } })).toBe("nonsense");
  });

  it("answers undefined for an ordinary part, another key, and a bag that is not one", () => {
    for (const metadata of [undefined, null, "x", [], {}, { "easy.a2a": null }, { "easy.a2a": [] }, { "easy.a2a": { file: {} } }, { other: { transfer: 1 } }, { "easy.a2a": { transfer: null } }]) {
      expect(readA2aWireTransferOffer(metadata)).toBeUndefined();
    }
  });
});
