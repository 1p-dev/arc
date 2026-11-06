/** @vitest-environment jsdom */

import type { HTMLAttributes, ReactNode } from "react";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  selectedProjectId: "project-a",
  request: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? state.selectedProjectId
      : undefined,
    lastProjectId: state.selectedProjectId,
    selectedProjectId: state.selectedProjectId,
  }),
}));

vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({ subscribe: state.subscribe }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: [] } }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    openWithPrompt: vi.fn(),
    activeDefinition: { prompts: [] },
  }),
  useAssistDefinition: vi.fn(),
}));

vi.mock("@/components/ui/responsive-tab-header", () => ({
  ResponsiveTabHeader: ({
    children,
    persistentActions,
    ...props
  }: {
    children: ReactNode;
    persistentActions?: ReactNode;
  } & HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}{persistentActions}</div>,
  ResponsiveTab: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}));

vi.mock("@/components/dashboard/DashboardStatusRow", () => ({ DashboardStatusRow: () => null }));
// The work list's live agents come from the Active agents page's source, which
// is not what these tests are about; the automation feeds are.
vi.mock("@/hooks/useActiveAgentConversations", () => ({
  useActiveAgentConversations: () => ({
    conversations: [],
    queue: null,
    resources: null,
    loading: false,
    error: null,
    stoppingSessionKey: null,
    pausingQueue: false,
    refresh: vi.fn(),
    stopConversation: vi.fn(),
    setQueuePaused: vi.fn(),
  }),
}));
vi.mock("@/components/dashboard/MemorySleepFaults", () => ({ MemorySleepFaults: () => null }));
vi.mock("@/components/dashboard/EngramCoordinatorAlert", () => ({ EngramCoordinatorAlert: () => null }));

import { GatewayContext } from "@/gateway/store";
import {
  useAutomationsFeed,
  type AutomationsFeedScope,
  type AutomationTab,
} from "@/hooks/useAutomationsFeed";
import { DashboardHome } from "@/components/dashboard/DashboardHome";

const gateway = {
  status: "connected",
  request: state.request,
  onStatus: vi.fn(() => () => undefined),
};

function Wrapper({ children }: { children: ReactNode }) {
  return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
}

function contextFeedScope(): AutomationsFeedScope {
  return {
    ready: state.scopeReady,
    projectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? state.selectedProjectId
      : undefined,
    allProjects: state.projectsEnabled && state.allProjects,
  };
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.selectedProjectId = "project-a";
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "job.list") return { ok: true, payload: { jobs: [], total: 0 } };
    if (method === "flow.runs.list") return { ok: true, payload: { runs: [], total: 0 } };
    if (method === "cron.runs") return { ok: true, payload: { entries: [], total: 0 } };
    if (method === "cron.list") return { ok: true, payload: { jobs: [] } };
    throw new Error(`Unexpected method: ${method}`);
  });
  gateway.onStatus.mockClear();
  state.subscribe.mockClear();
});

describe("Automations project scope", () => {
  it("passes the selected project to every automation source and reloads on selection", async () => {
    const { rerender, result } = renderHook(
      () => useAutomationsFeed("overview", contextFeedScope()),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    for (const method of ["job.list", "flow.runs.list", "cron.runs", "cron.list"]) {
      expect(state.request).toHaveBeenCalledWith(
        method,
        expect.objectContaining({ projectId: "project-a" }),
      );
    }

    state.selectedProjectId = "project-b";
    rerender();
    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "flow.runs.list",
      expect.objectContaining({ projectId: "project-b" }),
    ));
    await waitFor(() => expect(result.current.loading).toBe(false));
  });

  it("makes the Dashboard feed global in All projects", async () => {
    state.allProjects = true;
    render(
      <MemoryRouter>
        <Wrapper>
          <DashboardHome />
        </Wrapper>
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.request).toHaveBeenCalled());
    for (const method of ["job.list", "flow.runs.list", "cron.runs", "cron.list"]) {
      const calls = state.request.mock.calls.filter(([calledMethod]) => calledMethod === method);
      expect(calls.length).toBeGreaterThan(0);
      for (const [, params] of calls) expect(params).not.toHaveProperty("projectId");
    }
  });

  it("scopes the Dashboard's last 24 hours to the selected project", async () => {
    render(
      <MemoryRouter>
        <Wrapper>
          <DashboardHome />
        </Wrapper>
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "cron.runs",
      expect.objectContaining({ projectId: "project-a", limit: 200 }),
    ));
    for (const view of ["completed", "failed", "cancelled"]) {
      expect(state.request).toHaveBeenCalledWith("job.list", expect.objectContaining({ view, projectId: "project-a" }));
    }
    expect(state.request).toHaveBeenCalledWith(
      "flow.runs.list",
      expect.objectContaining({ status: ["completed", "stopped", "failed", "cancelled"], projectId: "project-a" }),
    );
  });

  it("keeps the Dashboard feed global when Projects are unavailable", async () => {
    state.projectsEnabled = false;
    state.allProjects = true;
    render(
      <MemoryRouter>
        <Wrapper>
          <DashboardHome />
        </Wrapper>
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.request).toHaveBeenCalled());
    for (const [, params] of state.request.mock.calls) {
      expect(params).not.toHaveProperty("projectId");
    }
  });

  it("omits projectId for the explicit All projects scope", async () => {
    const { rerender, result } = renderHook(
      () => useAutomationsFeed("overview", contextFeedScope()),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    state.request.mockClear();
    state.allProjects = true;
    rerender();

    await waitFor(() => expect(result.current.loading).toBe(false));
    for (const method of ["job.list", "flow.runs.list", "cron.runs", "cron.list"]) {
      const calls = state.request.mock.calls.filter(([calledMethod]) => calledMethod === method);
      expect(calls.length).toBeGreaterThan(0);
      for (const [, params] of calls) expect(params).not.toHaveProperty("projectId");
    }
  });

  it("preserves All projects on scheduled-task run links", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "job.list") return { ok: true, payload: { jobs: [], total: 0 } };
      if (method === "flow.runs.list") return { ok: true, payload: { runs: [], total: 0 } };
      if (method === "cron.runs") {
        return {
          ok: true,
          payload: {
            entries: [{
              jobId: "finished/report",
              jobName: "Finished report",
              status: "ok",
              runAtMs: 1_000,
              ts: 2_000,
              durationMs: 1_000,
            }],
            total: 1,
          },
        };
      }
      if (method === "cron.list") {
        return {
          ok: true,
          payload: {
            jobs: [{
              id: "running/report",
              name: "Running report",
              enabled: true,
              updatedAtMs: 3_000,
              state: { runningAtMs: 3_000 },
            }],
          },
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    state.allProjects = true;
    const { rerender, result } = renderHook(
      () => useAutomationsFeed("overview", contextFeedScope()),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.cards.find((card) => card.id === "cron:running/report")?.href)
      .toBe("/cron/running%2Freport?scope=all");
    expect(result.current.cards.find((card) => card.id === "cron-run:finished/report:2000")?.href)
      .toBe("/cron/finished%2Freport/2000?scope=all");

    state.allProjects = false;
    rerender();
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.cards.find((card) => card.id === "cron:running/report")?.href)
      .toBe("/cron/running%2Freport");
    expect(result.current.cards.find((card) => card.id === "cron-run:finished/report:2000")?.href)
      .toBe("/cron/finished%2Freport/2000");

    state.projectsEnabled = false;
    state.allProjects = true;
    rerender();
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.cards.find((card) => card.id === "cron:running/report")?.href)
      .toBe("/cron/running%2Freport");
    expect(result.current.cards.find((card) => card.id === "cron-run:finished/report:2000")?.href)
      .toBe("/cron/finished%2Freport/2000");
  });

  it.each([
    "overview",
    "active",
    "completed",
    "failed",
  ] satisfies AutomationTab[])("keeps the %s tab global in All projects mode", async (tab) => {
    state.allProjects = true;
    const { result } = renderHook(
      () => useAutomationsFeed(tab, contextFeedScope()),
      { wrapper: Wrapper },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(state.request).toHaveBeenCalled();
    for (const [, params] of state.request.mock.calls) {
      expect(params).not.toHaveProperty("projectId");
    }
  });

  it("does not request or paint retained cards while project scope is unresolved", async () => {
    state.scopeReady = false;
    const { result } = renderHook(
      () => useAutomationsFeed("overview", contextFeedScope()),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.loading).toBe(true));
    expect(result.current.cards).toEqual([]);
    expect(state.request).not.toHaveBeenCalled();
  });
});

// private-repo/1p/plans/ui-shell/ B50: an idle page commits nothing. The list's spinner used
// to turn whenever more pages existed, so an Automations page that had not
// been scrolled to its end spun forever; it turns only while a page loads.
describe("the infinite-scroll spinner", () => {
  it("reports loadingMore only while a page is in flight, and lets go when a page fails", async () => {
    let flowCalls = 0;
    let failPage = false;
    let releasePage: (() => void) | undefined;
    state.request.mockImplementation(async (method: string) => {
      if (method === "flow.runs.list") {
        flowCalls += 1;
        if (flowCalls > 1) {
          await new Promise<void>((resolve) => { releasePage = resolve; });
          if (failPage) throw new Error("page failed");
        }
        return { ok: true, payload: { runs: [], total: 50 } };
      }
      if (method === "job.list") return { ok: true, payload: { jobs: [], total: 0 } };
      if (method === "cron.runs") return { ok: true, payload: { entries: [], total: 0 } };
      if (method === "cron.list") return { ok: true, payload: { jobs: [] } };
      throw new Error(`Unexpected method: ${method}`);
    });
    const { result } = renderHook(
      () => useAutomationsFeed("overview", contextFeedScope()),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    // More pages exist, but none is loading: nothing to spin.
    expect(result.current.loadingMore).toBe(false);

    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.loadingMore).toBe(true));
    await act(async () => { releasePage?.(); });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(result.current.hasMore).toBe(true);

    // A failed page clears the flag and the re-entry guard, so the next
    // scroll can load again.
    failPage = true;
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.loadingMore).toBe(true));
    await act(async () => { releasePage?.(); });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    failPage = false;
    const before = flowCalls;
    act(() => result.current.loadMore());
    await waitFor(() => expect(flowCalls).toBe(before + 1));
    await act(async () => { releasePage?.(); });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
  });
});
