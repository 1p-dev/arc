/** @vitest-environment jsdom */

import type { HTMLAttributes, ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowSummary } from "@/hooks/useFlows";

const state = vi.hoisted(() => ({
  flows: [] as FlowSummary[],
  flowsLoading: false,
  flowsParams: null as Record<string, unknown> | null,
  refreshFlows: vi.fn(),
  setTriggerState: vi.fn(),
  testFireTrigger: vi.fn(),
  deleteFlow: vi.fn(),
  activity: { builds: [] as unknown[], runs: [] as unknown[], asks: [] as unknown[], buildsLoaded: true },
  activityParams: null as Record<string, unknown> | null,
  runsTableProps: null as Record<string, unknown> | null,
  lint: null as unknown,
  capabilities: null as unknown,
  lintCapsCalls: [] as Array<[string, string]>,
  request: vi.fn(),
  resetChat: vi.fn(),
  projectsEnabled: true,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: state.projectsEnabled, ready: true, allProjects: false, scopeProjectId: "p" }),
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ resetChat: state.resetChat }) }));
vi.mock("@/contexts/PageSubtitleContext", () => ({ usePageSubtitle: vi.fn() }));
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
vi.mock("@/hooks/useFlows", () => ({
  useFlows: (params: Record<string, unknown>) => {
    state.flowsParams = params;
    return { flows: state.flows, loading: state.flowsLoading, error: null, refresh: state.refreshFlows };
  },
  setTriggerState: state.setTriggerState,
  testFireTrigger: state.testFireTrigger,
  deleteFlow: state.deleteFlow,
}));
vi.mock("@/pages/flows/useFlowActivity", () => ({
  useFlowActivity: (params: Record<string, unknown>) => {
    state.activityParams = params;
    return { ...state.activity, runsTotal: state.activity.runs.length, loading: false, error: null, refresh: vi.fn() };
  },
}));
vi.mock("@/pages/flows/FlowRunsTable", () => ({
  default: (props: Record<string, unknown>) => {
    state.runsTableProps = props;
    return <div>Runs of this flow</div>;
  },
}));
vi.mock("@/components/flowdown/useFlowdownLintAndCaps", () => ({
  useFlowdownLintAndCaps: (workspaceId: string, path: string) => {
    state.lintCapsCalls.push([workspaceId, path]);
    return { lint: state.lint, capabilities: state.capabilities, loading: false, error: null, refresh: vi.fn() };
  },
}));
vi.mock("@/components/projects/EntityProjectsTab", () => ({
  EntityProjectsTab: ({ entityId }: { entityId: string }) => <div>Projects of {entityId}</div>,
}));
vi.mock("@/monitors/hooks", () => ({ useAgentsMonitor: () => ({ data: { agents: [] } }) }));

import { GatewayContext } from "@/gateway/store";
import FlowDetail from "@/pages/FlowDetail";

const FLOW: FlowSummary = {
  name: "Refund check",
  description: "Checks refund requests against the policy",
  shape: "state-machine",
  path: "/home/u/workspaces/ws-a/flows/refund-check/FLOW.md",
  workspaceId: "ws-a",
  workspaceName: "Support",
  stepCount: 2,
  steps: [
    { name: "Read the request", runFlows: [], runSkills: [], runJobs: [], hasWait: false, hasAskOperator: false },
    { name: "Ask for approval", runFlows: ["Notify finance"], runSkills: [], runJobs: [], hasWait: false, hasAskOperator: true },
  ],
  triggers: [{
    subscriptionId: "sub-email",
    type: "event",
    state: "active",
    declaration: { eventType: "email.received" },
    registeredAt: 1,
    fireCount: 4,
    lastFiredAt: Date.parse("2026-10-13T07:00:00Z"),
    nextFireAt: null,
  }],
  unregisteredTriggerCount: 0,
  modifiedAt: Date.parse("2026-10-01T00:00:00Z"),
};

const BUILD = {
  id: "build-7",
  workspaceId: "ws-a",
  flowName: "Refund check",
  flowPath: FLOW.path,
  sourceHash: "abcdef1234567890",
  status: "built",
  createdAt: "2026-10-02T00:00:00Z",
  acceptedAt: "2026-10-02T00:05:00Z",
  acceptance: { status: "passed", runs: [{ runId: "smoke-1", caseName: "Approved refund", result: { ok: true, code: "approved" } }] },
  entryPointInputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
};

const gateway = { status: "connected", request: state.request };

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

function renderPage(path: string) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/manage/flows/flow/:workspaceId/:flowName" element={<><FlowDetail /><LocationProbe /></>} />
          <Route path="/manage/flows/flow/:workspaceId/:flowName/:tab" element={<><FlowDetail /><LocationProbe /></>} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

beforeEach(() => {
  state.flows = [FLOW];
  state.flowsLoading = false;
  state.refreshFlows.mockReset();
  state.setTriggerState.mockReset().mockResolvedValue({ ok: true });
  state.testFireTrigger.mockReset().mockResolvedValue({ ok: true });
  state.deleteFlow.mockReset().mockResolvedValue({ ok: true, warnings: [] });
  state.activity = { builds: [BUILD], runs: [], asks: [], buildsLoaded: true };
  state.runsTableProps = null;
  state.lint = null;
  state.capabilities = null;
  state.lintCapsCalls = [];
  state.request.mockReset().mockResolvedValue({ ok: true, payload: { run: { id: "run-9" } } });
  state.projectsEnabled = true;
});

describe("A flow's own page", () => {
  it("reads the flow from its workspace and the activity of that one flow", () => {
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    expect(state.flowsParams).toEqual({ workspaceId: "ws-a" });
    expect(state.activityParams).toMatchObject({ workspaceId: "ws-a", flowName: "Refund check" });
    expect(screen.getByRole("heading", { name: /Refund check/ })).toBeInTheDocument();
    expect(screen.getByText("Checks refund requests against the policy")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to Flows" })).toBeInTheDocument();
  });

  it("shows its triggers in words, and turns one off and test-fires it", async () => {
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    const triggers = screen.getByRole("heading", { name: "Triggers (1)" }).closest("section")!;
    expect(within(triggers).getByText("On email.received")).toBeInTheDocument();
    expect(within(triggers).getByRole("link", { name: "email.received" }))
      .toHaveAttribute("href", "/manage/flows/providers?ws=ws-a&provider=email.received");

    fireEvent.click(within(triggers).getByRole("switch", { name: "Turn trigger off" }));
    await waitFor(() => expect(state.setTriggerState).toHaveBeenCalledWith(expect.anything(), "sub-email", "disabled"));

    fireEvent.click(within(triggers).getByRole("button", { name: "Test fire" }));
    await waitFor(() => expect(state.testFireTrigger).toHaveBeenCalledWith(expect.anything(), "sub-email"));
  });

  it("shows the accepted build, its acceptance tests and the inputs a run asks for", () => {
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    const buildCard = screen.getByRole("heading", { name: "Build and acceptance" }).closest("section")!;
    expect(within(buildCard).getByText("build-7")).toBeInTheDocument();
    expect(within(buildCard).getByText("Approved refund")).toBeInTheDocument();
    expect(within(buildCard).getByRole("link", { name: "Test run" })).toHaveAttribute("href", "/manage/flows/smoke-1");
    expect(within(buildCard).getByText("orderId")).toBeInTheDocument();
  });

  it("says what needs the operator: a failed last run, with a way to it", () => {
    state.activity = {
      builds: [BUILD],
      runs: [{
        id: "run-bad",
        flowName: "Refund check",
        flowPath: FLOW.path,
        workspaceId: "ws-a",
        status: "failed",
        startedAt: "2026-10-13T08:00:00Z",
        completedAt: "2026-10-13T08:01:00Z",
        terminalReason: "Policy file missing",
        triggeredBy: { kind: "event", ref: "x" },
        steps: {},
        agentId: "main",
      }],
      asks: [],
      buildsLoaded: true,
    };
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    expect(screen.getByText("The last run failed")).toBeInTheDocument();
    expect(screen.getAllByText("Policy file missing").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Open the run" })).toHaveAttribute("href", "/manage/flows/run-bad");
  });

  it("says when it is not accepted, and Run asks for inputs only when the build declares them", async () => {
    state.activity = { builds: [], runs: [], asks: [], buildsLoaded: true };
    const { unmount } = renderPage("/manage/flows/flow/ws-a/Refund%20check");
    expect(screen.getAllByText("Not accepted yet").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
    unmount();

    state.activity = { builds: [BUILD], runs: [], asks: [], buildsLoaded: true };
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Run Refund check");
    expect(state.request).not.toHaveBeenCalled();
  });

  it("ignores a deleted flow's retired build when a new flow shares its name", () => {
    state.activity = {
      builds: [{ ...BUILD, retiredAt: "2026-10-03T00:00:00Z" }],
      runs: [],
      asks: [],
      buildsLoaded: true,
    };
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    expect(screen.getAllByText("Not accepted yet").length).toBeGreaterThan(0);
    expect(screen.getByText(/No accepted build yet\./)).toBeInTheDocument();
    expect(screen.queryByText("build-7")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps its tabs in the path, and hands its Runs tab this flow", () => {
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    fireEvent.click(screen.getByRole("button", { name: "Runs" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/manage/flows/flow/ws-a/Refund%20check/runs");
    expect(state.runsTableProps).toMatchObject({ flow: { workspaceId: "ws-a", name: "Refund check" } });
  });

  it("lists its steps, lint and requirements on Definition", () => {
    state.lint = {
      file: "x", flow: "Refund check", errors: 1, warnings: 0, result: "FAIL",
      pass1: { results: [{ rule: "W3", status: "error", message: "WAIT has no ON TIMEOUT", step: "Ask for approval", line: 12 }] },
      pass2: { results: [], skipped: true },
    };
    state.capabilities = {
      file: "x", flow: "Refund check", missing: 1, ready: false,
      declared: [{ id: "email", kind: "channel", name: "Email", description: "", available: false }],
      implicit: [],
    };
    renderPage("/manage/flows/flow/ws-a/Refund%20check/definition");
    expect(screen.getByText("WAIT has no ON TIMEOUT")).toBeInTheDocument();
    expect(screen.getByText("Requires: 1 missing")).toBeInTheDocument();
    expect(screen.getByText("Not available")).toBeInTheDocument();
    expect(screen.getByText("ASK OPERATOR")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "flow: Notify finance" }))
      .toHaveAttribute("href", "/manage/flows/flow/ws-a/Notify%20finance");
  });

  it("shows project membership on Projects, and hides that tab without projects", () => {
    const { unmount } = renderPage("/manage/flows/flow/ws-a/Refund%20check/projects");
    expect(screen.getByText("Projects of ws-a::Refund check")).toBeInTheDocument();
    // The tab brings its own heading and its own card, so the page wraps it in no second one.
    expect(screen.getByText("Projects of ws-a::Refund check").closest(".shadow-surface")).toBeNull();
    unmount();
    state.projectsEnabled = false;
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    expect(screen.queryByRole("button", { name: "Projects" })).not.toBeInTheDocument();
  });

  it("says plainly when the flow is gone, and sends an unknown tab to the overview", () => {
    state.flows = [];
    const { unmount } = renderPage("/manage/flows/flow/ws-a/Old%20flow");
    expect(screen.getByText("This flow is not here any more")).toBeInTheDocument();
    unmount();
    state.flows = [FLOW];
    renderPage("/manage/flows/flow/ws-a/Refund%20check/nonsense");
    expect(screen.getByTestId("location")).toHaveTextContent("/manage/flows/flow/ws-a/Refund%20check");
  });

  it("deletes the flow from its menu after a confirmation that names it, then goes back to the list", async () => {
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    await act(async () => {
      fireEvent.keyDown(screen.getAllByRole("button", { name: "Flow actions" })[0], { key: "Enter" });
      await Promise.resolve();
    });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Delete flow/ }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText('Delete "Refund check"?')).toBeInTheDocument();
    expect(dialog).toHaveTextContent("flows/refund-check");
    expect(dialog).toHaveTextContent("cannot be undone");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete flow" }));

    await waitFor(() => expect(state.deleteFlow).toHaveBeenCalledWith(gateway, expect.objectContaining({ workspaceId: "ws-a", name: "Refund check" })));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/flows$/));
  });

  it("will not delete a flow with a run in progress, even when the disabled item is clicked", async () => {
    state.activity = {
      builds: [BUILD],
      runs: [{ id: "run-live", workspaceId: "ws-a", flowName: "Refund check", status: "running", startedAt: new Date().toISOString(), completedAt: null }],
      asks: [],
      buildsLoaded: true,
    };
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    await act(async () => {
      fireEvent.keyDown(screen.getAllByRole("button", { name: "Flow actions" })[0], { key: "Enter" });
      await Promise.resolve();
    });
    const item = within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Delete flow/ });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent("Stop its runs first");
    fireEvent.click(item);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(state.deleteFlow).not.toHaveBeenCalled();
  });

  it("stays on the page and says why when the runtime refuses", async () => {
    state.deleteFlow.mockResolvedValue({ ok: false, error: '"Refund check" has a run in progress. Stop its runs first, then delete it.' });
    renderPage("/manage/flows/flow/ws-a/Refund%20check");
    await act(async () => {
      fireEvent.keyDown(screen.getAllByRole("button", { name: "Flow actions" })[0], { key: "Enter" });
      await Promise.resolve();
    });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Delete flow/ }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete flow" }));
    await waitFor(() => expect(state.deleteFlow).toHaveBeenCalled());
    expect(screen.getByTestId("location")).toHaveTextContent("/manage/flows/flow/ws-a/Refund%20check");
  });

  it("shows the workspace-relative path, Files link and lint path for a project workspace flow", () => {
    const projectUuid = "a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c";
    state.flows = [{
      ...FLOW,
      workspaceId: "ws-proj",
      workspaceName: "Operations",
      name: "Room check",
      path: `/home/u/workspaces/projects/${projectUuid}/flows/room-check/FLOW.md`,
    }];
    const { unmount } = renderPage("/manage/flows/flow/ws-proj/Room%20check");
    const metaLink = screen.getByRole("link", { name: "flows/room-check/FLOW.md" });
    expect(metaLink).toHaveAttribute("href", "/workspaces/ws-proj?path=flows%2Froom-check");
    expect(metaLink).toHaveAttribute("title", "flows/room-check/FLOW.md");
    unmount();

    renderPage("/manage/flows/flow/ws-proj/Room%20check/definition");
    const fileCard = screen.getByRole("heading", { name: "File" }).closest("section")!;
    expect(within(fileCard).getByText("flows/room-check/FLOW.md")).toBeInTheDocument();
    expect(within(fileCard).getByRole("link", { name: /Show in Files/ }))
      .toHaveAttribute("href", "/workspaces/ws-proj?path=flows%2Froom-check");
    expect(state.lintCapsCalls).toContainEqual(["ws-proj", "flows/room-check/FLOW.md"]);
  });
});
