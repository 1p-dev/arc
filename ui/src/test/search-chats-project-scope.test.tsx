/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chats mode is the operator's "find that conversation" surface, and it used to
 * answer a different question than the one on screen: with no `?agent=` in the
 * URL it silently scoped to the default agent while the dropdown still read
 * "All agents", so a customer-facing bot's chats were missing with nothing to
 * explain it (#436). These tests hold the two halves of the contract -- no
 * implicit agent, and the Project doing the scoping instead.
 */

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  selectedProjectId: "project-a",
  searchCalls: [] as Array<Record<string, unknown>>,
  infiniteCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? state.selectedProjectId
      : undefined,
    selectedProjectId: state.selectedProjectId,
    selectedProject: { id: state.selectedProjectId, name: "Alpha" },
    setSelectedProjectId: vi.fn(),
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ continueSession: vi.fn() }),
  parseAgentIdFromKey: (key: string) => key.split(":")[0] ?? "",
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Main", isDefault: true },
    { id: "support", name: "Support", isDefault: false },
  ],
  useRecentSessions: () => ({ sessions: [], loading: false, refetch: vi.fn() }),
  useInfiniteSessions: (opts: Record<string, unknown>) => {
    state.infiniteCalls.push(opts);
    return {
      sessions: [],
      totalCount: 0,
      loading: false,
      loadingMore: false,
      hasMore: false,
      loadMore: vi.fn(),
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobList: () => ({ jobs: [] }),
  useOperatorInbox: () => ({ messages: [] }),
  useSearch: (params: Record<string, unknown>) => {
    state.searchCalls.push(params);
    return { results: null, loading: false, error: null };
  },
}));

import { GatewayContext } from "@/gateway/store";
import SearchPage from "@/pages/Search";

const gateway = {
  status: "connected",
  request: vi.fn(async () => ({ ok: true, payload: {} })),
  onStatus: vi.fn(() => () => undefined),
  on: vi.fn(() => () => undefined),
};

function renderSearch(search: string): void {
  render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={[`/search${search}`]}>
        <Routes>
          <Route path="/search" element={<SearchPage />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

function lastSearchFilter(): string {
  const call = state.searchCalls.at(-1);
  return typeof call?.filter === "string" ? call.filter : "";
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.selectedProjectId = "project-a";
  state.searchCalls = [];
  state.infiniteCalls = [];
});

describe("Chats-mode search scope", () => {
  it("searches every agent in the Project when no agent is picked", () => {
    renderSearch("?scope=sessions&q=refund");

    expect(state.searchCalls.length).toBeGreaterThan(0);
    expect(lastSearchFilter()).not.toContain("agent_id");
    expect(state.searchCalls.at(-1)?.projectId).toBe("project-a");
  });

  it("still filters to the agent the operator picked", () => {
    renderSearch("?scope=sessions&q=refund&agent=support");

    expect(lastSearchFilter()).toContain('agent_id = "support"');
  });

  it("treats an explicit empty agent param as all agents", () => {
    renderSearch("?scope=sessions&q=refund&agent=");

    expect(lastSearchFilter()).not.toContain("agent_id");
  });

  it("scopes the browse list to the Project rather than to one agent", () => {
    renderSearch("?scope=sessions");

    const opts = state.infiniteCalls.at(-1);
    expect(opts?.agentId).toBeUndefined();
    expect(opts?.projectId).toBe("project-a");
  });

  it("keeps the Project condition when the operator narrows to one agent", () => {
    renderSearch("?scope=sessions&agent=support");

    const opts = state.infiniteCalls.at(-1);
    expect(opts?.agentId).toBe("support");
    expect(opts?.projectId).toBe("project-a");
  });

  it("leaves the browse list installation-wide when Projects are off", () => {
    state.projectsEnabled = false;
    state.allProjects = true;
    renderSearch("?scope=sessions");

    const opts = state.infiniteCalls.at(-1);
    expect(opts?.projectId).toBeUndefined();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
  });

  it("keeps the default agent out of the non-chat scopes too", () => {
    renderSearch("?q=refund");

    expect(lastSearchFilter()).not.toContain("agent_id");
  });
});

describe("All projects scope on search", () => {
  it("drops the Project from every source when the global context is All projects", () => {
    state.allProjects = true;
    renderSearch("?scope=sessions&q=refund");

    expect(state.searchCalls.at(-1)?.projectId).toBeUndefined();
    expect(state.infiniteCalls.at(-1)?.projectId).toBeUndefined();
  });

  it("keeps query, agent, unread, and pinned filters crossed with All projects", () => {
    state.allProjects = true;
    renderSearch("?scope=sessions&q=refund&agent=support&unread=1&pinned=1");

    expect(state.searchCalls.at(-1)?.query).toBe("refund");
    expect(lastSearchFilter()).toContain('agent_id = "support"');
    expect(state.searchCalls.at(-1)?.projectId).toBeUndefined();
    expect(state.infiniteCalls.at(-1)).toEqual(expect.objectContaining({
      agentId: "support",
      isPinned: true,
      unread: true,
      projectId: undefined,
    }));
  });

  it("does not confuse the type strip's own scope=all with project scope", () => {
    renderSearch("?scope=all&q=refund");

    expect(state.searchCalls.at(-1)?.projectId).toBe("project-a");
  });

  it("does not request or paint cached rows while project scope is unresolved", () => {
    state.scopeReady = false;
    renderSearch("?scope=sessions&q=refund");

    expect(screen.getByRole("status")).toHaveTextContent("Loading project scope");
    expect(state.searchCalls).toEqual([]);
    expect(state.infiniteCalls).toEqual([]);
    expect(screen.queryByText("Support")).not.toBeInTheDocument();
  });
});
