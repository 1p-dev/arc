import { describe, expect, it } from "vitest";
import "./test-helpers/fast-core-tools.js";
import { createOpenClawTools } from "./openclaw-tools.js";

function readToolByName() {
  return new Map(createOpenClawTools().map((tool) => [tool.name, tool]));
}

describe("createOpenClawTools owner authorization", () => {
  it("marks owner-only core tools in raw registration", () => {
    const tools = readToolByName();
    expect(tools.get("oc_cron")?.ownerOnly).toBe(true);
    expect(tools.get("gateway")?.ownerOnly).toBe(true);
    expect(tools.get("oc_nodes")?.ownerOnly).toBe(true);
    expect(tools.get("connections")?.ownerOnly).toBe(true);
    expect(tools.has("oc_connections")).toBe(false);
  });

  it("keeps canvas non-owner-only in raw registration", () => {
    const tools = readToolByName();
    expect(tools.get("oc_canvas")).toBeDefined();
    expect(tools.get("oc_canvas")?.ownerOnly).not.toBe(true);
  });
});
