/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  asks: [] as unknown[],
  workspaceLocalPath: null as string | null,
  workspaceGetHandler: null as (() => Promise<unknown>) | null,
  flowFileCalls: [] as Array<[string, string]>,
  eventListeners: new Set<(ev: { type: string; runId?: string }) => void>(),
  request: vi.fn(),
}));

vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ resetChat: vi.fn() }) }));
vi.mock("@/contexts/PageSubtitleContext", () => ({ usePageSubtitle: vi.fn() }));
vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({
    subscribe: (handler: (ev: { type: string; runId?: string }) => void) => {
      state.eventListeners.add(handler);
      return () => {
        state.eventListeners.delete(handler);
      };
    },
  }),
}));
vi.mock("@/components/flowdown/useFlowdownFile", () => ({
  useFlowdownFile: (workspaceId: string, path: string) => {
    if (workspaceId || path) state.flowFileCalls.push([workspaceId, path]);
    return { flowGraph: null, loading: false, error: null };
  },
}));
vi.mock("@/components/flowdown/FlowCanvas", () => ({ FlowCanvas: () => <div>canvas</div> }));

import { GatewayContext } from "@/gateway/store";
import FlowRunDetail from "@/pages/FlowRunDetail";
import { clearWorkspaceRootCache } from "@/pages/flows/workspace-root-cache";

function baseRun(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    flowName: "Refund check",
    flowPath: "/home/u/workspaces/ws-a/flows/refund-check/FLOW.md",
    status: "running",
    parentRunId: null,
    callerStep: null,
    depth: 0,
    currentStep: "Ask for approval",
    activeDispatchId: null,
    currentAttempt: 1,
    inputs: { orderId: "A1" },
    steps: { "Ask for approval": { name: "Ask for approval", status: "running", attempts: 1 } },
    waitState: null,
    triggeredBy: { kind: "manual", ref: "flow-page-run" },
    agentId: "main",
    sessionId: "s",
    workspaceId: "ws-a",
    projectId: "p",
    mode: "live",
    shape: "state-machine",
    runCode: "FL2483",
    startedAt: new Date(Date.now() - 90_000).toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: null,
    eventCount: 2,
    errorCount: 0,
    retryCount: 0,
    ...overrides,
  };
}

const gateway = { status: "connected", request: state.request };

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function renderPage() {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter initialEntries={["/manage/flows/run-1"]}>
        <Routes>
          <Route path="/manage/flows/:runId" element={<FlowRunDetail />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

beforeEach(() => {
  clearWorkspaceRootCache(gateway);
  state.run = baseRun();
  state.asks = [];
  state.workspaceLocalPath = null;
  state.workspaceGetHandler = null;
  state.flowFileCalls = [];
  state.eventListeners.clear();
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "flow.runs.get") return { ok: true, payload: { run: state.run } };
    if (method === "flow.runs.events") return { ok: true, payload: { events: [] } };
    if (method === "flow.runtime.asks.list") return { ok: true, payload: { asks: state.asks } };
    if (method === "flow.runs.stop") return { ok: true, payload: { run: state.run } };
    if (method === "workspace.get") {
      if (state.workspaceGetHandler) return state.workspaceGetHandler();
      if (state.workspaceLocalPath) {
        return { ok: true, payload: { workspace: { id: state.run?.workspaceId, localPath: state.workspaceLocalPath } } };
      }
    }
    return { ok: false };
  });
});

describe("A flow run's page", () => {
  it("leads with a summary and goes back to the flow's own page", async () => {
    renderPage();
    const summary = await screen.findByRole("region", { name: "Run summary" });
    expect(within(summary).getByText("Started by hand")).toBeInTheDocument();
    expect(within(summary).getAllByText("Ask for approval").length).toBeGreaterThan(0);
    expect(summary.querySelector("[data-busy-dot]")).not.toBeNull();
    expect(summary.querySelector(".indeterminate-bar")).toBeNull();
    expect(within(summary).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByText("FL2483")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Refund check" })).toHaveAttribute("href", "/manage/flows/flow/ws-a/Refund%20check");
    fireEvent.click(screen.getByRole("button", { name: "Back to Refund check" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/manage/flows/flow/ws-a/Refund%20check");
  });

  it("says what a run is waiting for", async () => {
    state.asks = [{ correlationId: "c", kind: "human", ownerRunId: "run-1", goal: "Approve a refund of £40?", status: "open", createdAt: "2026-10-13T08:00:00Z" }];
    renderPage();
    expect(await screen.findByText(/Approve a refund of £40\?/, { selector: "div" })).toBeInTheDocument();
    expect(screen.getAllByText("Waiting for a reply").length).toBeGreaterThan(0);
    const summary = screen.getByRole("region", { name: "Run summary" });
    expect(summary.querySelector("[data-busy-dot]")).toBeNull();
    expect(within(summary).getByRole("progressbar", { name: "Refund check progress" })).toBeInTheDocument();
    expect(state.request).toHaveBeenCalledWith("flow.runtime.asks.list", { ownerRunId: "run-1", limit: 20 });
  });

  it("cancels a live run only after asking", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel run" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("cannot be undone");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel run" }));
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("flow.runs.stop", expect.objectContaining({ runId: "run-1" })));
  });

  it("says why a finished run failed, with no cancel", async () => {
    state.run = baseRun({ status: "failed", completedAt: new Date().toISOString(), terminalReason: "Policy file missing" });
    renderPage();
    expect(await screen.findByText("Why it failed")).toBeInTheDocument();
    expect(screen.getAllByText("Policy file missing").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Cancel run" })).not.toBeInTheDocument();
  });

  it("loads a project workspace flow diagram and editor link without the project id in the relative path", async () => {
    const projectUuid = "a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c";
    state.run = baseRun({
      workspaceId: "ws-proj",
      flowName: "Room capacity check",
      flowPath: `/home/u/workspaces/projects/${projectUuid}/flows/room-capacity-check/FLOW.md`,
    });
    renderPage();
    await screen.findByRole("region", { name: "Run summary" });
    await waitFor(() =>
      expect(state.flowFileCalls).toContainEqual(["ws-proj", "flows/room-capacity-check/FLOW.md"]));

    fireEvent.click(screen.getByRole("button", { name: "Edit flow" }));
    const dest = screen.getByTestId("location").textContent ?? "";
    expect(dest).toMatch(/^\/chat\/agent\/main\/aa\/flow-edit-ws-proj-flows-room-capacity-check-flow-md\?/);
    expect(new URL(dest, "https://x").searchParams.get("flowEdit")).toBe("flows/room-capacity-check/FLOW.md");
  });

  it("uses workspace.get localPath when available for a workspace outside workspaces/", async () => {
    state.workspaceLocalPath = "/srv/custom-team-dir";
    state.run = baseRun({
      workspaceId: "ws-custom",
      flowName: "Room capacity check",
      flowPath: "/srv/custom-team-dir/custom-workflows/room-capacity-check.md",
    });
    renderPage();
    await screen.findByRole("region", { name: "Run summary" });
    await waitFor(() =>
      expect(state.flowFileCalls).toContainEqual(["ws-custom", "custom-workflows/room-capacity-check.md"]));
    expect(state.request).toHaveBeenCalledWith("workspace.get", { id: "ws-custom" });

    fireEvent.click(screen.getByRole("button", { name: "Edit flow" }));
    await waitFor(() => {
      const dest = screen.getByTestId("location").textContent ?? "";
      expect(new URL(dest, "https://x").searchParams.get("flowEdit")).toBe("custom-workflows/room-capacity-check.md");
    });
  });

  it("asks workspace.get once per workspace id across live flow.run.updated events", async () => {
    const projectUuid = "a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c";
    state.workspaceLocalPath = `/home/u/workspaces/projects/${projectUuid}`;
    state.run = baseRun({
      workspaceId: "ws-proj",
      flowName: "Room capacity check",
      flowPath: `/home/u/workspaces/projects/${projectUuid}/flows/room-capacity-check/FLOW.md`,
    });
    renderPage();
    await screen.findByRole("region", { name: "Run summary" });
    await waitFor(() =>
      expect(state.flowFileCalls).toContainEqual(["ws-proj", "flows/room-capacity-check/FLOW.md"]));

    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        for (const listener of state.eventListeners) {
          listener({ type: "flow.run.updated", runId: "run-1" });
        }
        await Promise.resolve();
      });
    }

    await waitFor(() => {
      const runGetCalls = state.request.mock.calls.filter(([method]) => method === "flow.runs.get");
      expect(runGetCalls.length).toBeGreaterThanOrEqual(4);
    });
    const workspaceGetCalls = state.request.mock.calls.filter(([method]) => method === "workspace.get");
    expect(workspaceGetCalls).toEqual([["workspace.get", { id: "ws-proj" }]]);
  });

  it("shows the run immediately without waiting for workspace.get and does not load the wrong diagram path in between", async () => {
    let resolveWorkspace!: (value: unknown) => void;
    state.workspaceGetHandler = () => new Promise((resolve) => {
      resolveWorkspace = resolve;
    });
    state.run = baseRun({
      workspaceId: "ws-custom",
      flowName: "Room capacity check",
      flowPath: "/srv/custom-team-dir/custom-workflows/room-capacity-check.md",
    });

    renderPage();
    // Run summary renders while workspace.get is still unresolved.
    const summary = await screen.findByRole("region", { name: "Run summary" });
    expect(within(summary).getByText("Started by hand")).toBeInTheDocument();
    expect(screen.getByText("Loading flow…")).toBeInTheDocument();
    // Diagram has not tried to load an unstripped or wrong path while waiting.
    expect(state.flowFileCalls).toEqual([]);

    await act(async () => {
      resolveWorkspace({
        ok: true,
        payload: { workspace: { id: "ws-custom", localPath: "/srv/custom-team-dir" } },
      });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(state.flowFileCalls).toEqual([["ws-custom", "custom-workflows/room-capacity-check.md"]]));
  });

  it("does not cache a failed workspace.get answer and asks again on the next opening", async () => {
    let attempt = 0;
    state.workspaceGetHandler = () => {
      attempt += 1;
      if (attempt === 1) return Promise.resolve({ ok: false, error: { message: "temporary outage" } });
      if (attempt === 2) return Promise.reject(new Error("connection dropped"));
      return Promise.resolve({
        ok: true,
        payload: { workspace: { id: "ws-custom", localPath: "/srv/custom-team-dir" } },
      });
    };
    state.run = baseRun({
      workspaceId: "ws-custom",
      flowName: "Room capacity check",
      flowPath: "/srv/custom-team-dir/custom-workflows/room-capacity-check.md",
    });

    // Opening 1: non-ok answer — the page still renders the run and moves past loading without a root.
    const first = renderPage();
    await screen.findByRole("region", { name: "Run summary" });
    await waitFor(() =>
      expect(state.flowFileCalls).toContainEqual(["ws-custom", "/srv/custom-team-dir/custom-workflows/room-capacity-check.md"]));
    expect(screen.queryByText("Loading flow…")).not.toBeInTheDocument();
    first.unmount();

    // Opening 2: rejected call — asks again, still carries on without caching the failure.
    state.flowFileCalls = [];
    const second = renderPage();
    await screen.findByRole("region", { name: "Run summary" });
    await waitFor(() =>
      expect(state.flowFileCalls).toContainEqual(["ws-custom", "/srv/custom-team-dir/custom-workflows/room-capacity-check.md"]));
    expect(screen.queryByText("Loading flow…")).not.toBeInTheDocument();
    second.unmount();

    // Opening 3: real ok answer — asks again, resolves the workspace-relative path, and caches it.
    state.flowFileCalls = [];
    const third = renderPage();
    await screen.findByRole("region", { name: "Run summary" });
    await waitFor(() =>
      expect(state.flowFileCalls).toContainEqual(["ws-custom", "custom-workflows/room-capacity-check.md"]));
    expect(state.flowFileCalls.some(([, p]) => p.startsWith("/srv/"))).toBe(false);
    third.unmount();

    // Opening 4: reuses the cached real answer without another workspace.get call.
    state.flowFileCalls = [];
    const fourth = renderPage();
    await screen.findByRole("region", { name: "Run summary" });
    await waitFor(() =>
      expect(state.flowFileCalls).toContainEqual(["ws-custom", "custom-workflows/room-capacity-check.md"]));
    expect(state.flowFileCalls.some(([, p]) => p.startsWith("/srv/"))).toBe(false);
    fourth.unmount();

    const workspaceGetCalls = state.request.mock.calls.filter(([method]) => method === "workspace.get");
    expect(workspaceGetCalls).toHaveLength(3);
  });
});
