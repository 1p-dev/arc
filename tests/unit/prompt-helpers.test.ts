/**
 * Plugin-migration chunk 22: the two pure helpers the prompt builder uses to
 * read the current user turn, pinned before they move with it.
 */
import { describe, expect, it } from "vitest";

import { getLatestUserText, hasSiteContextMarker } from "../../easyclaw/src/agents/prompt/helpers.js";

describe("getLatestUserText", () => {
  it("answers empty for a missing or empty history", () => {
    expect(getLatestUserText(undefined)).toBe("");
    expect(getLatestUserText([])).toBe("");
    expect(getLatestUserText("not a list" as never)).toBe("");
  });

  it("returns the LAST user message's string content, skipping assistant turns", () => {
    expect(
      getLatestUserText([
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "second" },
        { role: "assistant", content: [{ type: "text", text: "final reply" }] },
      ]),
    ).toBe("second");
  });

  it("joins the text parts of an array content with single spaces and trims, ignoring other parts", () => {
    expect(
      getLatestUserText([
        {
          role: "user",
          content: [
            { type: "text", text: "  hello " },
            { type: "image", data: "..." },
            { type: "text", text: "world  " },
            { type: "text" },
            null,
            "loose string",
          ],
        },
      ]),
    ).toBe("hello   world");
  });

  it("answers empty when the last user message has neither a string nor an array", () => {
    expect(getLatestUserText([{ role: "user", content: { text: "nope" } }])).toBe("");
    expect(getLatestUserText([{ role: "user" }])).toBe("");
    expect(getLatestUserText([null, undefined, 7])).toBe("");
  });
});

describe("hasSiteContextMarker", () => {
  it("recognises the Site Assist marker, whatever the spacing and case", () => {
    expect(hasSiteContextMarker('Help\n<!-- site-context: {"path":"/admin"} -->')).toBe(true);
    expect(hasSiteContextMarker('<!--site-context:{"path":"/x","surface":"S"}-->')).toBe(true);
    expect(hasSiteContextMarker('<!-- SITE-CONTEXT: {"a":1}\n -->')).toBe(true);
  });

  it("rejects text without a marker, an unfinished marker and non-strings", () => {
    expect(hasSiteContextMarker("plain text")).toBe(false);
    expect(hasSiteContextMarker("<!-- site-context: not json -->")).toBe(false);
    expect(hasSiteContextMarker("<!-- site-context: {")).toBe(false);
    expect(hasSiteContextMarker(undefined)).toBe(false);
    expect(hasSiteContextMarker(42)).toBe(false);
    expect(hasSiteContextMarker(["<!-- site-context: {} -->"])).toBe(false);
  });
});
