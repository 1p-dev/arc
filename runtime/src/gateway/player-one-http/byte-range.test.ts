/**
 * The `Range` grammar, pinned.
 *
 * Two of these were RED against the regex this module replaced, and both were
 * live defects on the workspace-file route rather than hypotheticals: a suffix
 * range served the HEAD of the file at the right length, and a bare `bytes=-`
 * served the whole of it. A media player asking for the last few bytes of a
 * container got the first few and reported a broken file.
 *
 * The rest are the cases a resume path depends on being answered as 416 rather
 * than as a whole-file 200 -- which, appended to a partial file, is corruption
 * that no status code ever reported.
 */

import { describe, expect, it } from "vitest";
import { resolveByteRange, satisfiedContentRange, unsatisfiedContentRange } from "./byte-range.js";

const SIZE = 10;

describe("resolveByteRange", () => {
  it("treats no header and an empty header as no range at all", () => {
    expect(resolveByteRange(undefined, SIZE)).toEqual({ kind: "absent" });
    expect(resolveByteRange("   ", SIZE)).toEqual({ kind: "absent" });
  });

  it("reads an explicit range and clamps its end to the file", () => {
    expect(resolveByteRange("bytes=2-5", SIZE)).toEqual({ kind: "range", start: 2, end: 5 });
    expect(resolveByteRange("bytes=2-99", SIZE)).toEqual({ kind: "range", start: 2, end: 9 });
    expect(resolveByteRange("bytes=0-0", SIZE)).toEqual({ kind: "range", start: 0, end: 0 });
  });

  it("reads an open-ended range as the rest of the file -- the resume shape", () => {
    expect(resolveByteRange("bytes=4-", SIZE)).toEqual({ kind: "range", start: 4, end: 9 });
    expect(resolveByteRange("bytes=0-", SIZE)).toEqual({ kind: "range", start: 0, end: 9 });
  });

  it("reads a suffix range as the LAST n bytes", () => {
    // RED before this module existed: the old regex read the empty first group
    // as 0 and answered {0, 3} -- the right number of bytes from the wrong end.
    expect(resolveByteRange("bytes=-3", SIZE)).toEqual({ kind: "range", start: 7, end: 9 });
    // A suffix longer than the file is the whole file, which RFC 9110 says and
    // which is the one place an over-large number is not an error.
    expect(resolveByteRange("bytes=-99", SIZE)).toEqual({ kind: "range", start: 0, end: 9 });
  });

  it("refuses a range with neither bound", () => {
    // RED before: `bytes=-` matched with both groups empty and served 0..size-1.
    expect(resolveByteRange("bytes=-", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=-0", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("refuses a start past the end of the file, and an inverted range", () => {
    expect(resolveByteRange("bytes=10-", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=99-200", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=5-2", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("refuses several ranges rather than inventing a multipart body", () => {
    expect(resolveByteRange("bytes=0-1, 4-5", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("refuses another unit and anything it cannot read", () => {
    expect(resolveByteRange("items=0-1", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes 0-1", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=+1-2", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=1e3-", SIZE)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=0x10-", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("refuses an offset that cannot survive the round trip as a number", () => {
    // Past 2^53 a parsed offset is no longer the number that was written, and a
    // seek built on it would read somewhere nobody asked for.
    expect(resolveByteRange("bytes=99999999999999999999-", SIZE)).toEqual({ kind: "unsatisfiable" });
  });

  it("refuses every range on an empty file", () => {
    // Otherwise `bytes=0-` answers `bytes 0--1/0`, which is not a header.
    expect(resolveByteRange("bytes=0-", 0)).toEqual({ kind: "unsatisfiable" });
    expect(resolveByteRange("bytes=-1", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("formats both content-range shapes", () => {
    expect(satisfiedContentRange(2, 5, SIZE)).toBe("bytes 2-5/10");
    expect(unsatisfiedContentRange(SIZE)).toBe("bytes */10");
  });
});
