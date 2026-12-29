/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowSummary } from "@/hooks/useFlows";

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  flowHookCalls: 0,
  onCountChange: vi.fn(),
  refresh: vi.fn(),
  setTriggerState: vi.fn(),
  killAllTriggers: vi.fn(),
  membership: { "workspace-a::Alpha flow": ["project-a"] } as Record<string, string[]> | null,
  membershipReady: true,
  flows: [] as FlowSummary[],
  activity: { builds: [] as unknown[], runs: [] as unknown[], asks: [] as unknown[], buildsLoaded: true, buildsComplete: true },
  activityParams: null as Record<string, unknown> | null,
  request: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
      ? "project-a"
      : undefined,
  }),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: vi.fn() }),
}));

vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectLinks: () => state.membership,
  useProjectLinksState: () => ({
    membership: state.membership,
    ready: state.membershipReady,
  }),
  isEntityInProject: (
    membership: Record<string, string[]> | null,
    entityId: string,
    projectId: string,
  ) => membership === null || membership[entityId]?.includes(projectId) === true,
}));

vi.mock("@/hooks/useFlows", () => ({
  useFlows: () => {
    state.flowHookCalls += 1;
    return { flows: state.flows, loading: false, error: null, refresh: state.refresh };
  },
  setTriggerState: state.setTriggerState,
  testFireTrigger: vi.fn(),
  killAllTriggers: state.killAllTriggers,
}));

vi.mock("@/pages/flows/useFlowActivity", () => ({
  useFlowActivity: (params: Record<string, unknown>) => {
    state.activityParams = params;
    return { ...state.activity, runsTotal: state.activity.runs.length, loading: false, error: null, refresh: vi.fn() };
  },
}));

vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, reconcileProjectEntities: vi.fn(() => Promise.resolve()) };
});

import { GatewayContext } from "@/gateway/store";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";

function flowFixture(name: string, workspaceId: string, overrides: Partial<FlowSummary> = {}): FlowSummary {
  return {
    name,
    description: `About ${name}`,
    shape: "state-machine",
    path: `/home/u/workspaces/${workspaceId}/flows/${name.toLowerCase().replace(/ /g, "-")}/FLOW.md`,
    workspaceId,
    workspaceName: `Workspace ${workspaceId}`,
    stepCount: 0,
    steps: [],
    triggers: [{
      subscriptionId: `trigger-${name}`,
      type: "cron",
      state: "active",
      declaration: { schedule: "0 9 * * *" },
      registeredAt: 1,
      fireCount: 0,
      nextFireAt: null,
    }],
    unregisteredTriggerCount: 0,
    modifiedAt: 1,
    ...overrides,
  };
}

function build(flowName: string, workspaceId: string, extra: Record<string, unknown> = {}) {
  return {
    id: `build-${flowName}`,
    workspaceId,
    flowName,
    flowPath: "/x/FLOW.md",
    sourceHash: null,
    status: "built",
    createdAt: "2026-10-01T00:00:00Z",
    ...extra,
  };
}

const gateway = { status: "disconnected", request: state.request };

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

function renderList(path = "/manage/flows", props: { onCountChange?: (n: number) => void } = {}) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<><FlowLibraryTable {...props} /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

async function openListMenu() {
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Flow list actions" }), { button: 0, ctrlKey: false });
    await Promise.resolve();
  });
  return screen.findByRole("menu");
}

async function disableAllFromMenu() {
  const menu = await openListMenu();
  fireEvent.click(within(menu).getByRole("menuitem", { name: /Disable all triggers/ }));
  return screen.getByRole("alertdialog");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  // jsdom has no PointerEvent, so Radix menus would never see a left button.
  vi.stubGlobal("PointerEvent", MouseEvent);
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.flowHookCalls = 0;
  state.onCountChange.mockReset();
  state.refresh.mockReset();
  state.setTriggerState.mockReset().mockResolvedValue({ ok: true });
  state.killAllTriggers.mockReset().mockResolvedValue({ ok: true, disabled: 2 });
  state.membership = { "workspace-a::Alpha flow": ["project-a"] };
  state.membershipReady = true;
  state.flows = [flowFixture("Alpha flow", "workspace-a"), flowFixture("Beta flow", "workspace-b", { modifiedAt: 2 })];
  state.activity = {
    builds: [build("Alpha flow", "workspace-a"), build("Beta flow", "workspace-b")],
    runs: [],
    asks: [],
    buildsLoaded: true,
    buildsComplete: true,
  };
  state.activityParams = null;
  state.request.mockReset();
});

describe("Flow library project scope", () => {
  it("defaults to the selected project and shows every flow when opted in", async () => {
    const { rerender } = renderList("/manage/flows", { onCountChange: state.onCountChange });

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();
    await waitFor(() => expect(state.onCountChange).toHaveBeenLastCalledWith(1));
    expect(state.activityParams).toMatchObject({ projectId: "project-a" });

    state.allProjects = true;
    rerender(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter><FlowLibraryTable onCountChange={state.onCountChange} /></MemoryRouter>
      </GatewayContext.Provider>,
    );

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.getByText("Beta flow")).toBeInTheDocument();
    await waitFor(() => expect(state.onCountChange).toHaveBeenLastCalledWith(2));
  });

  it("disables only active triggers in the selected project", async () => {
    renderList();

    const dialog = await disableAllFromMenu();
    expect(within(dialog).getByText("Triggers in other projects stay active.", { exact: false })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(state.setTriggerState).toHaveBeenCalledWith(expect.anything(), "trigger-Alpha flow", "disabled"));
    expect(state.setTriggerState).toHaveBeenCalledTimes(1);
    expect(state.killAllTriggers).not.toHaveBeenCalled();
  });

  it("retains the global trigger kill in all-project scope", async () => {
    state.allProjects = true;
    renderList();

    const dialog = await disableAllFromMenu();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(state.killAllTriggers).toHaveBeenCalledTimes(1));
    expect(state.setTriggerState).not.toHaveBeenCalled();
  });

  it("does not mount flow reads while project scope is unresolved", () => {
    state.scopeReady = false;

    renderList();

    expect(screen.getByRole("status")).toHaveTextContent("Loading project scope");
    expect(state.flowHookCalls).toBe(0);
    expect(state.activityParams).toBeNull();
    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
  });

  it("keeps Projects-disabled flow actions in the legacy global mode", async () => {
    state.projectsEnabled = false;
    state.allProjects = true;

    renderList();

    const dialog = await disableAllFromMenu();
    expect(within(dialog).getByRole("heading", { name: "Disable all triggers?" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable all" }));
    await waitFor(() => expect(state.killAllTriggers).toHaveBeenCalledTimes(1));
  });

  it("fails closed while selected-project membership is loading or unavailable", async () => {
    state.membership = null;
    state.membershipReady = false;
    renderList();

    expect(screen.getByRole("status")).toHaveTextContent("Loading flows for this project");
    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Run / })).not.toBeInTheDocument();

    const menu = await openListMenu();
    const item = within(menu).getByRole("menuitem", { name: /Disable all triggers/ });
    expect(item).toHaveAttribute("data-disabled");
    fireEvent.click(item);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(state.setTriggerState).not.toHaveBeenCalled();
    expect(state.killAllTriggers).not.toHaveBeenCalled();
  });
});

describe("Flow list", () => {
  beforeEach(() => {
    state.allProjects = true;
  });

  it("groups flows by what needs the operator, with counts on each group", () => {
    state.flows = [
      flowFixture("Alpha flow", "workspace-a"),
      flowFixture("Failing flow", "workspace-a"),
      flowFixture("Unbuilt flow", "workspace-a"),
      flowFixture("Quiet flow", "workspace-a", {
        triggers: [{ ...flowFixture("x", "w").triggers[0], subscriptionId: "t-quiet", state: "disabled" }],
      }),
    ];
    state.activity = {
      builds: [build("Alpha flow", "workspace-a"), build("Failing flow", "workspace-a"), build("Quiet flow", "workspace-a")],
      runs: [{
        id: "run-f",
        flowName: "Failing flow",
        flowPath: "/x",
        workspaceId: "workspace-a",
        status: "failed",
        startedAt: "2026-10-13T08:00:00Z",
        completedAt: "2026-10-13T08:01:00Z",
        terminalReason: "The mail server refused the login",
        triggeredBy: { kind: "cron", ref: "x" },
        steps: {},
      }],
      asks: [],
      buildsLoaded: true,
      buildsComplete: true,
    };
    renderList();

    const list = screen.getByRole("list", { name: "Flows" });
    const text = list.textContent ?? "";
    expect(text.indexOf("Needs attention")).toBeLessThan(text.indexOf("Ready"));
    expect(text.indexOf("Ready")).toBeLessThan(text.indexOf("Not accepted yet"));
    expect(text.lastIndexOf("Not accepted yet")).toBeLessThan(text.lastIndexOf("Off"));
    expect(screen.getByText("1 failing")).toBeInTheDocument();
    const failing = screen.getByText("Failing flow").closest("li")!;
    expect(within(failing).getByText("The mail server refused the login")).toBeInTheDocument();
    expect(within(failing).getByRole("img", { name: "Last run failed" })).toBeInTheDocument();
    const unbuilt = screen.getByText("Unbuilt flow").closest("li")!;
    expect(within(unbuilt).getByRole("img", { name: "Not accepted yet" })).toBeInTheDocument();
    expect(within(unbuilt).getByRole("button", { name: "Run Unbuilt flow" })).toBeDisabled();
    const quiet = screen.getByText("Quiet flow").closest("li")!;
    expect(within(quiet).getByText("Off")).toBeInTheDocument();
    // What starts it, in words.
    expect(within(screen.getByText("Alpha flow").closest("li")!).getByText("Every day at 09:00")).toBeInTheDocument();
  });

  it("does not call a flow unaccepted when the builds read was cut short", () => {
    state.flows = [flowFixture("Alpha flow", "workspace-a")];
    state.activity = { builds: [], runs: [], asks: [], buildsLoaded: true, buildsComplete: false };
    renderList();
    expect(screen.queryByText("Not accepted yet")).not.toBeInTheDocument();
    expect(screen.getByText("Ready")).toBeInTheDocument();
  });

  it("opens a flow's own page from its row", () => {
    renderList();
    expect(screen.getByRole("link", { name: "Alpha flow" })).toHaveAttribute("href", "/manage/flows/flow/workspace-a/Alpha%20flow");
  });

  it("filters by status from the URL", () => {
    state.flows = [
      flowFixture("Alpha flow", "workspace-a"),
      flowFixture("Quiet flow", "workspace-a", {
        triggers: [{ ...flowFixture("x", "w").triggers[0], subscriptionId: "t-quiet", state: "disabled" }],
      }),
    ];
    state.activity = { builds: [build("Alpha flow", "workspace-a"), build("Quiet flow", "workspace-a")], runs: [], asks: [], buildsLoaded: true, buildsComplete: true };
    renderList("/manage/flows?status=off");
    expect(screen.getByText("Quiet flow")).toBeInTheDocument();
    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveTextContent("Off");
  });

  it("asks for an entry point's inputs before running, and runs a flow without one in one press", async () => {
    gateway.status = "connected";
    state.request.mockResolvedValue({ ok: true, payload: { run: { id: "run-new" } } });
    state.activity = {
      builds: [
        build("Alpha flow", "workspace-a", { entryPointInputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }),
        build("Beta flow", "workspace-b"),
      ],
      runs: [],
      asks: [],
      buildsLoaded: true,
      buildsComplete: true,
    };
    renderList();

    fireEvent.click(screen.getByRole("button", { name: "Run Alpha flow" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Run Alpha flow");
    expect(state.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("button", { name: "Run Beta flow" }));
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("flow.runs.start", expect.objectContaining({
      workspaceId: "workspace-b",
      flowName: "Beta flow",
      input: {},
      triggeredBy: { kind: "manual", ref: "flow-library-run" },
    })));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/manage/flows/run-new"));
    gateway.status = "disconnected";
  });

  it("shows a pulsing dot with no moving bar in the flow library when a flow is running", () => {
    state.flows = [flowFixture("Alpha flow", "workspace-a")];
    state.activity = {
      builds: [build("Alpha flow", "workspace-a")],
      runs: [
        {
          id: "run-live",
          flowName: "Alpha flow",
          flowPath: "/home/u/workspaces/workspace-a/flows/alpha-flow/FLOW.md",
          workspaceId: "workspace-a",
          status: "running",
          currentStep: "Write the thank-you note",
          startedAt: new Date(Date.now() - 30_000).toISOString(),
          completedAt: null,
        },
      ],
      asks: [],
      buildsLoaded: true,
      buildsComplete: true,
    };
    renderList();
    const row = screen.getByRole("link", { name: "Alpha flow" }).closest("li") as HTMLElement;
    expect(within(row).getByText("Running")).toBeInTheDocument();
    expect(within(row).getByText("Write the thank-you note")).toBeInTheDocument();
    expect(row.querySelector("[data-busy-dot]")).not.toBeNull();
    expect(row.querySelector(".indeterminate-bar")).toBeNull();
    expect(within(row).queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("treats a recreated flow with only a retired build as not accepted and disables Run", () => {
    state.flows = [
      flowFixture("Alpha flow", "workspace-a"),
      flowFixture("Beta flow", "workspace-b"),
    ];
    state.activity = {
      builds: [
        build("Alpha flow", "workspace-a", {
          retiredAt: "2026-10-03T00:00:00Z",
          entryPointInputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        }),
        build("Beta flow", "workspace-b", { id: "build-beta-retired", retiredAt: "2026-10-03T00:00:00Z" }),
        build("Beta flow", "workspace-b", { id: "build-beta-live", retiredAt: null }),
      ],
      runs: [],
      asks: [],
      buildsLoaded: true,
      buildsComplete: true,
    };
    renderList();

    expect(screen.getByText("Not accepted yet")).toBeInTheDocument();
    const alphaRow = screen.getByRole("link", { name: "Alpha flow" }).closest("li")!;
    expect(within(alphaRow).getByRole("img", { name: "Not accepted yet" })).toBeInTheDocument();
    expect(within(alphaRow).getByRole("button", { name: "Run Alpha flow" })).toBeDisabled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const betaRow = screen.getByRole("link", { name: "Beta flow" }).closest("li")!;
    expect(within(betaRow).getByRole("button", { name: "Run Beta flow" })).not.toBeDisabled();
  });
});
