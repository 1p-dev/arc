import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { zodShapeOf } from "./agent-tool-shape.js";

describe("an agent tool's arguments as the session MCP's shape", () => {
  // host.example.com, 21 Nov 2026: `workspace_list` (`parameters: {}`) was skipped with "not an object schema".
  it("reads an empty schema as a tool that takes no arguments", () => {
    expect(zodShapeOf({})).toEqual({});
    expect(zodShapeOf({ description: "No arguments." })).toEqual({});
    expect(zodShapeOf(undefined)).toEqual({});
  });

  it("keeps an object schema's own arguments", () => {
    const shape = zodShapeOf(Type.Object({ name: Type.String(), limit: Type.Optional(Type.Number()) }));
    expect(Object.keys(shape).toSorted()).toEqual(["limit", "name"]);
  });

  it("still refuses arguments that are not an object", () => {
    expect(() => zodShapeOf({ type: "string" })).toThrow(/not an object schema/u);
    expect(() => zodShapeOf({ type: "array", items: { type: "string" } })).toThrow(/not an object schema/u);
  });
});
