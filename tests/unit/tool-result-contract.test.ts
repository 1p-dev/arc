import { describe, expect, it } from "vitest";

import { jsonToolResult, jsonToolResultWithBlocks, toolErrorResult } from "../../easyclaw/src/agents/tools/registry/tool-result.js";

/**
 * Chunk 05 characterisation: the three result builders the workspace, search
 * and logs tools return through. The text block is what the model reads and
 * what plugin-tool-result-contracts.test.ts parses back, so its bytes are
 * pinned exactly (two-space JSON, one block, details only on errors).
 */

describe("tool result builders", () => {
  it("serialises a payload as one two-space JSON text block and nothing else", () => {
    expect(jsonToolResult({ b: 1, a: [true, null] })).toEqual({
      content: [{ type: "text", text: '{\n  "b": 1,\n  "a": [\n    true,\n    null\n  ]\n}' }],
    });
    expect(Object.keys(jsonToolResult({}))).toEqual(["content"]);
  });

  it("keeps the JSON text block first and appends extra blocks verbatim", () => {
    const image = { type: "image", data: "abc", mimeType: "image/png" };
    expect(jsonToolResultWithBlocks({ ok: true }, [image])).toEqual({
      content: [{ type: "text", text: '{\n  "ok": true\n}' }, image],
    });
    expect(jsonToolResultWithBlocks({ ok: true }, [])).toEqual(jsonToolResult({ ok: true }));
  });

  it("marks an error in details and mirrors it in the text block unless a text is supplied", () => {
    const details = { status: "error", error: "missing_target", message: "A target is required." };
    expect(toolErrorResult("missing_target", "A target is required.")).toEqual({
      content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
      details,
    });
    expect(toolErrorResult("missing_target", "A target is required.", "plain words")).toEqual({
      content: [{ type: "text", text: "plain words" }],
      details,
    });
  });
});
