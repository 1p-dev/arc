/**
 * What a session has already been told about ranked results (operator
 * ruling): the explanation lines and each ignored parameter are said once per
 * session, and once more after each compaction; a call with no session key
 * always gets them.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  HEADER_EXPLANATION,
  ignoredParameterKey,
  resetExplanationsForTests,
  takeExplanations,
} from "./context-search-explained.js";

beforeEach(() => {
  resetExplanationsForTests();
});

describe("takeExplanations", () => {
  it("explains on a session's first call and not on its second", () => {
    expect(takeExplanations("s1", () => 0, [HEADER_EXPLANATION])).toEqual(new Set([HEADER_EXPLANATION]));
    expect(takeExplanations("s1", () => 0, [HEADER_EXPLANATION])).toEqual(new Set());
    // Another session starts afresh.
    expect(takeExplanations("s2", () => 0, [HEADER_EXPLANATION])).toEqual(new Set([HEADER_EXPLANATION]));
  });

  it("explains again once the session's compaction count rises", () => {
    let count = 0;
    takeExplanations("s1", () => count, [HEADER_EXPLANATION]);
    expect(takeExplanations("s1", () => count, [HEADER_EXPLANATION])).toEqual(new Set());
    count = 1;
    expect(takeExplanations("s1", () => count, [HEADER_EXPLANATION])).toEqual(new Set([HEADER_EXPLANATION]));
    expect(takeExplanations("s1", () => count, [HEADER_EXPLANATION])).toEqual(new Set());
  });

  it("always explains with no session key, and never reads the count", () => {
    const read = () => {
      throw new Error("no session, no read");
    };
    expect(takeExplanations(undefined, read, [HEADER_EXPLANATION])).toEqual(new Set([HEADER_EXPLANATION]));
    expect(takeExplanations(undefined, read, [HEADER_EXPLANATION])).toEqual(new Set([HEADER_EXPLANATION]));
  });

  it("explains each ignored parameter once, whichever call names it first", () => {
    expect(takeExplanations("s1", () => 0, [ignoredParameterKey("limit")])).toEqual(
      new Set([ignoredParameterKey("limit")]),
    );
    expect(takeExplanations("s1", () => 0, [ignoredParameterKey("limit"), ignoredParameterKey("types")])).toEqual(
      new Set([ignoredParameterKey("types")]),
    );
  });

  it("explains in full when the count cannot be read", () => {
    const unreadable = () => undefined;
    expect(takeExplanations("s1", unreadable, [HEADER_EXPLANATION])).toEqual(new Set([HEADER_EXPLANATION]));
    expect(takeExplanations("s1", unreadable, [HEADER_EXPLANATION])).toEqual(new Set([HEADER_EXPLANATION]));
  });
});
