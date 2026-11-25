import { describe, expect, it } from "vitest";
import { fallbackHeadline, HEADLINE_MAX_CHARS, headlineLength, normalizeHeadline } from "./headline.js";

describe("normalizeHeadline", () => {
  it("keeps a short headline as given, trimmed", () => {
    expect(normalizeHeadline("  Delete guard fix ready for review ")).toEqual({
      headline: "Delete guard fix ready for review",
      cut: false,
    });
  });

  it("folds line breaks, tabs and runs of spaces to single spaces", () => {
    expect(normalizeHeadline("Waits on Frank:\r\n\tmerge   #178\n")).toEqual({
      headline: "Waits on Frank: merge #178",
      cut: false,
    });
  });

  it("is no headline when empty or whitespace", () => {
    expect(normalizeHeadline("")).toEqual({ headline: null, cut: false });
    expect(normalizeHeadline(" \n\t ")).toEqual({ headline: null, cut: false });
  });

  it("keeps exactly the limit whole", () => {
    const exact = "x".repeat(HEADLINE_MAX_CHARS);
    expect(normalizeHeadline(exact)).toEqual({ headline: exact, cut: false });
  });

  it("cuts past the limit and says so", () => {
    const result = normalizeHeadline("y".repeat(HEADLINE_MAX_CHARS + 25));
    expect(result).toEqual({ headline: "y".repeat(HEADLINE_MAX_CHARS), cut: true });
  });

  it("never cuts an emoji in half: a surrogate pair at the limit goes whole", () => {
    const raw = `${"a".repeat(HEADLINE_MAX_CHARS - 1)}😀😀`;
    const result = normalizeHeadline(raw);
    expect(result.cut).toBe(true);
    expect(result.headline).toBe(`${"a".repeat(HEADLINE_MAX_CHARS - 1)}😀`);
    expect(headlineLength(result.headline ?? "")).toBe(HEADLINE_MAX_CHARS);
    expect(result.headline).not.toMatch(/[\ud800-\udbff]$/);
  });

  it("never splits a joined emoji or a combining mark at the cut", () => {
    // A family emoji is five code points joined; it does not fit in the two left, so it goes.
    const family = "👩‍👩‍👧";
    const joined = normalizeHeadline(`${"a".repeat(HEADLINE_MAX_CHARS - 2)}${family}`);
    expect(joined).toEqual({ headline: "a".repeat(HEADLINE_MAX_CHARS - 2), cut: true });
    // e + combining acute is two code points: the mark never stays without its letter, nor the letter without it.
    const accent = normalizeHeadline(`${"a".repeat(HEADLINE_MAX_CHARS - 1)}é`);
    expect(accent).toEqual({ headline: "a".repeat(HEADLINE_MAX_CHARS - 1), cut: true });
  });

  it("counts a multi-byte character as one", () => {
    const raw = "é".repeat(HEADLINE_MAX_CHARS) + "ü";
    expect(normalizeHeadline(raw)).toEqual({ headline: "é".repeat(HEADLINE_MAX_CHARS), cut: true });
    expect(normalizeHeadline("日本語".repeat(20))).toEqual({ headline: "日本語".repeat(20), cut: false });
  });

  it("drops a space the cut leaves at the end", () => {
    const raw = `${"a".repeat(HEADLINE_MAX_CHARS - 1)} more words`;
    expect(normalizeHeadline(raw)).toEqual({ headline: "a".repeat(HEADLINE_MAX_CHARS - 1), cut: true });
  });
});

describe("fallbackHeadline", () => {
  it("takes the first sentence of a note", () => {
    expect(fallbackHeadline("Filed the 11.23 decisions. Next I look at the inbox.")).toBe("Filed the 11.23 decisions.");
  });

  it("takes the first line, skipping blank lines", () => {
    expect(fallbackHeadline("\n\n  Waits on Frank: merge #178\nThe rest of the note")).toBe(
      "Waits on Frank: merge #178",
    );
  });

  it("cuts a long line at a word boundary with an ellipsis", () => {
    const text =
      "Starting the headline field on journal and teammate plus a long note about the weekly review in the arc repo";
    const result = fallbackHeadline(text) ?? "";
    expect(result.endsWith("…")).toBe(true);
    expect(headlineLength(result)).toBeLessThanOrEqual(HEADLINE_MAX_CHARS);
    expect(text.startsWith(result.slice(0, -1))).toBe(true);
    // Ends on a whole word.
    expect(text.charAt(result.length - 1)).toBe(" ");
  });

  it("cuts one long word where it must, never inside an emoji", () => {
    const result = fallbackHeadline(`${"x".repeat(HEADLINE_MAX_CHARS - 2)}😀😀😀`) ?? "";
    expect(result).toBe(`${"x".repeat(HEADLINE_MAX_CHARS - 2)}😀…`);
    expect(headlineLength(result)).toBe(HEADLINE_MAX_CHARS);
  });

  it("is null when there is nothing to show", () => {
    expect(fallbackHeadline("")).toBeNull();
    expect(fallbackHeadline(" \n \t ")).toBeNull();
  });

  it("is null, never a bare ellipsis, when the first character alone is longer than the room", () => {
    // One letter under more combining marks than a headline holds is a single grapheme that fits nowhere.
    const heavy = `e${"\u0301".repeat(HEADLINE_MAX_CHARS + 5)}`;
    expect(headlineLength(heavy)).toBeGreaterThan(HEADLINE_MAX_CHARS);
    expect(fallbackHeadline(heavy)).toBeNull();
    // `normalizeHeadline` agrees: the same text is no headline there either.
    expect(normalizeHeadline(heavy)).toEqual({ headline: null, cut: true });
    // A heavy character after plain words still leaves the words.
    expect(fallbackHeadline(`${"a".repeat(HEADLINE_MAX_CHARS - 5)} ${heavy}`)).toBe(
      `${"a".repeat(HEADLINE_MAX_CHARS - 5)}…`,
    );
  });

  it("is null for a run of punctuation too long to show, not a bare ellipsis", () => {
    expect(fallbackHeadline(".".repeat(HEADLINE_MAX_CHARS + 10))).toBeNull();
  });

  it("keeps a short text whole, with no ellipsis", () => {
    expect(fallbackHeadline("Done")).toBe("Done");
  });
});
