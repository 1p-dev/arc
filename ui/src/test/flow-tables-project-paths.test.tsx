/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowSummary } from "@/hooks/useFlows";
import type { FlowProvider } from "@/hooks/useFlowProviders";

const PROJECT_UUID = "a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c";

const state = vi.hoisted(() => ({
  flows: [] as FlowSummary[],
  providers: [] as FlowProvider[],
  files: { downloadNamedWorkspaceFile: vi.fn(), uploadNamedWorkspaceFile: vi.fn() },
  gateway: { status: "connected" as const, request: vi.fn() },
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => state.files }));
vi.mock("@/hooks/useFlows", () => ({
  useFlows: () => ({ flows: state.flows, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock("@/hooks/useFlowProviders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useFlowProviders")>()),
  useFlowProviders: () => ({ providers: state.providers, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock("@/gateway/store", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return { GatewayContext: react.createContext(state.gateway) };
});

import FlowConfigsTable from "@/pages/flows/FlowConfigsTable";
import FlowProvidersTable from "@/pages/flows/FlowProvidersTable";

function makeFlow(name: string, workspaceId: string, path: string): FlowSummary {
  return {
    name,
    description: `${name} flow`,
    shape: "state-machine",
    path,
    workspaceId,
    workspaceName: workspaceId,
    stepCount: 1,
    steps: [],
    triggers: [],
    unregisteredTriggerCount: 0,
    modifiedAt: 1,
  };
}

function makeProvider(
  id: string,
  name: string,
  workspaceId: string,
  path: string,
  manifest: Record<string, unknown> = {},
): FlowProvider {
  return {
    id,
    workspaceId,
    name,
    description: `${name} provider`,
    path,
    kind: "poller",
    state: "active",
    manifestHash: "hash-1",
    manifest,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    approvedAt: null,
    approvedBy: null,
    lastError: null,
    managedBy: "compiled-artifact",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.flows = [
    makeFlow(
      "room-check",
      "ws-proj",
      `/home/u/workspaces/projects/${PROJECT_UUID}/flows/room-check/FLOW.md`,
    ),
    makeFlow(
      "daily-report",
      "ws-main",
      "/home/u/workspaces/main/flows/daily-report/FLOW.md",
    ),
    makeFlow(
      "ops-check",
      "ws-projects-named",
      "/home/u/workspaces/projects/flows/ops-check/FLOW.md",
    ),
    makeFlow(
      "win-sync",
      "ws-win",
      `C:\\Users\\alice\\.arc\\workspaces\\projects\\${PROJECT_UUID}\\flows\\win-sync\\FLOW.md`,
    ),
  ];
  state.providers = [
    makeProvider(
      "prov-proj",
      "inbox-poller",
      "ws-proj",
      `/home/u/workspaces/projects/${PROJECT_UUID}/trigger-providers/inbox-poller/PROVIDER.md`,
      { configPath: `/home/u/workspaces/projects/${PROJECT_UUID}/trigger-providers/inbox-poller/config.json` },
    ),
    makeProvider(
      "prov-named",
      "calendar-poller",
      "ws-projects-named",
      "/home/u/workspaces/projects/trigger-providers/calendar-poller/PROVIDER.md",
    ),
    makeProvider(
      "prov-win",
      "win-poller",
      "ws-win",
      `C:\\Users\\alice\\.arc\\workspaces\\projects\\${PROJECT_UUID}\\trigger-providers\\win-poller\\PROVIDER.md`,
    ),
    makeProvider(
      "prov-channel",
      "telegram-adapter",
      "*",
      "(channel-adapter: telegram/default)",
    ),
  ];
  state.gateway.request.mockResolvedValue({ ok: true, payload: { builds: [], events: [], runs: [] } });
  state.files.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa('{"version":1}') });
  state.files.uploadNamedWorkspaceFile.mockResolvedValue({});
});

describe("Flow tables strip project workspace roots consistently", () => {
  it("FlowConfigsTable builds workspace-relative bindings and provider config paths without the project id", async () => {
    render(
      <MemoryRouter>
        <FlowConfigsTable />
      </MemoryRouter>,
    );

    const projectRow = screen.getByText("room-check").closest("tr")!;
    expect(within(projectRow).getByText("flows/room-check/bindings.json")).toBeInTheDocument();
    expect(projectRow.textContent).not.toContain(PROJECT_UUID);

    const agentRow = screen.getByText("daily-report").closest("tr")!;
    expect(within(agentRow).getByText("flows/daily-report/bindings.json")).toBeInTheDocument();

    const namedProjectsRow = screen.getByText("ops-check").closest("tr")!;
    expect(within(namedProjectsRow).getByText("flows/ops-check/bindings.json")).toBeInTheDocument();

    const winRow = screen.getByText("win-sync").closest("tr")!;
    expect(within(winRow).getByText("flows/win-sync/bindings.json")).toBeInTheDocument();

    const providerRow = screen.getByText("inbox-poller").closest("tr")!;
    expect(within(providerRow).getByText("trigger-providers/inbox-poller/config.json")).toBeInTheDocument();

    fireEvent.click(within(projectRow).getByRole("button", { name: "Edit" }));
    await waitFor(() =>
      expect(state.files.downloadNamedWorkspaceFile).toHaveBeenCalledWith(
        "ws-proj",
        "flows/room-check/bindings.json",
      ));
    expect(await screen.findByRole("dialog")).toHaveTextContent("flows/room-check/bindings.json");
  });

  it("FlowProvidersTable displays workspace-relative manifest paths for project, named-projects, Windows, and channel providers", async () => {
    const { container } = render(
      <MemoryRouter>
        <FlowProvidersTable />
      </MemoryRouter>,
    );

    for (const name of ["inbox-poller", "calendar-poller", "win-poller", "telegram-adapter"]) {
      fireEvent.click(screen.getByText(name).closest("tr")!);
    }

    const projectLink = await screen.findByRole("link", { name: "trigger-providers/inbox-poller/PROVIDER.md" });
    expect(projectLink).toHaveAttribute("title", "trigger-providers/inbox-poller/PROVIDER.md");
    expect(screen.getByRole("link", { name: "trigger-providers/calendar-poller/PROVIDER.md" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "trigger-providers/win-poller/PROVIDER.md" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "(channel-adapter: telegram/default)" })).toBeInTheDocument();
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledTimes(8));
    expect(container.textContent).not.toContain(PROJECT_UUID);
  });
});
