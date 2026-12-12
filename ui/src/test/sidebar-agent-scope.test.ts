import { beforeEach, describe, expect, it } from "vitest";
import {
  ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY,
  agentPagePathForSelection,
  initialSidebarAgentIdForPath,
  newChatPathForSelection,
  normaliseSidebarAgentSelection,
  readSidebarAgentSelection,
  resolveSidebarAgentRoster,
  resolveSidebarAgentId,
  resolveSidebarAgentScope,
  sidebarAgentSelectionAfterChatOpen,
  sidebarAgentIdForPath,
  sidebarAgentRouteIntent,
  writeSidebarAgentSelection,
} from "@/lib/sidebar-agent-scope";

describe("resolveSidebarAgentRoster", () => {
  const allAgents = [{ id: "main" }, { id: "global-worker" }];
  const projectAgents = [{ id: "main" }];
  const ready = {
    projectsEnabled: true,
    allProjects: false,
    projectScopeReady: true,
    agentsLoading: false,
    projectAgentsReady: true,
  };

  it("uses the project roster and waits for membership in a concrete project", () => {
    expect(resolveSidebarAgentRoster(allAgents, projectAgents, ready)).toEqual({
      agents: projectAgents,
      ready: true,
    });
    expect(resolveSidebarAgentRoster(allAgents, projectAgents, {
      ...ready,
      projectAgentsReady: false,
    })).toEqual({ agents: projectAgents, ready: false });
  });

  it("uses the full roster in All projects without waiting for membership", () => {
    expect(resolveSidebarAgentRoster(allAgents, projectAgents, {
      ...ready,
      allProjects: true,
      projectAgentsReady: false,
    })).toEqual({ agents: allAgents, ready: true });
  });

  it("keeps the full legacy roster when Projects is disabled", () => {
    expect(resolveSidebarAgentRoster(allAgents, projectAgents, {
      ...ready,
      projectsEnabled: false,
      projectAgentsReady: false,
    })).toEqual({ agents: allAgents, ready: true });
  });

  it("holds every roster unresolved while scope or agent data is loading", () => {
    expect(resolveSidebarAgentRoster(allAgents, projectAgents, {
      ...ready,
      allProjects: true,
      projectScopeReady: false,
    }).ready).toBe(false);
    expect(resolveSidebarAgentRoster(allAgents, projectAgents, {
      ...ready,
      allProjects: true,
      agentsLoading: true,
    }).ready).toBe(false);
  });
});

describe("stored sidebar agent selection", () => {
  beforeEach(() => localStorage.clear());

  it("defaults a project to All agents (null) when nothing is saved", () => {
    expect(readSidebarAgentSelection("project-a")).toBeNull();
  });

  it("keeps independent selections per project", () => {
    writeSidebarAgentSelection("project-a", "travel");
    writeSidebarAgentSelection("project-b", "main");

    expect(readSidebarAgentSelection("project-a")).toBe("travel");
    expect(readSidebarAgentSelection("project-b")).toBe("main");
  });

  it("keeps All projects separate from every concrete project", () => {
    writeSidebarAgentSelection("project-a", "travel");
    writeSidebarAgentSelection(ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY, null);

    expect(readSidebarAgentSelection("project-a")).toBe("travel");
    expect(readSidebarAgentSelection(ALL_PROJECTS_SIDEBAR_AGENT_SCOPE_KEY)).toBeNull();
  });

  it("preserves an Engram transcript selection", () => {
    writeSidebarAgentSelection("project-a", "engram");
    expect(readSidebarAgentSelection("project-a")).toBe("engram");
    expect(normaliseSidebarAgentSelection("engram")).toBe("engram");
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

describe("sidebarAgentSelectionAfterChatOpen", () => {
  it("moves a specific scope to the newly opened chat's agent", () => {
    expect(sidebarAgentSelectionAfterChatOpen("travel", "main")).toBe("main");
  });

  it("keeps the intentional all-agents scope", () => {
    expect(sidebarAgentSelectionAfterChatOpen(null, "main")).toBeNull();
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

  it("resolves Engram as a read-only transcript scope", () => {
    expect(resolveSidebarAgentScope(projectAgents, "engram", true)).toEqual({
      agentId: "engram",
      ready: true,
    });
  });
});

describe("sidebarAgentIdForPath", () => {
  it("uses the Engram detail route as its transcript scope", () => {
    expect(sidebarAgentIdForPath("/agents/engram", "main")).toBe("engram");
    expect(sidebarAgentIdForPath("/agents/engram/advanced", "travel")).toBe("engram");
  });

  it("decodes the route agent id", () => {
    expect(sidebarAgentIdForPath("/agents/fold%20worker", "main")).toBe("fold worker");
  });

  it("uses a new-chat agent route as the immediate selection", () => {
    expect(sidebarAgentIdForPath("/chat/travel", "main")).toBe("travel");
    expect(sidebarAgentIdForPath("/chat/engram", "main")).toBe("main");
    expect(sidebarAgentIdForPath("/chat", "engram")).toBe("engram");
  });

  it("does not continuously override the selector on an existing chat", () => {
    expect(sidebarAgentIdForPath("/chat/agent/main/aa/session-id", "travel"))
      .toBe("travel");
    expect(sidebarAgentIdForPath("/chat/agent/main/aa/session-id", null))
      .toBeNull();
  });

  it("keeps the stored selection on routes without an agent", () => {
    expect(sidebarAgentIdForPath("/dashboard", "main")).toBe("main");
    expect(sidebarAgentIdForPath("/agents", "engram")).toBe("engram");
    expect(sidebarAgentIdForPath("/dashboard", null)).toBeNull();
    expect(sidebarAgentIdForPath("/chat", null)).toBeNull();
  });

  it("falls back safely when a route segment cannot be decoded", () => {
    expect(sidebarAgentIdForPath("/agents/%E0%A4%A", "main")).toBe("main");
  });

  it("reads the all-agents page as the all-agents scope, not as an agent", () => {
    expect(sidebarAgentIdForPath("/agents/all", "main")).toBeNull();
    expect(sidebarAgentIdForPath("/agents/all", null)).toBeNull();
  });

  it("keeps the stored selection on a tag filter route", () => {
    expect(sidebarAgentIdForPath("/agents/tag/Research", "travel")).toBe("travel");
    expect(sidebarAgentIdForPath("/agents/tag/Research", null)).toBeNull();
  });
});

describe("sidebarAgentRouteIntent", () => {
  it("reports no opinion for routes without an agent", () => {
    expect(sidebarAgentRouteIntent("/dashboard")).toEqual({ kind: "none" });
    expect(sidebarAgentRouteIntent("/agents")).toEqual({ kind: "none" });
    expect(sidebarAgentRouteIntent("/chat")).toEqual({ kind: "none" });
  });

  it("reports the agent named by a detail or new-chat route", () => {
    expect(sidebarAgentRouteIntent("/agents/engram/advanced")).toEqual({
      kind: "agent",
      agentId: "engram",
    });
    expect(sidebarAgentRouteIntent("/chat/travel")).toEqual({ kind: "agent", agentId: "travel" });
  });

  it("separates the all-agents page from a route with no opinion", () => {
    expect(sidebarAgentRouteIntent("/agents/all")).toEqual({ kind: "all" });
  });

  it("gives a reserved list page no scope opinion of its own", () => {
    expect(sidebarAgentRouteIntent("/agents/tag/Research")).toEqual({ kind: "none" });
  });

  it("gives no opinion for an agent the policy rejects", () => {
    expect(sidebarAgentRouteIntent("/chat/engram")).toEqual({ kind: "none" });
  });
});

describe("initialSidebarAgentIdForPath", () => {
  it("seeds from an existing chat only during initialisation", () => {
    expect(initialSidebarAgentIdForPath("/chat/agent/main/aa/session-id", "engram"))
      .toBe("main");
  });

  it("keeps an intentional all-agents scope on an existing chat reload", () => {
    expect(initialSidebarAgentIdForPath("/chat/agent/main/aa/session-id", null))
      .toBeNull();
  });

  it("seeds the shared selector from an Engram session", () => {
    expect(initialSidebarAgentIdForPath("/chat/agent/engram/sleep/run-id", "travel"))
      .toBe("engram");
  });

  it("keeps the stored selector on routes without an agent", () => {
    expect(initialSidebarAgentIdForPath("/dashboard", "travel")).toBe("travel");
    expect(initialSidebarAgentIdForPath("/dashboard", "engram")).toBe("engram");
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

  it("stays on a reserved page for the all-agent selection", () => {
    expect(agentPagePathForSelection("/agents/all", null)).toBeNull();
    expect(agentPagePathForSelection("/agents/tag/Research", null)).toBeNull();
  });

  it("leaves a reserved page for a chosen agent without keeping its subpath", () => {
    expect(agentPagePathForSelection("/agents/all", "travel")).toBe("/agents/travel");
    expect(agentPagePathForSelection("/agents/tag/Research", "travel")).toBe("/agents/travel");
  });
});

describe("newChatPathForSelection", () => {
  it("clears an agent-specific route for the all-agents selection", () => {
    expect(newChatPathForSelection(null)).toBe("/chat");
  });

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
