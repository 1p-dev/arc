/** @vitest-environment jsdom */

import type { HTMLAttributes, ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowSummary } from "@/hooks/useFlows";

const state = vi.hoisted(() => ({
  flow: null as FlowSummary | null,
  run: null as Record<string, unknown> | null,
  workspaceLocalPath: null as string | null,
  request: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: true, scopeProjectId: undefined }),
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ resetChat: vi.fn() }) }));
vi.mock("@/contexts/PageSubtitleContext", () => ({ usePageSubtitle: vi.fn() }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
}));
vi.mock("@/components/ui/responsive-tab-header", () => ({
  ResponsiveTabHeader: ({ children, leading, actions, persistentActions, ...props }: {
    children: ReactNode; leading?: ReactNode; actions?: ReactNode; persistentActions?: ReactNode;
  } & HTMLAttributes<HTMLDivElement>) => <div {...props}>{leading}{children}{actions}{persistentActions}</div>,
  ResponsiveTab: ({ children, onClick, active }: { children: ReactNode; onClick: () => void; active?: boolean }) => (
    <button type="button" aria-current={active ? "page" : undefined} onClick={onClick}>{children}</button>
  ),
}));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectLinksState: () => ({ membership: null, ready: true }),
  isEntityInProject: () => true,
}));
vi.mock("@/hooks/useFlows", () => ({
  useFlows: () => ({ flows: state.flow ? [state.flow] : [], loading: false, error: null, refresh: vi.fn() }),
  setTriggerState: vi.fn(),
  testFireTrigger: vi.fn(),
  killAllTriggers: vi.fn(),
  deleteFlow: vi.fn(),
}));
vi.mock("@/pages/flows/useFlowActivity", () => ({
  useFlowActivity: () => ({
    builds: [],
    runs: [],
    asks: [],
    buildsLoaded: true,
    buildsComplete: true,
    runsTotal: 0,
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({ subscribe: () => () => undefined }),
}));
vi.mock("@/components/flowdown/useFlowdownFile", () => ({
  useFlowdownFile: () => ({ flowGraph: null, loading: false, error: null }),
}));
vi.mock("@/components/flowdown/FlowCanvas", () => ({ FlowCanvas: () => <div>canvas</div> }));
vi.mock("@/components/flowdown/useFlowdownLintAndCaps", () => ({
  useFlowdownLintAndCaps: () => ({ lint: null, capabilities: null, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock("@/pages/flows/FlowRunsTable", () => ({ default: () => <div>Runs</div> }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => <div>Projects</div> }));
vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  reconcileProjectEntities: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentsMonitor: () => ({ data: { agents: [] } }) }));

import { GatewayContext } from "@/gateway/store";
import FlowDetail from "@/pages/FlowDetail";
import FlowRunDetail from "@/pages/FlowRunDetail";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";
import { clearWorkspaceRootCache } from "@/pages/flows/workspace-root-cache";

const gateway = { status: "connected" as const, request: state.request };

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function makeFixture(workspaceId: string, workspaceRoot: string, flowPath: string) {
  const flow: FlowSummary = {
    name: "Room capacity check",
    description: "Checks tonight's rooms",
    shape: "state-machine",
    path: flowPath,
    workspaceId,
    workspaceName: "Harbour Operations",
    stepCount: 2,
    steps: [],
    triggers: [],
    unregisteredTriggerCount: 0,
    modifiedAt: Date.parse("2026-10-01T00:00:00Z"),
  };
  const run = {
    id: "run-1",
    flowName: flow.name,
    flowPath,
    status: "completed",
    parentRunId: null,
    callerStep: null,
    depth: 0,
    currentStep: null,
    activeDispatchId: null,
    currentAttempt: 1,
    inputs: {},
    steps: {},
    waitState: null,
    triggeredBy: { kind: "manual", ref: "flow-page-run" },
    agentId: "main",
    sessionId: "s",
    workspaceId,
    projectId: "p",
    mode: "live",
    shape: "state-machine",
    startedAt: "2026-10-13T08:00:00Z",
    updatedAt: "2026-10-13T08:01:00Z",
    completedAt: "2026-10-13T08:01:00Z",
    eventCount: 2,
    errorCount: 0,
    retryCount: 0,
  };
  return { flow, run, workspaceRoot };
}

async function openFromRunPage(): Promise<string> {
  clearWorkspaceRootCache(gateway);
  render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={["/manage/flows/run-1"]}>
        <Routes>
          <Route path="/manage/flows/:runId" element={<FlowRunDetail />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
  await screen.findByRole("region", { name: "Run summary" });
  fireEvent.click(screen.getByRole("button", { name: "Edit flow" }));
  const probe = await screen.findByTestId("location");
  const dest = probe.textContent ?? "";
  cleanup();
  return dest;
}

async function openFromFlowDetail(workspaceId: string): Promise<string> {
  clearWorkspaceRootCache(gateway);
  render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={[`/manage/flows/flow/${encodeURIComponent(workspaceId)}/Room%20capacity%20check`]}>
        <Routes>
          <Route path="/manage/flows/flow/:workspaceId/:flowName" element={<FlowDetail />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const probe = await screen.findByTestId("location");
  const dest = probe.textContent ?? "";
  cleanup();
  return dest;
}

async function openFromFlowLibrary(): Promise<string> {
  clearWorkspaceRootCache(gateway);
  render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={["/manage/flows"]}>
        <Routes>
          <Route path="/manage/flows" element={<FlowLibraryTable />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Edit Room capacity check" }));
  const probe = await screen.findByTestId("location");
  const dest = probe.textContent ?? "";
  cleanup();
  return dest;
}

beforeEach(() => {
  clearWorkspaceRootCache(gateway);
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "flow.runs.get") return { ok: true, payload: { run: state.run } };
    if (method === "flow.runs.events") return { ok: true, payload: { events: [] } };
    if (method === "flow.runtime.asks.list") return { ok: true, payload: { asks: [] } };
    if (method === "workspace.get" && state.workspaceLocalPath) {
      return { ok: true, payload: { workspace: { id: state.flow?.workspaceId, localPath: state.workspaceLocalPath } } };
    }
    return { ok: false };
  });
});

afterEach(() => {
  cleanup();
});

describe("One flow, one editing chat across every Flows surface", () => {
  it.each([
    [
      "custom workspace outside /workspaces/ under flows/",
      "ws-custom",
      "/srv/team/harbour",
      "/srv/team/harbour/flows/room-capacity-check/FLOW.md",
      "flows/room-capacity-check/FLOW.md",
      "/chat/agent/main/aa/flow-edit-ws-custom-flows-room-capacity-check-flow-md",
    ],
    [
      "custom workspace outside /workspaces/ with non-flows/ layout",
      "ws-custom",
      "/srv/team/harbour",
      "/srv/team/harbour/custom-workflows/room-capacity-check.md",
      "custom-workflows/room-capacity-check.md",
      "/chat/agent/main/aa/flow-edit-ws-custom-custom-workflows-room-capacity-check-md",
    ],
    [
      "project workspace under workspaces/projects/<uuid>/",
      "ws-proj",
      "/home/u/workspaces/projects/a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c",
      "/home/u/workspaces/projects/a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c/flows/room-capacity-check/FLOW.md",
      "flows/room-capacity-check/FLOW.md",
      "/chat/agent/main/aa/flow-edit-ws-proj-flows-room-capacity-check-flow-md",
    ],
  ])("opens the same editing chat key from FlowRunDetail, FlowDetail, and FlowLibraryTable (%s)", async (
    _label,
    workspaceId,
    workspaceRoot,
    flowPath,
    expectedRel,
    expectedPathname,
  ) => {
    const fixture = makeFixture(workspaceId, workspaceRoot, flowPath);
    state.flow = fixture.flow;
    state.run = fixture.run;
    state.workspaceLocalPath = fixture.workspaceRoot;

    const fromRun = await openFromRunPage();
    const fromDetail = await openFromFlowDetail(workspaceId);
    const fromLibrary = await openFromFlowLibrary();

    await waitFor(() => expect(fromRun).toBe(fromDetail));
    expect(fromLibrary).toBe(fromDetail);
    const parsed = new URL(fromDetail, "https://x");
    expect(parsed.pathname).toBe(expectedPathname);
    expect(parsed.searchParams.get("flowEdit")).toBe(expectedRel);
  });
});
