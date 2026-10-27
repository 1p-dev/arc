/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enabled: true,
  gateway: { status: "connected", on: vi.fn(() => () => undefined) },
  membership: ["project-a"] as string[],
  getEntityProjectIds: vi.fn(),
  contextEntityProjects: vi.fn(),
  contextInspect: vi.fn(),
  contextBulk: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  refreshMonitor: vi.fn(),
  selectedProjectId: "project-a",
  pinned: new Set<string>(),
  projects: [] as Array<{
    id: string;
    name: string;
    description: string | null;
    createdAt: string;
    updatedAt: string;
    counts: Record<string, number>;
  }>,
  RequestError: class extends Error {
    issues: Array<{ code: string }>;

    constructor(message: string, issues: Array<{ code: string }> = []) {
      super(message);
      this.issues = issues;
    }
  },
}));

const projects = [
  { id: "00000000-0000-0000-0000-000000000000", name: "Default Project", description: null, createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
  { id: "project-a", name: "Alpha", description: "First project", createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
  { id: "project-b", name: "Beta", description: null, createdAt: "", updatedAt: "", counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 } },
];

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.enabled,
    projects: state.projects,
    selectedProjectId: state.selectedProjectId,
    selectedProject: state.projects.find(
      (project) => project.id === state.selectedProjectId,
    ),
    setSelectedProjectId: vi.fn(),
  }),
  useProjectOptional: () => ({ pinnedProjectIds: state.pinned }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/gateway/contextConnectionsApi", () => ({
  inspectContextConnectionEntityProjects: state.contextEntityProjects,
  inspectContextConnections: state.contextInspect,
  bulkUpdateContextConnections: state.contextBulk,
  ContextConnectionsRequestError: state.RequestError,
}));
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: state.refreshMonitor } }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "00000000-0000-0000-0000-000000000000",
  DEFAULT_PROJECT_NAME: "Default Project",
  getEntityProjectIds: state.getEntityProjectIds,
  linkEntity: state.link,
  unlinkEntity: state.unlink,
}));

import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";

beforeEach(() => {
  state.pinned = new Set();
  localStorage.removeItem("aa:recentProjectUsage");
  state.enabled = true;
  state.membership = ["project-a"];
  state.selectedProjectId = "project-a";
  state.projects = projects;
  state.getEntityProjectIds.mockReset().mockImplementation(async () => [...state.membership]);
  state.link.mockReset().mockImplementation(async (_gateway, projectId: string, entityType: string) => {
    state.membership = entityType === "job" || entityType === "scheduled_task"
      ? [projectId]
      : [...new Set([...state.membership, projectId])];
  });
  state.unlink.mockReset().mockImplementation(async (_gateway, projectId: string) => {
    state.membership = state.membership.filter((id) => id !== projectId);
    if (state.membership.length === 0) state.membership = ["00000000-0000-0000-0000-000000000000"];
  });
  state.contextEntityProjects.mockReset().mockImplementation(
    async (_gateway, request: { kind: string; entityId: string }) => ({
      kind: request.kind,
      entityId: request.entityId,
      projectIds: [...state.membership],
      lockedProjectIds: [],
      membershipMutable: true,
      sandboxed: request.kind === "agents" ? false : undefined,
      owner: null,
    }),
  );
  state.contextInspect.mockReset().mockImplementation(
    async (_gateway, request: { kind: string; query: string }) => ({
      project: projects[1],
      kind: request.kind,
      membership: "all",
      query: request.query,
      items: [
        request.kind === "agents"
          ? {
              entityType: "agent",
              id: request.query,
              membershipMutable: true,
              sandboxed: false,
            }
          : {
              entityType:
                request.kind === "memory_spaces" ? "memory" : "workspace",
              id: request.query,
              membershipMutable: true,
            },
      ],
      total: 1,
      nextCursor: null,
    }),
  );
  state.contextBulk.mockReset().mockImplementation(async (_gateway, request: {
    project: string;
    membershipAction: "ensure" | "remove";
    agentIds?: string[];
    memoryIds?: string[];
    workspaceIds?: string[];
    confirmSandboxTargets?: boolean;
  }) => {
    state.membership = request.membershipAction === "ensure"
      ? [...new Set([...state.membership, request.project])]
      : state.membership.filter((id) => id !== request.project);
    return {
      ok: true,
      projectIds: [request.project],
      results: [{
        type: "project_membership",
        entityType: request.agentIds
          ? "agent"
          : request.memoryIds
            ? "memory"
            : "workspace",
        entityId:
          request.agentIds?.[0] ??
          request.memoryIds?.[0] ??
          request.workspaceIds?.[0],
        status: "updated",
        projectIds: [request.project],
      }],
      summary: { total: 1, updated: 1, unchanged: 0, failed: 0 },
    };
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
  it.each([
    ["agent", "agent-1", "this agent"],
    ["memory", "memory-1", "this memory"],
    ["workspace", "workspace-1", "this workspace"],
  ] as const)(
    "uses the page-scrolling project list on a card for a %s",
    async (entityType, entityId, entityLabel) => {
      renderTab({ entityType, entityId, entityLabel });

      const list = await screen.findByTestId("entity-projects-list");
      // On the Dashboard's card, its rows on the card's 16px inset and parted by hairlines (2026-10-27).
      expect(list).toHaveClass("rounded-2xl", "bg-card", "shadow-surface");
      expect(list.firstElementChild).toHaveClass("border-t", "first:border-t-0", "px-4");
      expect(list).not.toHaveClass("overflow-y-auto");
      expect(list.className).not.toContain("max-h-");
      // The search row stays on screen on opaque paint: no translucent band, blur or shadow line.
      const toolbar = screen.getByTestId("project-knowledge-toolbar");
      expect(toolbar).toHaveClass("sticky", "bg-background");
      expect(toolbar.className).not.toMatch(/bg-background\/|backdrop-blur|shadow-/);
    },
  );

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

  it("shows the capability fallback on older runtimes", () => {
    state.enabled = false;
    renderTab({ entityType: "workspace", entityId: "workspace-1", entityLabel: "this workspace" });
    expect(screen.getByText("Projects are not available on this runtime.")).toBeInTheDocument();
    expect(state.getEntityProjectIds).not.toHaveBeenCalled();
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

  it("adds and removes an agent through context connection guards", async () => {
    renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });

    const alpha = await screen.findByRole("checkbox", { name: "Alpha" });
    const beta = screen.getByRole("checkbox", { name: "Beta" });
    expect(alpha).toBeChecked();
    expect(beta).not.toBeChecked();

    fireEvent.click(beta);
    await waitFor(() => expect(state.contextBulk).toHaveBeenCalledWith(
      state.gateway,
      expect.objectContaining({
        project: "project-b",
        agentIds: ["agent-1"],
        membershipAction: "ensure",
      }),
    ));
    await waitFor(() => expect(beta).toBeChecked());
    expect(state.contextBulk.mock.calls[0]?.[1]).not.toHaveProperty(
      "confirmSandboxTargets",
    );

    fireEvent.click(alpha);
    await waitFor(() => expect(state.contextBulk).toHaveBeenCalledWith(
      state.gateway,
      expect.objectContaining({
        project: "project-a",
        agentIds: ["agent-1"],
        membershipAction: "remove",
      }),
    ));
    await waitFor(() => expect(alpha).not.toBeChecked());
    expect(state.link).not.toHaveBeenCalled();
    expect(state.unlink).not.toHaveBeenCalled();
  });

  it("keeps the project rows mounted while the project catalogue refreshes", async () => {
    const props = {
      entityType: "agent" as const,
      entityId: "agent-1",
      entityLabel: "this agent",
    };
    const view = renderTab(props);

    const list = await screen.findByTestId("entity-projects-list");
    expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeChecked();
    expect(state.contextEntityProjects).toHaveBeenCalledOnce();
    state.projects = [...projects];

    view.rerender(
      <MemoryRouter>
        <EntityProjectsTab {...props} />
        <LocationProbe />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("entity-projects-list")).toBe(list);
    expect(screen.queryByText("Loading projects...")).not.toBeInTheDocument();
    expect(state.contextEntityProjects).toHaveBeenCalledOnce();
  });

  it("locks project controls when the authoritative agent membership is immutable", async () => {
    state.contextEntityProjects.mockResolvedValueOnce({
      kind: "agents",
      entityId: "agent-1",
      projectIds: projects.map((project) => project.id),
      lockedProjectIds: projects.map((project) => project.id),
      membershipMutable: false,
      sandboxed: false,
      owner: null,
    });

    renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });

    const alpha = await screen.findByRole("checkbox", { name: "Alpha" });
    const beta = screen.getByRole("checkbox", { name: "Beta" });
    expect(alpha).toBeDisabled();
    expect(beta).toBeDisabled();
    expect(screen.getAllByText("Locked")).toHaveLength(projects.length);

    fireEvent.click(beta);
    expect(state.contextBulk).not.toHaveBeenCalled();
  });

  it("confirms before adding a sandboxed agent to a project", async () => {
    state.contextEntityProjects.mockResolvedValueOnce({
      kind: "agents",
      entityId: "agent-1",
      projectIds: ["project-a"],
      lockedProjectIds: [],
      membershipMutable: true,
      sandboxed: true,
      owner: null,
    });

    renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });

    const beta = await screen.findByRole("checkbox", { name: "Beta" });
    fireEvent.click(beta);

    expect(await screen.findByText("Add this sandboxed agent?")).toBeInTheDocument();
    expect(state.contextBulk).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
    await waitFor(() => expect(state.contextBulk).toHaveBeenCalledWith(
      state.gateway,
      expect.objectContaining({
        project: "project-b",
        agentIds: ["agent-1"],
        membershipAction: "ensure",
        confirmSandboxTargets: true,
      }),
    ));
    await waitFor(() => expect(beta).toBeChecked());
  });

  it.each([
    ["memory", "memory-1", "this memory", "memoryIds"],
    ["workspace", "workspace-1", "this workspace", "workspaceIds"],
  ] as const)(
    "uses context connections to assign a shared %s",
    async (entityType, entityId, entityLabel, requestKey) => {
      renderTab({ entityType, entityId, entityLabel });

      const beta = await screen.findByRole("checkbox", { name: "Beta" });
      fireEvent.click(beta);

      await waitFor(() => expect(state.contextBulk).toHaveBeenCalledWith(
        state.gateway,
        expect.objectContaining({
          project: "project-b",
          [requestKey]: [entityId],
          membershipAction: "ensure",
          linkPolicy: "use",
        }),
      ));
      await waitFor(() => expect(beta).toBeChecked());
      expect(state.link).not.toHaveBeenCalled();
    },
  );

  it("loads Memory Space assignments from the authoritative context policy", async () => {
    state.membership = ["project-a"];
    state.contextEntityProjects.mockResolvedValueOnce({
      kind: "memory_spaces",
      entityId: "memory-1",
      projectIds: ["project-b"],
      lockedProjectIds: [],
      membershipMutable: true,
      owner: null,
    });

    renderTab({
      entityType: "memory",
      entityId: "memory-1",
      entityLabel: "this memory",
    });

    expect(await screen.findByRole("checkbox", { name: "Beta" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Alpha" })).not.toBeChecked();
    expect(state.getEntityProjectIds).not.toHaveBeenCalled();
  });

  it("shows Global context assignments as inherited and locked", async () => {
    state.contextEntityProjects.mockResolvedValueOnce({
      kind: "memory_spaces",
      entityId: "memory-1",
      projectIds: projects.map((project) => project.id),
      lockedProjectIds: projects.map((project) => project.id),
      membershipMutable: false,
      owner: null,
    });

    renderTab({
      entityType: "memory",
      entityId: "memory-1",
      entityLabel: "this memory",
    });

    await screen.findByRole("checkbox", { name: "Alpha" });
    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect(checkbox).toBeDisabled();
    }
    expect(screen.getAllByText("Locked")).toHaveLength(projects.length);
  });

  it("allows a shared Memory Space to have no direct project links", async () => {
    renderTab({ entityType: "memory", entityId: "memory-1", entityLabel: "this memory" });

    const alpha = await screen.findByRole("checkbox", { name: "Alpha" });
    fireEvent.click(alpha);

    await waitFor(() => expect(state.contextBulk).toHaveBeenCalledWith(
      state.gateway,
      expect.objectContaining({
        project: "project-a",
        memoryIds: ["memory-1"],
        membershipAction: "remove",
      }),
    ));
    await waitFor(() => expect(alpha).not.toBeChecked());
    expect(screen.getByRole("checkbox", { name: "Default Project" })).not.toBeChecked();
  });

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

      expect(await screen.findByText("Follows its agent")).toBeInTheDocument();
      expect(screen.getByText(/cannot be assigned separately here/i)).toBeInTheDocument();
      expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
      expect(state.getEntityProjectIds).not.toHaveBeenCalled();
      expect(state.contextEntityProjects).not.toHaveBeenCalled();
      expect(state.contextInspect).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Open agent Projects" }));
      expect(screen.getByLabelText("Current route")).toHaveTextContent(
        "/agents/agent-1/projects",
      );
    },
  );

  it("shows one owner-bound state for a Memory-Space-owned Workspace", async () => {
    state.contextEntityProjects.mockResolvedValueOnce({
      kind: "workspaces",
      entityId: "memory-workspace",
      projectIds: [],
      lockedProjectIds: [],
      membershipMutable: false,
      owner: {
        reason: "workspace_contains_memory_spaces",
        agentId: null,
        memorySpaceId: "memory-1",
      },
    });

    renderTab({
      entityType: "workspace",
      entityId: "memory-workspace",
      entityLabel: "this workspace",
    });

    expect(await screen.findByText("Follows its Memory Space")).toBeInTheDocument();
    expect(screen.getByText(/cannot be assigned separately here/i)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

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

describe("the order of the projects offered", () => {
  it("is the project selector's: pinned first, then the most recently used", async () => {
    state.pinned = new Set(["project-b"]);
    localStorage.setItem("aa:recentProjectUsage", JSON.stringify({ "project-a": 200, "00000000-0000-0000-0000-000000000000": 100 }));
    render(
      <MemoryRouter>
        <EntityProjectsTab entityType="flow" entityId="flow-1" entityLabel="this flow" />
      </MemoryRouter>,
    );
    const list = await screen.findByTestId("entity-projects-list");
    await waitFor(() => expect(list.textContent).toContain("Beta"));
    const text = list.textContent ?? "";
    expect(text.indexOf("Beta")).toBeLessThan(text.indexOf("Alpha"));
    expect(text.indexOf("Alpha")).toBeLessThan(text.indexOf("Default Project"));
  });
});
