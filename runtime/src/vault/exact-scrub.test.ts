import { describe, expect, it } from "vitest";
import { createStreamScrubber, orderScrubValues, scrubExactValues, SCRUB_REPLACEMENT } from "./exact-scrub.js";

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

describe("createStreamScrubber", () => {
  it("catches a value split across two chunks", () => {
    const scrubber = createStreamScrubber(["s3cret"]);
    let out = scrubber.push("token=s3c");
    out += scrubber.push("ret rest");
    out += scrubber.flush();
    expect(out).toBe(`token=${SCRUB_REPLACEMENT} rest`);
    expect(scrubber.matches).toBe(1);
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
