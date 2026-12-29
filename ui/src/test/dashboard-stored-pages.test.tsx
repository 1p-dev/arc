/** @vitest-environment jsdom */

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArcTargetState } from "@/components/apps/useArcTarget";
import type { AppPage } from "@/components/pages/page-types";
import { resetAppPagesSnapshotForTests } from "@/components/pages/useAppPages";

const state = vi.hoisted(() => ({
  pages: [] as AppPage[],
  arcTarget: {
    settled: false,
    failed: false,
    notSetUp: false,
    pretend: false,
    chat: null,
  } as ArcTargetState,
  lastOnCount: null as null | ((view: string, n: number) => void),
  appMounts: 0,
}));

const handlers = vi.hoisted(() => new Map<string, (payload: unknown) => void>());
const gateway = vi.hoisted(() => ({
  request: vi.fn(),
  on: vi.fn(),
  onStatus: vi.fn(() => () => undefined),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/contexts/ProjectContext", () => {
  const project = {
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b",
    projects: [{ id: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b", name: "Player One" }],
  };
  return {
    useProject: () => project,
    useProjectOptional: () => project,
  };
});

vi.mock("@/components/apps/useArcTarget", () => ({
  ARC_LIVE_APP_NAME: "arc-live",
  useArcTarget: () => state.arcTarget,
}));

vi.mock("@/components/dashboard/DashboardHome", () => ({
  DashboardHome: () => <div data-testid="dashboard-home">Dashboard Home</div>,
}));

vi.mock("@/components/dashboard/board/KanbanBoardHome", () => ({
  KanbanBoardHome: () => <div data-testid="kanban-board-home">Kanban Board</div>,
}));

vi.mock("@/components/dashboard/board/DashboardDataProvider", () => ({
  DashboardDataProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useSharedDashboardData: () => null,
}));

vi.mock("@/components/apps/AppView", () => ({
  AppInProject: ({ children }: { children: (projectId: string) => React.ReactNode }) => <>{children("5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b")}</>,
  AppView: ({
    name,
    initialQuery,
    activeView,
    onCount,
  }: {
    name: string;
    initialQuery?: string;
    activeView?: string | null;
    onCount?: (view: string, n: number) => void;
  }) => {
    state.lastOnCount = onCount ?? null;
    return (
      <div
        data-testid={`app-view-${name}`}
        data-initial-query={initialQuery ?? ""}
        data-active-view={activeView ?? ""}
      >
        {name}
      </div>
    );
  },
}));

vi.mock("@/components/apps/useAppProject", () => ({
  appOwnProject: (id: string) => ({ status: "ready", projectId: id }),
  useAppProject: () => ({ status: "ready", projectId: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b" }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));

import DashboardPage from "@/pages/Dashboard";
import CustomPage from "@/pages/CustomPage";

function mount(initialPath: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route path="/dashboard/:itemId" element={<DashboardPage />} />
          <Route path="/pages/:pageId" element={<CustomPage />} />
          <Route path="/pages/:pageId/:itemId" element={<CustomPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  resetAppPagesSnapshotForTests();
  state.lastOnCount = null;
  state.arcTarget = { settled: false, failed: false, notSetUp: false, pretend: false, chat: null };
  state.pages = [
    {
      id: "dashboard",
      title: "Dashboard",
      onMenu: true,
      items: [
        { id: "dashboard", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
        { id: "activity", title: "Activity", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "activity" } },
        { id: "tasks", title: "Tasks", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "tasks" } },
        { id: "spend", title: "Spend", scope: "project", what: { kind: "app", ref: { source: "project", projectId: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b", name: "spend" } } },
      ],
    },
    {
      id: "ops",
      title: "Ops",
      onMenu: true,
      items: [
        { id: "spend", title: "Spend", scope: "project", what: { kind: "app", ref: { source: "project", projectId: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b", name: "spend" } } },
      ],
    },
    {
      id: "arc-live",
      title: "Live arc",
      onMenu: true,
      items: [
        { id: "arc-live", title: "Live arc", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" } } },
      ],
    },
  ];
  handlers.clear();
  gateway.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "apps.pages.list") {
      return { type: "res", id: "1", ok: true, payload: { pages: state.pages } };
    }
    return { type: "res", id: "2", ok: true, payload: { apps: [] } };
  });
  gateway.on.mockReset().mockImplementation((event: string, handler: (payload: unknown) => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  });
});

afterEach(cleanup);

describe("Dashboard stored pages, Tasks count on first load, and /pages/:pageId", () => {
  it("reads the stored Dashboard tabs, avoids flashing arc tabs while settling, and shows the Tasks count before visiting a Live arc tab", async () => {
    const view = mount("/dashboard");

    // Stored custom tab ("Spend") appears, while arc-only "Tasks" does NOT flash before arcTarget settles.
    await screen.findByRole("button", { name: "Spend" });
    expect(screen.queryByRole("button", { name: /Tasks/ })).toBeNull();

    // Once arcTarget settles with an arc, Tasks appends AND Live arc mounts hidden right on Dashboard load.
    state.arcTarget = {
      settled: true,
      failed: false,
      notSetUp: false,
      pretend: false,
      chat: "agent:main:arc",
    };
    view.rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/dashboard"]}>
          <Routes>
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/dashboard/:itemId" element={<DashboardPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByRole("button", { name: "Tasks" });
    // Hidden Live arc frame mounted immediately while DashboardHome is still the active tab.
    await waitFor(() => expect(screen.getByTestId("app-view-arc-live")).toBeInTheDocument());
    expect(screen.getByTestId("app-view-arc-live").closest("[data-page-slot]")).toHaveClass("hidden");

    // Live arc reports Tasks count -> badge renders on Dashboard without clicking any Live arc tab.
    act(() => {
      state.lastOnCount?.("tasks", 9);
    });
    expect(screen.getByRole("button", { name: /Tasks/ }).textContent).toBe("Tasks9");
  });

  it("renders own pages at /pages/:pageId through PageView", async () => {
    mount("/pages/ops");
    await screen.findByTestId("app-view-spend");
  });

  it("forwards ?tab=<tab> on /pages/arc-live to the Live arc frame without single=1", async () => {
    state.arcTarget = {
      settled: true,
      failed: false,
      notSetUp: false,
      pretend: false,
      chat: "agent:main:arc",
    };

    mount("/pages/arc-live?tab=tasks");
    const frame = await screen.findByTestId("app-view-arc-live");
    expect(frame).toHaveAttribute("data-initial-query", "?tab=tasks");
    expect(frame).toHaveAttribute("data-active-view", "tasks");
  });

  it("keeps /pages/arc-live without ?tab= on an empty initial query", async () => {
    state.arcTarget = {
      settled: true,
      failed: false,
      notSetUp: false,
      pretend: false,
      chat: "agent:main:arc",
    };

    mount("/pages/arc-live");
    const frame = await screen.findByTestId("app-view-arc-live");
    expect(frame).toHaveAttribute("data-initial-query", "");
    expect(frame).toHaveAttribute("data-active-view", "");
  });

  it("preserves ?tab=<tab> when /pages/arc-live is scoped to whole-site with a chat query", async () => {
    state.arcTarget = {
      settled: true,
      failed: false,
      notSetUp: false,
      pretend: false,
      chat: "agent:main:arc",
    };
    state.pages = [
      ...state.pages.filter((entry) => entry.id !== "arc-live"),
      {
        id: "arc-live",
        title: "Live arc",
        onMenu: true,
        items: [
          { id: "arc-live", title: "Live arc", scope: "site", what: { kind: "app", ref: { source: "arc", name: "arc-live" } } },
        ],
      },
    ];

    mount("/pages/arc-live?tab=decisions");
    const frame = await screen.findByTestId("app-view-arc-live");
    expect(frame).toHaveAttribute("data-initial-query", "?chat=agent%3Amain%3Aarc&tab=decisions");
    expect(frame).toHaveAttribute("data-active-view", "decisions");
  });
});
