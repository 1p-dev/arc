/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enabled: true,
  gateway: { status: "connected", on: vi.fn(() => () => undefined) },
  membership: ["project-a"] as string[],
  bulk: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  refreshMonitor: vi.fn(),
}));

const projects = [
  { id: "00000000-0000-0000-0000-000000000000", name: "Default Project", description: null, createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
  { id: "project-a", name: "Alpha", description: "First project", createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
  { id: "project-b", name: "Beta", description: null, createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
];

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: state.enabled, projects }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: state.refreshMonitor } }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "00000000-0000-0000-0000-000000000000",
  DEFAULT_PROJECT_NAME: "Default Project",
  bulkProjectLinks: state.bulk,
  linkEntity: state.link,
  unlinkEntity: state.unlink,
}));

import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";

beforeEach(() => {
  state.enabled = true;
  state.membership = ["project-a"];
  state.bulk.mockReset().mockImplementation(async () => ({
    "agent-1": [...state.membership],
    "scheduled-1": [...state.membership],
  }));
  state.link.mockReset().mockImplementation(async (_gateway, projectId: string, entityType: string) => {
    state.membership = entityType === "job" || entityType === "scheduled_task"
      ? [projectId]
      : [...new Set([...state.membership, projectId])];
  });
  state.unlink.mockReset().mockImplementation(async (_gateway, projectId: string) => {
    state.membership = state.membership.filter((id) => id !== projectId);
    if (state.membership.length === 0) state.membership = ["00000000-0000-0000-0000-000000000000"];
  });
  state.refreshMonitor.mockReset().mockResolvedValue(undefined);
  state.gateway.on.mockClear();
});

describe("EntityProjectsTab", () => {
  it("adds and removes memberships and reflects Default Project fallback", async () => {
    render(<EntityProjectsTab entityType="agent" entityId="agent-1" entityLabel="this agent" />);
    const alpha = await screen.findByRole("checkbox", { name: "Alpha" });
    const beta = screen.getByRole("checkbox", { name: "Beta" });
    const defaultProject = screen.getByRole("checkbox", { name: "Default Project" });
    expect(alpha).toBeChecked();
    expect(beta).not.toBeChecked();
    expect(defaultProject).not.toBeChecked();

    fireEvent.click(beta);
    await waitFor(() => expect(state.link).toHaveBeenCalledWith(expect.anything(), "project-b", "agent", "agent-1"));
    await waitFor(() => expect(beta).toBeChecked());

    fireEvent.click(alpha);
    await waitFor(() => expect(state.unlink).toHaveBeenCalledWith(expect.anything(), "project-a", "agent", "agent-1"));
    await waitFor(() => expect(alpha).not.toBeChecked());

    fireEvent.click(beta);
    await waitFor(() => expect(defaultProject).toBeChecked());
    expect(defaultProject).toBeDisabled();
  });

  it("shows the capability fallback on older gateways", () => {
    state.enabled = false;
    render(<EntityProjectsTab entityType="workspace" entityId="workspace-1" entityLabel="this workspace" />);
    expect(screen.getByText("Projects are not available on this gateway.")).toBeInTheDocument();
    expect(state.bulk).not.toHaveBeenCalled();
  });

  it("rolls an optimistic change back when the server rejects it", async () => {
    state.link.mockRejectedValueOnce(new Error("not allowed"));
    render(<EntityProjectsTab entityType="agent" entityId="agent-1" entityLabel="this agent" />);
    const beta = await screen.findByRole("checkbox", { name: "Beta" });
    fireEvent.click(beta);
    await waitFor(() => expect(state.link).toHaveBeenCalledOnce());
    await waitFor(() => expect(beta).not.toBeChecked());
    expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeChecked();
  });

  it("moves scheduled tasks with a single project selector", async () => {
    render(<EntityProjectsTab entityType="scheduled_task" entityId="scheduled-1" entityLabel="this scheduled task" />);
    const alpha = await screen.findByRole("radio", { name: "Alpha" });
    const beta = screen.getByRole("radio", { name: "Beta" });
    expect(alpha).toBeChecked();
    expect(beta).not.toBeChecked();

    fireEvent.click(beta);
    await waitFor(() => expect(state.link).toHaveBeenCalledWith(
      expect.anything(),
      "project-b",
      "scheduled_task",
      "scheduled-1",
    ));
    await waitFor(() => expect(beta).toBeChecked());
    expect(alpha).not.toBeChecked();
    expect(state.unlink).not.toHaveBeenCalled();
  });
});
