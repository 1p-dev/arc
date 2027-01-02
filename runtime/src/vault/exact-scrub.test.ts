import { describe, expect, it } from "vitest";
import {
  createStreamScrubber,
  cutBesideValues,
  orderScrubValues,
  scrubExactValues,
  SCRUB_REPLACEMENT,
  storedValueSafeCut,
} from "./exact-scrub.js";

describe("scrubExactValues", () => {
  it("replaces every exact occurrence and counts the matches", () => {
    const result = scrubExactValues("token=s3cret and again s3cret", ["s3cret"]);
    expect(result.text).toBe(`token=${SCRUB_REPLACEMENT} and again ${SCRUB_REPLACEMENT}`);
    expect(result.matches).toBe(2);
  });

  it("prefers the longest value when one contains another", () => {
    const result = scrubExactValues("prefix-abc-suffix", ["abc", "abc-suffix"]);
    expect(result.text).toBe(`prefix-${SCRUB_REPLACEMENT}`);
    expect(result.matches).toBe(1);
  });

  it("leaves transformed values alone, and says so by counting nothing", () => {
    const value = "s3cret";
    const encoded = Buffer.from(value, "utf8").toString("base64");
    const result = scrubExactValues(`encoded=${encoded}`, [value]);
    expect(result.text).toBe(`encoded=${encoded}`);
    expect(result.matches).toBe(0);
  });

  it("returns the text unchanged when there is nothing to scrub", () => {
    expect(scrubExactValues("plain", [])).toEqual({ text: "plain", matches: 0, found: [] });
    expect(scrubExactValues("", ["s3cret"])).toEqual({ text: "", matches: 0, found: [] });
    expect(scrubExactValues("plain", [""])).toEqual({ text: "plain", matches: 0, found: [] });
  });

  it("finds every interleaved hit of several values in one pass", () => {
    const text = Array.from({ length: 50 }, (_, i) => (i % 2 === 0 ? "alpha-1" : "beta-22")).join(" | ");
    const result = scrubExactValues(text, ["alpha-1", "beta-22", "gamma-333"], "#");
    expect(result.text).toBe(Array.from({ length: 50 }, () => "#").join(" | "));
    expect(result.matches).toBe(50);
    expect(result.found.toSorted()).toEqual(["alpha-1", "beta-22"]);
  });

  it("uses a caller's own replacement and names each distinct value it found", () => {
    const result = scrubExactValues("a=s3cret b=s3cret c=0th3r d=unused", ["s3cret", "0th3r", "n0tthere"], "[masked]");
    expect(result.text).toBe("a=[masked] b=[masked] c=[masked] d=unused");
    expect(result.matches).toBe(3);
    expect(result.found.toSorted()).toEqual(["0th3r", "s3cret"]);
  });

  it("scrubs a value that spans the whole stream", () => {
    const result = scrubExactValues("s3cret", ["s3cret"]);
    expect(result.text).toBe(SCRUB_REPLACEMENT);
    expect(result.matches).toBe(1);
  });

  it("orders values longest first and drops duplicates and empties", () => {
    expect(orderScrubValues(["bb", "", "a", "bb", "cccc"])).toEqual(["cccc", "bb", "a"]);
  });

  it("scrubs several distinct values in one pass", () => {
    const result = scrubExactValues("one=A1 two=B22 three=A1", ["A1", "B22"]);
    expect(result.text).toBe(`one=${SCRUB_REPLACEMENT} two=${SCRUB_REPLACEMENT} three=${SCRUB_REPLACEMENT}`);
    expect(result.matches).toBe(3);
  });
});

describe("storedValueSafeCut", () => {
  it("cuts where a value may still be arriving, and never through one that is whole", () => {
    expect(storedValueSafeCut("token s3c", ["s3cret"])).toBe(6);
    expect(storedValueSafeCut("token s3cret", ["s3cret"])).toBe(12);
    expect(storedValueSafeCut("plain text", ["s3cret"])).toBe(10);
    // The end of one whole value is the start of another: the whole one waits with it.
    expect(storedValueSafeCut("x abcab", ["abcab", "abxyz"])).toBe(2);
    expect(storedValueSafeCut("anything", [])).toBe(8);
  });
});

describe("cutBesideValues", () => {
  it("moves a cut out of a value, back or on, until it stands in none", () => {
    const text = "aa12345bb";
    expect(cutBesideValues(text, 4, ["12345"], "back")).toBe(2);
    expect(cutBesideValues(text, 4, ["12345"], "on")).toBe(7);
    expect(cutBesideValues(text, 2, ["12345"], "on")).toBe(2);
    expect(cutBesideValues(text, 7, ["12345"], "back")).toBe(7);
    // Out of one value and into another that overlaps it, whichever comes first.
    expect(cutBesideValues("xabcdefgh", 3, ["cdefgh", "abcd"], "on")).toBe(9);
    expect(cutBesideValues("xabcdefgh", 6, ["abcd", "cdefgh"], "back")).toBe(1);
    expect(cutBesideValues(text, 4, ["", "zz"], "on")).toBe(4);
    expect(cutBesideValues("", 0, ["12345"], "on")).toBe(0);
  });
});

describe("createStreamScrubber", () => {
  it("catches a value split across two chunks", () => {
    const scrubber = createStreamScrubber(["s3cret"]);
    let out = scrubber.push("token=s3c");
    out += scrubber.push("ret rest");
    out += scrubber.flush();
    expect(out).toBe(`token=${SCRUB_REPLACEMENT} rest`);
    expect(scrubber.matches).toBe(1);
  });

  // Made-up values of different lengths, the shorter one first in the text as often as the longer one.
  const LONG = ["made", "up", "value", "0123456789"].join("-");
  const SHORT = ["other", "made", "up", "1"].join("-");

  it.each([
    ["alone", LONG, SCRUB_REPLACEMENT],
    ["with text around it", `token ${LONG} and more`, `token ${SCRUB_REPLACEMENT} and more`],
    ["at the very end", `token ${LONG}`, `token ${SCRUB_REPLACEMENT}`],
    [
      "beside a shorter one",
      `${SHORT} ${LONG} ${SHORT}.`,
      `${SCRUB_REPLACEMENT} ${SCRUB_REPLACEMENT} ${SCRUB_REPLACEMENT}.`,
    ],
  ])("scrubs a value whole wherever the output is split: %s", (_what, text, scrubbed) => {
    for (let cut = 0; cut <= text.length; cut += 1) {
      const scrubber = createStreamScrubber([SHORT, LONG]);
      const out = scrubber.push(text.slice(0, cut)) + scrubber.push(text.slice(cut)) + scrubber.flush();
      expect(out, `split at ${cut}`).toBe(scrubbed);
    }
  });

  it("gives ordinary output on at once, a prompt without a line end included", () => {
    const scrubber = createStreamScrubber([SHORT, LONG]);
    for (const piece of ["Building 1 of 3\n", "Password: ", "Continue? [y/N] ", "50%"]) {
      expect(scrubber.push(piece)).toBe(piece);
    }
    expect(scrubber.flush()).toBe("");
  });

  it("passes chunks straight through when there is nothing to scrub", () => {
    const scrubber = createStreamScrubber([]);
    expect(scrubber.push("anything")).toBe("anything");
    expect(scrubber.flush()).toBe("");
    expect(scrubber.matches).toBe(0);
  });

  it("releases a held-back tail that never became a match", () => {
    const scrubber = createStreamScrubber(["s3cret"]);
    const out = scrubber.push("ends with s3c") + scrubber.flush();
    expect(out).toBe("ends with s3c");
    expect(scrubber.matches).toBe(0);
  });
});
