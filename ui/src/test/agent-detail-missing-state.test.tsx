/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  monitor: {
    data: null as { defaultId: string; mainKey: string; agents: never[] } | null,
    loading: false,
    error: null as string | null,
  },
  toolsTab: vi.fn(() => null),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => state.monitor,
}));

vi.mock("@/components/agent-tools/AgentToolsTab", () => ({
  AgentToolsTab: state.toolsTab,
}));

vi.mock("@/components/PageShell", () => ({
  default: ({ children }: { children: ReactNode }) => createElement("main", null, children),
}));

import AgentDetail from "@/pages/AgentDetail";

function LocationProbe() {
  return <div data-testid="location">{useLocation().pathname}</div>;
}

function renderRoute() {
  return render(
    <MemoryRouter initialEntries={["/agents/deleted-agent/advanced/tools"]}>
      <LocationProbe />
      <Routes>
        <Route path="/agents/:name/*" element={<AgentDetail />} />
        <Route path="/agents" element={<div>Agents list</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("Agent Detail registration gate", () => {
  beforeEach(() => {
    state.monitor.data = null;
    state.monitor.loading = false;
    state.monitor.error = null;
    state.toolsTab.mockClear();
  });

  it("renders a terminal missing-agent state without mounting advanced tools", () => {
    state.monitor.data = { defaultId: "main", mainKey: "agent:main:main", agents: [] };

    renderRoute();

    expect(screen.getByRole("heading", { name: "Agent not found" })).toBeInTheDocument();
    expect(screen.getByText("This agent does not exist or has been deleted.")).toBeInTheDocument();
    expect(state.toolsTab).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Back to agents" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/agents");
  });

  it("keeps the route in a loading state until the canonical roster resolves", () => {
    state.monitor.loading = true;

    renderRoute();

    expect(screen.getByRole("status")).toHaveTextContent("Loading agent...");
    expect(screen.queryByRole("heading", { name: "Agent not found" })).not.toBeInTheDocument();
    expect(state.toolsTab).not.toHaveBeenCalled();
  });

  it("shows a roster failure instead of treating it as a missing agent", () => {
    state.monitor.error = "gateway unavailable";

    renderRoute();

    expect(screen.getByRole("status")).toHaveTextContent(
      "Could not load this agent: gateway unavailable",
    );
    expect(screen.queryByRole("heading", { name: "Agent not found" })).not.toBeInTheDocument();
    expect(state.toolsTab).not.toHaveBeenCalled();
  });
});
