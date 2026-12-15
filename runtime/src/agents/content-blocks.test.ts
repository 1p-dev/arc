import { describe, expect, it } from "vitest";
import { collectTextContentBlocks, withContentHeader } from "./content-blocks.js";

describe("collectTextContentBlocks", () => {
  it("collects text content blocks in order", () => {
    const blocks = [
      { type: "text", text: "first" },
      { type: "image", data: "abc" },
      { type: "text", text: "second" },
    ];

    expect(collectTextContentBlocks(blocks)).toEqual(["first", "second"]);
  });

  it("ignores invalid entries and non-arrays", () => {
    expect(collectTextContentBlocks(null)).toEqual([]);
    expect(collectTextContentBlocks([{ type: "text", text: 1 }, undefined, "x"])).toEqual([]);
  });
});

describe("withContentHeader", () => {
  it("prepends the header to string content and first text block without mutating input", () => {
    expect(withContentHeader("hello", "[Header]")).toEqual([{ type: "text", text: "[Header]\nhello" }]);

    const blocks = [
      { type: "image", data: "abc" },
      { type: "text", text: "body" },
    ];
    expect(withContentHeader(blocks, "[Header]")).toEqual([
      { type: "image", data: "abc" },
      { type: "text", text: "[Header]\nbody" },
    ]);
    expect(blocks[1]).toEqual({ type: "text", text: "body" });
  });

  it("inserts a leading text block when no text block is present", () => {
    expect(withContentHeader([{ type: "image", data: "abc" }], "[Header]")).toEqual([
      { type: "text", text: "[Header]" },
      { type: "image", data: "abc" },
    ]);
    expect(withContentHeader(null, "[Header]")).toEqual([{ type: "text", text: "[Header]" }]);
  });
});
