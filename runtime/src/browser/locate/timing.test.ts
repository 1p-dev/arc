import { describe, expect, it } from "vitest";
import { formatMs, timingLine } from "./timing.js";

describe("the speed line", () => {
  it("says milliseconds under a second and seconds from there", () => {
    expect(formatMs(240)).toBe("240 ms");
    expect(formatMs(999.6)).toBe("1.0 s");
    expect(formatMs(1432)).toBe("1.4 s");
  });

  it("gives the whole call and each model answer, and cuts a long list", () => {
    expect(timingLine({ totalMs: 1432, what: "located in", modelMs: [297, 248] })).toBe(
      "Took 1.4 s in all; located in: 297 ms, 248 ms.",
    );
    expect(timingLine({ totalMs: 90, what: "located in", modelMs: [] })).toBe("Took 90 ms in all.");
    expect(timingLine({ totalMs: 9000, what: "answers", modelMs: [1, 2, 3, 4, 5, 6, 7, 8] })).toContain("and 2 more");
  });
});
