import { beforeEach, describe, expect, it } from "vitest";
import { __testing, keepParsed, keptParsed, PARSED_RECORDS_MAX } from "./cache.js";
import type { ParsedRecord } from "./parse.js";

/** What the parsed-list cache may hold is bounded by records, not only by lists: one list can be 20,000 records. */

const listOf = (count: number): { records: ParsedRecord[]; truncated: boolean } => ({
  records: Array.from({ length: count }, (_, i) => ({ id: `T-${i}` }) as unknown as ParsedRecord),
  truncated: false,
});

beforeEach(() => {
  __testing.clear();
});

describe("the parsed lists kept between calls", () => {
  it("keeps small lists up to the entry limit", () => {
    for (let i = 0; i < 6; i += 1) {
      keepParsed(`k${i}`, listOf(10), Infinity);
    }
    expect(__testing.parsedSize()).toBe(4);
    expect(keptParsed("k5", 0)).toBeDefined();
    expect(keptParsed("k0", 0)).toBeUndefined();
  });

  it("drops the oldest lists once the records kept pass the limit, and keeps the newest", () => {
    const big = Math.floor(PARSED_RECORDS_MAX * 0.6);
    keepParsed("old", listOf(big), Infinity);
    keepParsed("new", listOf(big), Infinity);
    expect(keptParsed("old", 0)).toBeUndefined();
    expect(keptParsed("new", 0)).toBeDefined();
    expect(__testing.parsedRecords()).toBeLessThanOrEqual(PARSED_RECORDS_MAX);
  });

  it("keeps a single list that is over the limit, since a call needs it", () => {
    keepParsed("alone", listOf(PARSED_RECORDS_MAX + 5_000), Infinity);
    expect(keptParsed("alone", 0)).toBeDefined();
  });
});
