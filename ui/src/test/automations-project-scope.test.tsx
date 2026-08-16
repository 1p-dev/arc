/** @vitest-environment jsdom */

import type { HTMLAttributes, ReactNode } from "react";
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selectedProjectId: "project-a",
  request: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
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

import { GatewayContext } from "@/gateway/store";
import { useAutomationsFeed } from "@/hooks/useAutomationsFeed";
import AutomationsHub from "@/pages/AutomationsHub";

const gateway = {
  status: "connected",
  request: state.request,
  onStatus: vi.fn(() => () => undefined),
};

function Wrapper({ children }: { children: ReactNode }) {
  return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
}

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <output data-testid="location-search">{location.search}</output>
      <output data-testid="location-path">{location.pathname}</output>
    </>
  );
}

beforeEach(() => {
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
    const { rerender, result } = renderHook(() => useAutomationsFeed("overview"), { wrapper: Wrapper });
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

  it("omits projectId for the explicit All projects scope", async () => {
    let allProjects = false;
    const { rerender, result } = renderHook(
      () => useAutomationsFeed("overview", allProjects),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    state.request.mockClear();
    allProjects = true;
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

    let allProjects = true;
    const { rerender, result } = renderHook(
      () => useAutomationsFeed("overview", allProjects),
      { wrapper: Wrapper },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.cards.find((card) => card.id === "cron:running/report")?.href)
      .toBe("/cron/running%2Freport?scope=all");
    expect(result.current.cards.find((card) => card.id === "cron-run:finished/report:2000")?.href)
      .toBe("/cron/finished%2Freport/2000?scope=all");

    allProjects = false;
    rerender();
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.cards.find((card) => card.id === "cron:running/report")?.href)
      .toBe("/cron/running%2Freport");
    expect(result.current.cards.find((card) => card.id === "cron-run:finished/report:2000")?.href)
      .toBe("/cron/finished%2Freport/2000");
  });

  it("renders the Active page header and preserves scope while changing tabs", async () => {
    // Real routes: the views are paths now, so mounting the page bare would
    // leave useParams empty and quietly assert nothing about the tab.
    render(
      <MemoryRouter initialEntries={["/automations/failed?scope=all"]}>
        <Wrapper>
          <Routes>
            <Route path="/automations" element={<AutomationsHub />} />
            <Route path="/automations/:view" element={<AutomationsHub />} />
          </Routes>
          <LocationProbe />
        </Wrapper>
      </MemoryRouter>,
    );

    const heading = screen.getByRole("heading", { name: "Active" });
    const submenu = screen.getByRole("navigation", { name: "Automation views" });
    expect(
      submenu.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText(/Everything running by itself right now/)).toBeInTheDocument();
    const allProjects = screen.getByRole("switch", { name: "All projects" });
    expect(submenu).toContainElement(allProjects);
    expect(allProjects).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Overview" }));

    await waitFor(() => {
      // Overview is the bare path, and the scope survives the tab change.
      expect(screen.getByTestId("location-path")).toHaveTextContent("/automations");
      const params = new URLSearchParams(screen.getByTestId("location-search").textContent ?? "");
      expect(params.get("tab")).toBeNull();
      expect(params.get("scope")).toBe("all");
    });

    state.request.mockClear();
    fireEvent.click(allProjects);

    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "flow.runs.list",
      expect.objectContaining({ projectId: "project-a" }),
    ));
    const params = new URLSearchParams(screen.getByTestId("location-search").textContent ?? "");
    expect(params.get("scope")).toBeNull();
  });
});
