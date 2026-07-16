/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enabled: true,
  gateway: { status: "connected", on: vi.fn(() => () => undefined) },
  membership: ["project-a"] as string[],
  bulk: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  refreshMonitor: vi.fn(),
  selectedProjectId: "project-a",
}));

const projects = [
  { id: "00000000-0000-0000-0000-000000000000", name: "Default Project", description: null, createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
  { id: "project-a", name: "Alpha", description: "First project", createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
  { id: "project-b", name: "Beta", description: null, createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
];

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.enabled,
    projects,
    selectedProjectId: state.selectedProjectId,
    selectedProject: projects.find(
      (project) => project.id === state.selectedProjectId,
    ),
    setSelectedProjectId: vi.fn(),
  }),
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
  state.selectedProjectId = "project-a";
  state.bulk.mockReset().mockImplementation(async () => ({
    "agent-1": [...state.membership],
    "memory-1": [...state.membership],
    "workspace-1": [...state.membership],
    "contact-1": [...state.membership],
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

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}</output>;
}

function renderTab(
  props: ComponentProps<typeof EntityProjectsTab>,
) {
  return render(
    <MemoryRouter>
      <EntityProjectsTab {...props} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

describe("EntityProjectsTab", () => {
  it("keeps operational entity memberships editable", async () => {
    renderTab({
      entityType: "contact_list",
      entityId: "contact-1",
      entityLabel: "this contact list",
    });
    const alpha = await screen.findByRole("checkbox", { name: "Alpha" });
    const beta = screen.getByRole("checkbox", { name: "Beta" });
    const defaultProject = screen.getByRole("checkbox", { name: "Default Project" });
    expect(alpha).toBeChecked();
    expect(beta).not.toBeChecked();
    expect(defaultProject).not.toBeChecked();

    fireEvent.click(beta);
    await waitFor(() => expect(state.link).toHaveBeenCalledWith(expect.anything(), "project-b", "contact_list", "contact-1"));
    await waitFor(() => expect(beta).toBeChecked());

    fireEvent.click(alpha);
    await waitFor(() => expect(state.unlink).toHaveBeenCalledWith(expect.anything(), "project-a", "contact_list", "contact-1"));
    await waitFor(() => expect(alpha).not.toBeChecked());

    fireEvent.click(beta);
    await waitFor(() => expect(defaultProject).toBeChecked());
    expect(defaultProject).toBeDisabled();
  });

  it("shows the capability fallback on older gateways", () => {
    state.enabled = false;
    renderTab({ entityType: "workspace", entityId: "workspace-1", entityLabel: "this workspace" });
    expect(screen.getByText("Projects are not available on this gateway.")).toBeInTheDocument();
    expect(state.bulk).not.toHaveBeenCalled();
  });

  it("rolls an operational membership change back when the server rejects it", async () => {
    state.link.mockRejectedValueOnce(new Error("not allowed"));
    renderTab({
      entityType: "contact_list",
      entityId: "contact-1",
      entityLabel: "this contact list",
    });
    const beta = await screen.findByRole("checkbox", { name: "Beta" });
    fireEvent.click(beta);
    await waitFor(() => expect(state.link).toHaveBeenCalledOnce());
    await waitFor(() => expect(beta).not.toBeChecked());
    expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeChecked();
  });

  it.each([
    ["agent", "agent-1", "this agent", "/project/knowledge"],
    ["memory", "memory-1", "this memory", "/project/knowledge/memory-spaces"],
    ["workspace", "workspace-1", "this workspace", "/project/knowledge/workspaces"],
  ] as const)(
    "shows %s project associations as a read-only Knowledge summary",
    async (entityType, entityId, entityLabel, route) => {
      renderTab({ entityType, entityId, entityLabel });

      expect(await screen.findByText("Alpha")).toBeInTheDocument();
      expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
      expect(state.link).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: "Open Alpha Knowledge" }),
      );
      expect(screen.getByLabelText("Current route")).toHaveTextContent(route);
    },
  );

  it.each([
    ["memory", "primary-memory", "this memory"],
    ["workspace", "agent-workspace", "this workspace"],
  ] as const)(
    "derives an agent-owned %s project summary from its owner",
    async (entityType, entityId, entityLabel) => {
      renderTab({
        entityType,
        entityId,
        entityLabel,
        ownerAgentId: "agent-1",
      });

      expect(await screen.findByText("Alpha")).toBeInTheDocument();
      expect(screen.getByText("Follows agent")).toBeInTheDocument();
      expect(state.bulk).toHaveBeenCalledWith(state.gateway, "agent");
      expect(screen.queryByText("No project association")).not.toBeInTheDocument();
    },
  );

  it("moves scheduled tasks with a single project selector", async () => {
    renderTab({ entityType: "scheduled_task", entityId: "scheduled-1", entityLabel: "this scheduled task" });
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
