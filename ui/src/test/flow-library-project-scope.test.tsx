/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    return {
      flows: [
      {
        name: "Alpha flow",
        description: "In the selected project",
        shape: "state-machine",
        path: "/workspaces/workspace-a/flows/alpha/FLOW.md",
        workspaceId: "workspace-a",
        workspaceName: "Workspace A",
        stepCount: 0,
        steps: [],
        triggers: [{
          subscriptionId: "trigger-alpha",
          type: "cron",
          state: "active",
          declaration: {},
          registeredAt: 1,
          fireCount: 0,
          nextFireAt: null,
        }],
        unregisteredTriggerCount: 0,
        modifiedAt: 1,
      },
      {
        name: "Beta flow",
        description: "In another project",
        shape: "state-machine",
        path: "/workspaces/workspace-b/flows/beta/FLOW.md",
        workspaceId: "workspace-b",
        workspaceName: "Workspace B",
        stepCount: 0,
        steps: [],
        triggers: [{
          subscriptionId: "trigger-beta",
          type: "cron",
          state: "active",
          declaration: {},
          registeredAt: 1,
          fireCount: 0,
          nextFireAt: null,
        }],
        unregisteredTriggerCount: 0,
        modifiedAt: 2,
      },
    ],
    loading: false,
    error: null,
      refresh: state.refresh,
    };
  },
  setTriggerState: state.setTriggerState,
  testFireTrigger: vi.fn(),
  killAllTriggers: state.killAllTriggers,
}));

vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, reconcileProjectEntities: vi.fn() };
});

import { GatewayContext } from "@/gateway/store";
import FlowLibraryTable from "@/pages/flows/FlowLibraryTable";

const gateway = {
  status: "disconnected",
  request: vi.fn(),
};

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter>{children}</MemoryRouter>
    </GatewayContext.Provider>
  );
}

beforeEach(() => {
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
});

describe("Flow library project scope", () => {
  it("defaults to the selected project and shows every flow when opted in", async () => {
    const { rerender } = render(
      <FlowLibraryTable onCountChange={state.onCountChange} />,
      { wrapper: Wrapper },
    );

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();
    await waitFor(() => expect(state.onCountChange).toHaveBeenLastCalledWith(1));

    state.allProjects = true;
    rerender(<FlowLibraryTable onCountChange={state.onCountChange} />);

    expect(screen.getByText("Alpha flow")).toBeInTheDocument();
    expect(screen.getByText("Beta flow")).toBeInTheDocument();
    await waitFor(() => expect(state.onCountChange).toHaveBeenLastCalledWith(2));
  });

  it("disables only active triggers in the selected project", async () => {
    render(<FlowLibraryTable />, { wrapper: Wrapper });

    fireEvent.click(screen.getByRole("button", { name: "Disable all" }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Triggers in other projects stay active.", { exact: false }))
      .toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable all" }));

    await waitFor(() => expect(state.setTriggerState).toHaveBeenCalledWith(
      expect.anything(),
      "trigger-alpha",
      "disabled",
    ));
    expect(state.setTriggerState).toHaveBeenCalledTimes(1);
    expect(state.setTriggerState).not.toHaveBeenCalledWith(
      expect.anything(),
      "trigger-beta",
      expect.anything(),
    );
    expect(state.killAllTriggers).not.toHaveBeenCalled();
  });

  it("retains the global trigger kill in all-project scope", async () => {
    state.allProjects = true;
    render(<FlowLibraryTable />, { wrapper: Wrapper });

    fireEvent.click(screen.getByRole("button", { name: "Disable all" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole(
      "button",
      { name: "Disable all" },
    ));

    await waitFor(() => expect(state.killAllTriggers).toHaveBeenCalledTimes(1));
    expect(state.setTriggerState).not.toHaveBeenCalled();
  });

  it("does not mount flow reads while project scope is unresolved", () => {
    state.scopeReady = false;

    render(<FlowLibraryTable />, { wrapper: Wrapper });

    expect(screen.getByRole("status")).toHaveTextContent("Loading project scope");
    expect(state.flowHookCalls).toBe(0);
    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
  });

  it("keeps Projects-disabled flow actions in the legacy global mode", async () => {
    state.projectsEnabled = false;
    state.allProjects = true;

    render(<FlowLibraryTable />, { wrapper: Wrapper });

    fireEvent.click(screen.getByRole("button", { name: "Disable all" }));
    expect(within(screen.getByRole("alertdialog")).getByRole(
      "heading",
      { name: "Disable all triggers?" },
    )).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole(
      "button",
      { name: "Disable all" },
    ));
    await waitFor(() => expect(state.killAllTriggers).toHaveBeenCalledTimes(1));
  });

  it("fails closed while selected-project membership is loading or unavailable", () => {
    state.membership = null;
    state.membershipReady = false;
    const { rerender } = render(<FlowLibraryTable />, { wrapper: Wrapper });

    expect(screen.getByRole("status")).toHaveTextContent("Loading flows for this project");
    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run latest accepted build" }))
      .not.toBeInTheDocument();

    const disableAll = screen.getByRole("button", { name: "Disable all" });
    expect(disableAll).toBeDisabled();
    fireEvent.click(disableAll);
    expect(state.setTriggerState).not.toHaveBeenCalled();
    expect(state.killAllTriggers).not.toHaveBeenCalled();

    state.membershipReady = true;
    rerender(<FlowLibraryTable />);

    expect(screen.getByRole("status")).toHaveTextContent("Project membership is unavailable");
    expect(screen.queryByText("Alpha flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Beta flow")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disable all" })).toBeDisabled();
    expect(state.setTriggerState).not.toHaveBeenCalled();
    expect(state.killAllTriggers).not.toHaveBeenCalled();
  });
});
