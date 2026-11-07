/**
 * What the tool catalogue keeps for the hydrated `context_search` judge: the
 * summary a tool factory sets beside its description, and what attaching the
 * tool costs.
 *
 * The registry is process-global, so every name here is unique to this file.
 */
import { describe, expect, it } from "vitest";
import { getTool, listTools, recordPluginTool, searchTools } from "./catalog.js";
import { toolSchemaBytes, toolsetSchemaBytes } from "./tool-size.js";

const DESCRIPTION = "Send a message to a Telegram chat. Takes the chat id and the text; returns the message id.";
const SUMMARY = "Telling someone on Telegram.";

describe("the summary a tool carries beside its description", () => {
  it("is kept when a factory sets it on the tool it returns, with the description untouched", () => {
    recordPluginTool({ name: "zz_sum_send", description: DESCRIPTION, summary: SUMMARY });

    expect(getTool("zz_sum_send")).toMatchObject({ name: "zz_sum_send", description: DESCRIPTION, summary: SUMMARY });
  });

  it("is read off a whole tool object, the way the registration wrappers hand one over", () => {
    // `recordPluginTool(def)` is called with the factory's return value: the
    // schema, `execute`, `ownerOnly` and the rest ride along and are ignored.
    const tool = {
      name: "zz_sum_object",
      label: "Send",
      description: DESCRIPTION,
      summary: SUMMARY,
      parameters: { type: "object", properties: {} },
      ownerOnly: false,
      execute: async () => ({ content: [] }),
    };
    recordPluginTool(tool);

    const entry = getTool("zz_sum_object");
    expect(entry?.summary).toBe(SUMMARY);
    expect(entry).not.toHaveProperty("execute");
  });

  it("collapses its whitespace to one line", () => {
    recordPluginTool({
      name: "zz_sum_lines",
      description: DESCRIPTION,
      summary: "  Telling someone\n   on Telegram. ",
    });

    expect(getTool("zz_sum_lines")?.summary).toBe("Telling someone on Telegram.");
  });

  it("is absent, not empty, when the tool has none, or a blank or non-text one", () => {
    recordPluginTool({ name: "zz_sum_none", description: DESCRIPTION });
    recordPluginTool({ name: "zz_sum_blank", description: DESCRIPTION, summary: "  \n " });
    recordPluginTool({ name: "zz_sum_number", description: DESCRIPTION, summary: 7 as unknown as string });

    for (const name of ["zz_sum_none", "zz_sum_blank", "zz_sum_number"]) {
      expect(getTool(name), name).toBeDefined();
      expect(getTool(name), name).not.toHaveProperty("summary");
    }
  });

  it("is replaced, not kept, when the tool registers again without one", () => {
    recordPluginTool({ name: "zz_sum_again", description: DESCRIPTION, summary: SUMMARY });
    recordPluginTool({ name: "zz_sum_again", description: DESCRIPTION });

    expect(getTool("zz_sum_again")).not.toHaveProperty("summary");
  });

  it("travels through the search and the listing", () => {
    recordPluginTool({ name: "zz_sum_findable", description: "Frobnicate the zzquux widget.", summary: SUMMARY });

    expect(searchTools("zzquux frobnicate", 3)[0]).toMatchObject({ name: "zz_sum_findable", summary: SUMMARY });
    expect(listTools().find((entry) => entry.name === "zz_sum_findable")?.summary).toBe(SUMMARY);
  });

  it("does not change what a search matches: the description still decides, the summary is for the judge", () => {
    recordPluginTool({ name: "zz_sum_hidden", description: "Plain description.", summary: "Wibblewobble gizmo." });

    expect(searchTools("wibblewobble", 5).map((entry) => entry.name)).not.toContain("zz_sum_hidden");
  });
});

describe("what attaching a tool costs", () => {
  it("is the JSON of its name, description and parameters, in bytes, for a tool the registry holds live", () => {
    const parameters = { type: "object", properties: { chat: { type: "string", description: "The chat id, naïve." } } };
    recordPluginTool({ name: "zz_size_live", description: DESCRIPTION, parameters });
    const entry = getTool("zz_size_live")!;

    const expected = Buffer.byteLength(JSON.stringify({ name: "zz_size_live", description: DESCRIPTION, parameters }));
    expect(toolSchemaBytes(entry)).toBe(expected);
    // The ï is two bytes in UTF-8: bytes, not characters.
    expect(expected).toBeGreaterThan(
      JSON.stringify({ name: "zz_size_live", description: DESCRIPTION, parameters }).length,
    );
  });

  it("grows with the schema, so a large tool weighs more than a small one", () => {
    const wide = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, { type: "string" }])),
    };
    recordPluginTool({ name: "zz_size_wide", description: DESCRIPTION, parameters: wide });
    recordPluginTool({
      name: "zz_size_narrow",
      description: DESCRIPTION,
      parameters: { type: "object", properties: {} },
    });

    expect(toolSchemaBytes(getTool("zz_size_wide")!)).toBeGreaterThan(
      toolSchemaBytes(getTool("zz_size_narrow")!) + 500,
    );
  });

  it("is the description's length when the registry holds no parameters (a built-in mirror row)", () => {
    const mirror = getTool("read")!;
    expect(mirror.parameters).toBeUndefined();
    expect(toolSchemaBytes(mirror)).toBe(Buffer.byteLength(mirror.description));
  });

  it("falls back to the description for a schema that will not serialize", () => {
    const cyclic: Record<string, unknown> = { type: "object" };
    cyclic.self = cyclic;
    recordPluginTool({ name: "zz_size_cyclic", description: DESCRIPTION, parameters: cyclic });

    expect(toolSchemaBytes(getTool("zz_size_cyclic")!)).toBe(Buffer.byteLength(DESCRIPTION));
  });

  it("is, for a toolset, every member's schema together, a member the registry lacks counting nothing", () => {
    recordPluginTool({ name: "zz_size_a", description: "A.", parameters: { type: "object", properties: {} } });
    recordPluginTool({ name: "zz_size_b", description: "B.", parameters: { type: "object", properties: {} } });

    const both = toolsetSchemaBytes(["zz_size_a", "zz_size_b"]);
    expect(both).toBe(toolSchemaBytes(getTool("zz_size_a")!) + toolSchemaBytes(getTool("zz_size_b")!));
    expect(toolsetSchemaBytes(["zz_size_a", "zz_size_b", "zz_size_not_registered"])).toBe(both);
    expect(toolsetSchemaBytes([])).toBe(0);
  });
});
