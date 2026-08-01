import { describe, expect, it } from "vitest";

import { normalizeToolParameters } from "./pi-tools.schema.js";
import type { AnyAgentTool } from "./pi-tools.types.js";

function makeTool(parameters: unknown): AnyAgentTool {
  return {
    name: "test_tool",
    description: "test",
    parameters,
    execute: async () => ({ content: [] }),
  } as unknown as AnyAgentTool;
}

describe("normalizeToolParameters", () => {
  it("canonicalizes an empty {} schema to an explicit object schema", () => {
    // workspace_list / job_list declare "no arguments" as `parameters: {}`;
    // strict validators (DeepSeek) reject a function schema without type: "object".
    const normalized = normalizeToolParameters(makeTool({}));
    expect(normalized.parameters).toEqual({ type: "object", properties: {} });
  });

  it("keeps a well-formed object schema unchanged for neutral providers", () => {
    const schema = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    };
    const normalized = normalizeToolParameters(makeTool(schema), {
      modelProvider: "deepseek",
    });
    expect(normalized.parameters).toEqual(schema);
  });

  it("forces type: object onto a typeless schema that has properties", () => {
    const normalized = normalizeToolParameters(
      makeTool({ properties: { id: { type: "string" } }, required: ["id"] }),
    );
    expect(normalized.parameters).toMatchObject({
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    });
  });

  it("returns the tool unchanged when parameters are missing entirely", () => {
    const tool = makeTool(undefined);
    expect(normalizeToolParameters(tool)).toBe(tool);
  });
});
