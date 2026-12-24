/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  asks: [] as unknown[],
  request: vi.fn(),
}));

vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ resetChat: vi.fn() }) }));
vi.mock("@/contexts/PageSubtitleContext", () => ({ usePageSubtitle: vi.fn() }));
vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({ subscribe: () => () => undefined }),
}));
vi.mock("@/components/flowdown/useFlowdownFile", () => ({
  useFlowdownFile: () => ({ flowGraph: null, loading: false, error: null }),
}));
vi.mock("@/components/flowdown/FlowCanvas", () => ({ FlowCanvas: () => <div>canvas</div> }));

import { GatewayContext } from "@/gateway/store";
import FlowRunDetail from "@/pages/FlowRunDetail";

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
  return <output data-testid="location">{location.pathname}</output>;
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
  state.run = baseRun();
  state.asks = [];
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "flow.runs.get") return { ok: true, payload: { run: state.run } };
    if (method === "flow.runs.events") return { ok: true, payload: { events: [] } };
    if (method === "flow.runtime.asks.list") return { ok: true, payload: { asks: state.asks } };
    if (method === "flow.runs.stop") return { ok: true, payload: { run: state.run } };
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
});
