/** @vitest-environment jsdom */

import type { HTMLAttributes, ReactNode } from "react";
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  libraryProps: null as Record<string, unknown> | null,
  runsProps: null as Record<string, unknown> | null,
  request: vi.fn(),
  subscribe: vi.fn(() => () => undefined),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    selectedProjectId: "project-a",
    selectedProject: { id: "project-a", name: "Alpha" },
  }),
}));

vi.mock("@/contexts/PageSubtitleContext", () => ({
  usePageSubtitle: vi.fn(),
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
  ResponsiveTab: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}));

vi.mock("@/pages/flows/FlowLibraryTable", () => ({
  default: (props: Record<string, unknown>) => {
    state.libraryProps = props;
    return <div>Flow library</div>;
  },
}));

vi.mock("@/pages/flows/FlowRunsTable", () => ({
  default: (props: Record<string, unknown>) => {
    state.runsProps = props;
    return <div>Flow runs</div>;
  },
}));

vi.mock("@/pages/flows/FlowProvidersTable", () => ({
  default: () => <div>Flow providers</div>,
}));

vi.mock("@/pages/flows/FlowConfigsTable", () => ({
  default: () => <div>Flow configs</div>,
}));

vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({ subscribe: state.subscribe }),
}));

import { GatewayContext } from "@/gateway/store";
import { useFlowRuns } from "@/hooks/useFlowRuns";
import FlowRuns from "@/pages/FlowRuns";

const gateway = {
  status: "connected",
  request: state.request,
};

function GatewayWrapper({ children }: { children: ReactNode }) {
  return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function renderPage(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/manage/flows/*"
          element={<><FlowRuns /><LocationProbe /></>}
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.libraryProps = null;
  state.runsProps = null;
  state.request.mockReset().mockResolvedValue({ ok: true, payload: { runs: [], total: 0 } });
  state.subscribe.mockClear();
});

describe("Flows project scope", () => {
  it("renders the standard header and keeps all-project scope through tab navigation", async () => {
    renderPage("/manage/flows?flow=review&ws=workspace-a");

    const heading = screen.getByRole("heading", { name: "Flows" });
    const submenu = screen.getByRole("navigation", { name: "Flow views" });
    expect(
      submenu.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      heading.compareDocumentPosition(screen.getByText("Early access"))
      & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const allProjects = screen.getByRole("switch", { name: "All projects" });
    expect(submenu).toContainElement(allProjects);
    expect(allProjects).not.toBeChecked();
    expect(state.libraryProps).toMatchObject({ allProjects: false });

    fireEvent.click(allProjects);
    expect(allProjects).toBeChecked();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/manage/flows?flow=review&ws=workspace-a&scope=all",
    );
    expect(state.libraryProps).toMatchObject({ allProjects: true });

    fireEvent.click(screen.getByRole("button", { name: "Runs" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/manage/flows/runs?flow=review&ws=workspace-a&scope=all",
    );
    expect(state.runsProps).toMatchObject({ projectId: undefined });
  });

  it("passes the selected project to the runs tab by default", () => {
    renderPage("/manage/flows/runs");

    expect(screen.getByRole("switch", { name: "All projects" })).not.toBeChecked();
    expect(state.runsProps).toMatchObject({ projectId: "project-a" });
  });

  it("labels shared provider and configuration tabs without a project switch", () => {
    const { unmount } = renderPage("/manage/flows/providers?scope=all");

    expect(screen.getByText("Manage flow providers shared across all projects.")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();

    unmount();
    renderPage("/manage/flows/configs");
    expect(
      screen.getByText("Manage flow configuration shared across all projects."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
  });

  it("passes projectId to the runs RPC and omits it for all projects", async () => {
    const { rerender, result } = renderHook(
      ({ projectId }: { projectId?: string }) => useFlowRuns({ projectId, limit: 20 }),
      { initialProps: { projectId: "project-a" }, wrapper: GatewayWrapper },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(state.request).toHaveBeenCalledWith(
      "flow.runs.list",
      expect.objectContaining({ projectId: "project-a", limit: 20 }),
    );

    rerender({ projectId: undefined });
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(2));
    expect(state.request.mock.calls[1]?.[1]).not.toHaveProperty("projectId");
  });
});
