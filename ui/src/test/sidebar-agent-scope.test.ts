import { beforeEach, describe, expect, it } from "vitest";
import {
  agentPagePathForSelection,
  initialSidebarAgentIdForPath,
  newChatPathForSelection,
  normaliseSidebarAgentSelection,
  readSidebarAgentSelection,
  resolveSidebarAgentId,
  resolveSidebarAgentScope,
  sidebarAgentIdForPath,
  writeSidebarAgentSelection,
} from "@/lib/sidebar-agent-scope";

describe("stored sidebar agent selection", () => {
  beforeEach(() => localStorage.clear());

  it("defaults a project to main", () => {
    expect(readSidebarAgentSelection("project-a")).toBe("main");
  });

  it("keeps independent selections per project", () => {
    writeSidebarAgentSelection("project-a", "travel");
    writeSidebarAgentSelection("project-b", "main");

    expect(readSidebarAgentSelection("project-a")).toBe("travel");
    expect(readSidebarAgentSelection("project-b")).toBe("main");
  });

  it("repairs a reserved Engram selection to main", () => {
    writeSidebarAgentSelection("project-a", "engram");
    expect(readSidebarAgentSelection("project-a")).toBe("main");
    expect(normaliseSidebarAgentSelection("engram")).toBe("main");
  });

  it("preserves an intentional all-agent selection", () => {
    writeSidebarAgentSelection("project-a", null);
    expect(readSidebarAgentSelection("project-a")).toBeNull();
  });
});

describe("resolveSidebarAgentId", () => {
  const projectAgents = [{ id: "main" }, { id: "project-worker" }];

  it("keeps an agent that belongs to the selected project", () => {
    expect(resolveSidebarAgentId(projectAgents, "project-worker", true)).toBe("project-worker");
  });

  it("rejects an agent from another project", () => {
    expect(resolveSidebarAgentId(projectAgents, "other-project-worker", true)).toBeNull();
  });

  it("does not expose the fail-open agent list before membership is ready", () => {
    expect(resolveSidebarAgentId(projectAgents, "project-worker", false)).toBeNull();
  });
});

describe("resolveSidebarAgentScope", () => {
  const projectAgents = [{ id: "main" }, { id: "engram" }, { id: "project-worker" }];

  it("stays unresolved until project-scoped agents are ready", () => {
    expect(resolveSidebarAgentScope(projectAgents, "project-worker", false)).toEqual({
      agentId: null,
      ready: false,
    });
  });

  it("stays unresolved for an unknown selected agent", () => {
    expect(resolveSidebarAgentScope(projectAgents, "other", true)).toEqual({
      agentId: null,
      ready: false,
    });
  });

  it("distinguishes an intentional all-agent scope", () => {
    expect(resolveSidebarAgentScope(projectAgents, null, true)).toEqual({
      agentId: null,
      ready: true,
    });
  });

  it("resolves a known chat-capable agent", () => {
    expect(resolveSidebarAgentScope(projectAgents, "project-worker", true)).toEqual({
      agentId: "project-worker",
      ready: true,
    });
  });

  it("repairs Engram to the default chat agent", () => {
    expect(resolveSidebarAgentScope(projectAgents, "engram", true)).toEqual({
      agentId: "main",
      ready: true,
    });
  });
});

describe("sidebarAgentIdForPath", () => {
  it("does not let the Engram detail route replace the chat scope", () => {
    expect(sidebarAgentIdForPath("/agents/engram", "main")).toBe("main");
    expect(sidebarAgentIdForPath("/agents/engram/advanced", "travel")).toBe("travel");
  });

  it("decodes the route agent id", () => {
    expect(sidebarAgentIdForPath("/agents/fold%20worker", "main")).toBe("fold worker");
  });

  it("uses a new-chat agent route as the immediate selection", () => {
    expect(sidebarAgentIdForPath("/chat/travel", "main")).toBe("travel");
    expect(sidebarAgentIdForPath("/chat/engram", "main")).toBe("main");
    expect(sidebarAgentIdForPath("/chat", "engram")).toBe("main");
  });

  it("does not continuously override the selector on an existing chat", () => {
    expect(sidebarAgentIdForPath("/chat/agent/main/aa/session-id", "travel"))
      .toBe("travel");
  });

  it("keeps the shared selection away from an agent detail route", () => {
    expect(sidebarAgentIdForPath("/dashboard", "main")).toBe("main");
    expect(sidebarAgentIdForPath("/agents", "engram")).toBe("main");
  });

  it("falls back safely when a route segment cannot be decoded", () => {
    expect(sidebarAgentIdForPath("/agents/%E0%A4%A", "main")).toBe("main");
  });
});

describe("initialSidebarAgentIdForPath", () => {
  it("seeds from an existing chat only during initialisation", () => {
    expect(initialSidebarAgentIdForPath("/chat/agent/main/aa/session-id", "engram"))
      .toBe("main");
  });

  it("does not seed the shared selector from an Engram session", () => {
    expect(initialSidebarAgentIdForPath("/chat/agent/engram/sleep/run-id", "travel"))
      .toBe("travel");
  });

  it("keeps the stored selector on routes without an agent", () => {
    expect(initialSidebarAgentIdForPath("/dashboard", "travel")).toBe("travel");
    expect(initialSidebarAgentIdForPath("/dashboard", "engram")).toBe("main");
  });
});

describe("agentPagePathForSelection", () => {
  it("keeps the current agent-page subtab when the selector changes", () => {
    expect(agentPagePathForSelection("/agents/engram/advanced/memory", "main"))
      .toBe("/agents/main/advanced/memory");
  });

  it("returns to the agent gallery for the all-agent selection", () => {
    expect(agentPagePathForSelection("/agents/engram", null)).toBe("/agents");
  });

  it("does not rewrite unrelated routes", () => {
    expect(agentPagePathForSelection("/dashboard", "engram")).toBeNull();
  });
});

describe("newChatPathForSelection", () => {
  it("uses the canonical bare route for main", () => {
    expect(newChatPathForSelection("main")).toBe("/chat");
  });

  it("encodes named agents", () => {
    expect(newChatPathForSelection("fold worker")).toBe("/chat/fold%20worker");
  });

  it("cannot build a new-chat route for Engram", () => {
    expect(newChatPathForSelection("engram")).toBe("/chat");
  });
});
