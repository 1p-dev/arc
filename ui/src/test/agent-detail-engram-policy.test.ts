import { describe, expect, it } from "vitest";
import {
  agentDetailAccess,
  canBrowseAgentSessions,
  canChatWithAgent,
  filterChatCapableAgents,
  filterSessionBrowsableAgents,
  isAcpHarnessSession,
  isEngramSession,
} from "@/lib/agent-detail-policy";

describe("Engram agent detail policy", () => {
  it("keeps identity static and exposes only Model Routing", () => {
    expect(agentDetailAccess("engram")).toEqual({
      reserved: true,
      editableIdentity: false,
      showChat: false,
      showTagsEditor: false,
      topTabs: ["Settings"],
      settingsTabs: ["models"],
    });
  });

  it("does not restrict ordinary agents", () => {
    expect(agentDetailAccess("main")).toMatchObject({
      reserved: false,
      editableIdentity: true,
      showChat: true,
      showTagsEditor: true,
      topTabs: null,
      settingsTabs: null,
    });
  });

  it("keeps Engram out of ordinary chat targets", () => {
    expect(canChatWithAgent("engram")).toBe(false);
    expect(canChatWithAgent("main")).toBe(true);
    expect(canChatWithAgent(null)).toBe(false);
    expect(filterChatCapableAgents([{ id: "main" }, { id: "engram" }, { id: "travel" }]))
      .toEqual([{ id: "main" }, { id: "travel" }]);
  });

  it("allows existing Engram transcripts to be browsed", () => {
    expect(canBrowseAgentSessions("engram")).toBe(true);
    expect(filterSessionBrowsableAgents([{ id: "main" }, { id: "engram" }]))
      .toEqual([{ id: "main" }, { id: "engram" }]);
    expect(isEngramSession("agent:engram:sleep:run-1")).toBe(true);
    expect(isEngramSession("agent:engram:sleep:run-1", "main")).toBe(true);
    expect(isEngramSession("agent:main:aa:chat-1", "engram")).toBe(true);
    expect(isEngramSession("agent:main:aa:chat-1", "main")).toBe(false);
  });

  it("classifies ACP harness child sessions as browse-only transcripts", () => {
    expect(isAcpHarnessSession("agent:claude-code:acp:3f6f2d1a")).toBe(true);
    expect(isAcpHarnessSession("agent:main:acp:3f6f2d1a")).toBe(true);
    expect(isAcpHarnessSession("agent:main:aa:chat-1")).toBe(false);
    expect(isAcpHarnessSession("agent:main:subagent:run-1")).toBe(false);
    expect(isAcpHarnessSession("agent:engram:sleep:run-1")).toBe(false);
    expect(isAcpHarnessSession("")).toBe(false);
    expect(isAcpHarnessSession(null)).toBe(false);
    expect(isAcpHarnessSession(undefined)).toBe(false);
  });
});
