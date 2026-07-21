import { describe, expect, it } from "vitest";
import {
  agentDetailAccess,
  canChatWithAgent,
  filterChatCapableAgents,
} from "@/lib/agent-detail-policy";

describe("Engram agent detail policy", () => {
  it("keeps identity static and exposes only Model Routing", () => {
    expect(agentDetailAccess("engram")).toEqual({
      reserved: true,
      editableIdentity: false,
      showChat: false,
      showTagsEditor: false,
      topTabs: ["Advanced"],
      advancedTabs: ["models"],
    });
  });

  it("does not restrict ordinary agents", () => {
    expect(agentDetailAccess("main")).toMatchObject({
      reserved: false,
      editableIdentity: true,
      showChat: true,
      showTagsEditor: true,
      topTabs: null,
      advancedTabs: null,
    });
  });

  it("keeps Engram out of ordinary chat targets", () => {
    expect(canChatWithAgent("engram")).toBe(false);
    expect(canChatWithAgent("main")).toBe(true);
    expect(canChatWithAgent(null)).toBe(false);
    expect(filterChatCapableAgents([{ id: "main" }, { id: "engram" }, { id: "travel" }]))
      .toEqual([{ id: "main" }, { id: "travel" }]);
  });
});
