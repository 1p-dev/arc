/**
 * Why a voice list passed a row by, in words (T-1207): a row refused for the turn's use says so in the seam's words,
 * on the routing page and in the resolver's explanation, never as the raw reason.
 */

import { describe, expect, it } from "vitest";
import { dropWords, passedByOf } from "./passed-by.js";

describe("the words for a voice row passed by", () => {
  it.each([
    ["not-for-others", "not used for other people's work (its account window can turn it on)"],
    ["not-for-unattended", "not used for unattended work (its account window can turn it on)"],
    // Only when you pick it is never a fallback (T-1207): never the raw word.
    ["only-when-picked", "its account for this can't serve, and the others are used only when picked"],
  ])("says a row refused for the turn (%s) in words", (detail, words) => {
    expect(dropWords({ drop: "provider_unavailable", detail }, "spoken replies")).toBe(words);
  });

  it("lists a row refused for the turn with its words, in list order", () => {
    expect(
      passedByOf(
        [
          {
            row: { key: "elevenlabs", provider: "elevenlabs" },
            drop: "provider_unavailable",
            detail: "not-for-others",
          },
          { row: { key: "openai", provider: "openai" }, drop: "provider_unavailable", detail: "not-connected" },
        ],
        "live calls",
      ),
    ).toEqual([
      { key: "elevenlabs", why: "not used for other people's work (its account window can turn it on)" },
      { key: "openai", why: "not connected" },
    ]);
  });
});
