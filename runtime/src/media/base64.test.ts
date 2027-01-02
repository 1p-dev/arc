import { describe, expect, it } from "vitest";
import { canonicalizeBase64, estimateBase64DecodedBytes, hasBase64CharsOnly } from "./base64.js";

describe("base64 helpers", () => {
  it("normalizes whitespace and keeps valid base64", () => {
    const input = " SGV s bG8= \n";
    expect(canonicalizeBase64(input)).toBe("SGVsbG8=");
  });

  it("rejects invalid base64 characters", () => {
    const input = 'SGVsbG8=" onerror="alert(1)';
    expect(canonicalizeBase64(input)).toBeUndefined();
  });

  // The one pattern this check replaced. Small texts and the edges of its 64 KiB pieces must get the same answer.
  it("answers as one pattern over the whole text would", () => {
    const whole = /^[A-Za-z0-9+/]+={0,2}$/;
    const tails = ["", "=", "==", "===", "=A", "A=A=", " ", "\n", "-", "_", "é", "\u0000"];
    for (const length of [0, 1, 3, 4, 65_534, 65_535, 65_536, 65_537, 131_072]) {
      for (const tail of tails) {
        const text = "A".repeat(length) + tail;
        expect(hasBase64CharsOnly(text), `${length} and ${JSON.stringify(tail)}`).toBe(whole.test(text));
        const reversed = tail + "A".repeat(length);
        expect(hasBase64CharsOnly(reversed), `${JSON.stringify(tail)} and ${length}`).toBe(whole.test(reversed));
      }
    }
  });

  it("estimates decoded bytes with whitespace", () => {
    expect(estimateBase64DecodedBytes("SGV s bG8= \n")).toBe(5);
  });
});
