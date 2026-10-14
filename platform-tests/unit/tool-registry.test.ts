import { describe, expect, it } from "vitest";
import { getTool, searchTools } from "../../runtime/src/agents/tools/registry/catalog.js";
import { isOwnerOnlyToolName } from "player-one/plugin-sdk/tool-policy";

describe("tool registry", () => {
  it("advertises bounded session-history navigation in discovery results", () => {
    const entry = getTool("oc_sessions_history");

    expect(entry?.description).toContain("limit");
    expect(entry?.description).toContain("maxBytes");
    expect(entry?.description).toContain("aroundEntry");
    expect(entry?.description).toContain("turnRange");
    expect(entry?.description).toContain("sequence range");
    expect(entry?.description).toContain("cursor");
    expect(entry?.description).toContain("context_search");
    expect(entry?.description).toContain("session:...@entryId");
    expect(searchTools("aroundEntry")).toContainEqual(entry);
  });

  it("advertises canonical webhook discovery as owner-only", () => {
    const entry = getTool("webhook");

    expect(entry).toMatchObject({
      name: "webhook",
      source: "player-one",
    });
    expect(searchTools("persistent inbound webhook endpoints")).toContainEqual(entry);
    expect(isOwnerOnlyToolName("webhook")).toBe(true);
  });
});
