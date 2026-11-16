/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
    parentId?: string | null;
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
import { SEGMENTED_TRACK_CLASS } from "@/components/segmented-track";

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
    "sits in the page's frame for a %s: a heading on the page's paint, the rows on one card, nothing sticky",
    async (entityType, entityId, entityLabel) => {
      const { container } = renderTab({ entityType, entityId, entityLabel });

      const list = await screen.findByTestId("entity-projects-list");
      // One surface card with its rows parted by hairlines, each on the card's 16px inset. The page scrolls,
      // never the list, and the card does not clip a list of any length.
      expect(list).toHaveClass("rounded-xl", "bg-card", "shadow-surface", "divide-y");
      expect(list.firstElementChild).toHaveClass("px-4");
      expect(list.className).not.toMatch(/overflow-|max-h-/);
      // The header is the tab's own section heading and paints nothing behind itself. An opaque sticky block
      // under the page's menu showed as a panel that stopped short of the page's edge (operator, 2026-11-11).
      const header = screen.getByTestId("entity-projects-header");
      expect(within(header).getByRole("heading", { level: 2 })).toBeInTheDocument();
      expect(header.className).not.toMatch(/sticky|bg-|shadow-|backdrop-/);
      expect(container.querySelector('[class*="sticky"]')).toBeNull();
    },
  );

  it("says what the tab is and how many projects are assigned out of how many there are", async () => {
    renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });

    expect(screen.getByRole("heading", { name: "Projects this agent works in" })).toBeInTheDocument();
    const header = screen.getByTestId("entity-projects-header");
    await waitFor(() => expect(header).toHaveTextContent("1 of 3 assigned"));

    fireEvent.click(screen.getByRole("checkbox", { name: "Beta" }));
    await waitFor(() => expect(header).toHaveTextContent("2 of 3 assigned"));
  });

  it.each([
    ["agent", "this agent", "Projects this agent works in"],
    ["memory", "this memory", "Projects that can use this memory"],
    ["workspace", "this workspace", "Projects that can use this workspace"],
    ["flow", "flow 'Refund check'", "Projects where flow 'Refund check' appears"],
    ["contact_list", "contact list 'Leads'", "Projects where contact list 'Leads' appears"],
    ["team", "team 'Research'", "Projects this team works in"],
    ["job", "this job", "Project that owns this job"],
    ["scheduled_task", "scheduled task 'Nightly'", "Project that owns scheduled task 'Nightly'"],
  ] as const)("names the %s tab for what it is, as the heading of its own section", async (entityType, entityLabel, title) => {
    renderTab({ entityType, entityId: "thing-1", entityLabel });

    const section = await screen.findByRole("region", { name: title });
    expect(within(section).getByRole("heading", { level: 2, name: title })).toBeInTheDocument();
    await screen.findByTestId("entity-projects-list");
  });

  it.each([
    ["flow", "flow 'Refund check'"],
    ["contact_list", "contact list 'Leads'"],
  ] as const)("says where a %s goes when its last project is unticked", async (entityType, entityLabel) => {
    renderTab({ entityType, entityId: "thing-1", entityLabel });

    await screen.findByTestId("entity-projects-list");
    expect(screen.getByTestId("entity-projects-header")).toHaveTextContent("moves to Default Project");
  });

  it("gives an owner-bound Memory Space its heading and no count, as there is nothing to tick", async () => {
    renderTab({ entityType: "memory", entityId: "primary-memory", entityLabel: "this memory", ownerAgentId: "agent-1" });

    const header = await screen.findByTestId("entity-projects-header");
    expect(within(header).getByRole("heading", { level: 2, name: "Projects for this Memory Space" })).toBeInTheDocument();
    expect(header).not.toHaveTextContent(/assigned|loading/i);
  });

  it("gives a read that failed no count, only the error and a way to try again", async () => {
    state.contextEntityProjects.mockRejectedValueOnce(new Error("Projects are unreachable."));
    renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });

    expect(await screen.findByText("Projects are unreachable.")).toBeInTheDocument();
    // "Loading assignments" beside the error would say the read is still going.
    expect(screen.getByTestId("entity-projects-header")).not.toHaveTextContent(/assigned|loading/i);
    expect(screen.queryByTestId("entity-projects-list")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByTestId("entity-projects-header")).toHaveTextContent("1 of 3 assigned"));
    expect(screen.queryByText("Projects are unreachable.")).not.toBeInTheDocument();
  });

  it("leaves the search and the assigned filter off a list short enough to read at a glance", async () => {
    renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });

    await screen.findByTestId("entity-projects-list");
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Show projects" })).not.toBeInTheDocument();
  });

  describe("on a long list", () => {
    // Nine projects, two of them under Alpha; the agent is in Alpha and in Alpha's first child.
    const many = [
      ...projects,
      ...["Child one", "Child two"].map((name, index) => ({
        ...projects[1],
        id: `child-${index + 1}`,
        name,
        description: null,
        parentId: "project-a",
      })),
      ...["Gamma", "Delta", "Epsilon", "Zeta"].map((name) => ({
        ...projects[2],
        id: `project-${name.toLowerCase()}`,
        name,
      })),
    ];
    const rowNames = () =>
      within(screen.getByTestId("entity-projects-list"))
        .getAllByRole("checkbox")
        .map((checkbox) => checkbox.getAttribute("aria-label"));

    beforeEach(() => {
      state.projects = many;
      state.membership = ["project-a", "child-1"];
    });

    it("filters by assigned and not assigned, with each side's count on the filter", async () => {
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");

      const filter = screen.getByRole("group", { name: "Show projects" });
      expect(within(filter).getByRole("radio", { name: "All" })).toBeChecked();
      expect(rowNames()).toHaveLength(9);

      fireEvent.click(within(filter).getByRole("radio", { name: "Assigned 2" }));
      expect(rowNames()).toEqual(["Alpha", "Child one"]);

      fireEvent.click(within(filter).getByRole("radio", { name: "Not assigned 7" }));
      expect(rowNames()).toHaveLength(7);
      expect(rowNames()).not.toContain("Alpha");
    });

    it("lists a filtered project out of the tree and says where it sits", async () => {
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      const list = await screen.findByTestId("entity-projects-list");
      const row = (name: string) => screen.getByRole("checkbox", { name }).closest("label");

      expect(row("Child one")).toHaveAttribute("data-project-tree-depth", "1");
      expect(list).not.toHaveTextContent("In Alpha");

      fireEvent.click(screen.getByRole("radio", { name: "Assigned 2" }));
      expect(row("Child one")).toHaveAttribute("data-project-tree-depth", "0");
      expect(row("Child one")).toHaveTextContent("In Alpha");
    });

    it("keeps a project unticked under Assigned in view until the filter is chosen again", async () => {
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");
      fireEvent.click(screen.getByRole("radio", { name: "Assigned 2" }));

      fireEvent.click(screen.getByRole("checkbox", { name: "Child one" }));
      await waitFor(() => expect(screen.getByRole("radio", { name: "Assigned 1" })).toBeInTheDocument());
      expect(rowNames()).toEqual(["Alpha", "Child one"]);
      expect(screen.getByRole("checkbox", { name: "Child one" })).not.toBeChecked();

      fireEvent.click(screen.getByRole("radio", { name: "All" }));
      fireEvent.click(screen.getByRole("radio", { name: "Assigned 1" }));
      expect(rowNames()).toEqual(["Alpha"]);
    });

    it("searches the list and says how many rows the search leaves", async () => {
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");
      const toolbar = screen.getByTestId("entity-projects-toolbar");
      expect(toolbar).not.toHaveTextContent(/result/);

      // A match keeps its parent above it, as in every project tree.
      fireEvent.change(screen.getByRole("searchbox", { name: "Search projects" }), { target: { value: "child two" } });
      expect(rowNames()).toEqual(["Alpha", "Child two"]);
      expect(toolbar).toHaveTextContent("2 results");

      fireEvent.change(screen.getByRole("searchbox", { name: "Search projects" }), { target: { value: "nothing like it" } });
      expect(screen.getByTestId("entity-projects-list")).toHaveTextContent('No projects match "nothing like it".');
    });

    it("gives a thing with one project the search but no filter and no count", async () => {
      state.membership = ["project-a"];
      renderTab({ entityType: "job", entityId: "job-1", entityLabel: "this job" });
      await screen.findByRole("radio", { name: "Alpha" });

      expect(screen.getByRole("heading", { name: "Project that owns this job" })).toBeInTheDocument();
      expect(screen.getByRole("searchbox", { name: "Search projects" })).toBeInTheDocument();
      expect(screen.queryByRole("group", { name: "Show projects" })).not.toBeInTheDocument();
      expect(screen.getByTestId("entity-projects-header")).not.toHaveTextContent(/assigned/);
    });

    it("offers the search and the filter from eight projects, and not at seven", async () => {
      state.projects = many.slice(0, 7);
      const seven = renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");
      expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
      expect(screen.queryByRole("group", { name: "Show projects" })).not.toBeInTheDocument();
      seven.unmount();

      state.projects = many.slice(0, 8);
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");
      expect(screen.getByRole("searchbox", { name: "Search projects" })).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "Show projects" })).toBeInTheDocument();
    });

    it("draws the shell's shared search field and the segmented track the Skills tab uses", async () => {
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");

      const search = screen.getByRole("searchbox", { name: "Search projects" });
      expect(search.closest("[data-shell-search-field]")).not.toBeNull();
      expect(screen.getByRole("group", { name: "Show projects" })).toHaveClass(...SEGMENTED_TRACK_CLASS.split(" "));
    });

    it("keeps the header's count and the filter's counts in step as projects are ticked", async () => {
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");
      const header = screen.getByTestId("entity-projects-header");
      expect(header).toHaveTextContent("2 of 9 assigned");

      fireEvent.click(screen.getByRole("checkbox", { name: "Beta" }));
      await waitFor(() => expect(header).toHaveTextContent("3 of 9 assigned"));
      expect(screen.getByRole("radio", { name: "Assigned 3" })).toBeInTheDocument();
      expect(screen.getByRole("radio", { name: "Not assigned 6" })).toBeInTheDocument();
    });

    it("searches inside the filter, while the header still counts the whole list", async () => {
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");

      fireEvent.click(screen.getByRole("radio", { name: "Assigned 2" }));
      fireEvent.change(screen.getByRole("searchbox", { name: "Search projects" }), { target: { value: "child" } });

      expect(rowNames()).toEqual(["Child one"]);
      expect(within(screen.getByTestId("entity-projects-toolbar")).getByText("1 result")).toBeInTheDocument();
      expect(screen.getByTestId("entity-projects-header")).toHaveTextContent("2 of 9 assigned");
    });

    it.each([
      ["Assigned", /^Assigned/, [] as string[], "No project is assigned yet."],
      ["Not assigned", /^Not assigned/, null, "Every project is assigned."],
    ] as const)("says so when %s leaves no project", async (_label, radioName, membership, message) => {
      state.membership = membership ? [...membership] : many.map((project) => project.id);
      renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });
      await screen.findByTestId("entity-projects-list");

      fireEvent.click(screen.getByRole("radio", { name: radioName }));
      expect(screen.getByTestId("entity-projects-list")).toHaveTextContent(message);
      expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    });
  });

  it("keeps the row being saved enabled, so the keyboard's focus stays on it, and holds the others", async () => {
    let finish: () => void = () => undefined;
    state.link.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    renderTab({ entityType: "contact_list", entityId: "contact-1", entityLabel: "this contact list" });
    const beta = await screen.findByRole("checkbox", { name: "Beta" });

    fireEvent.click(beta);
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeDisabled());
    expect(beta).not.toBeDisabled();
    // A second press while the first is being written changes nothing.
    fireEvent.click(beta);
    expect(state.link).toHaveBeenCalledOnce();
    expect(state.unlink).not.toHaveBeenCalled();

    finish();
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Alpha" })).not.toBeDisabled());
  });

  it("does not repeat Default Project's name as a badge on its own row", async () => {
    renderTab({ entityType: "contact_list", entityId: "contact-1", entityLabel: "this contact list" });
    const row = (await screen.findByRole("checkbox", { name: "Default Project" })).closest("label");
    expect(within(row as HTMLElement).getAllByText("Default Project")).toHaveLength(1);
  });

  it("shows an assigned project by its ticked box alone, with no Assigned badge", async () => {
    renderTab({ entityType: "agent", entityId: "agent-1", entityLabel: "this agent" });

    const list = await screen.findByTestId("entity-projects-list");
    expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeChecked();
    expect(within(list).queryByText("Assigned")).not.toBeInTheDocument();
  });

  it("reads a locked row in the muted tone and gives the reason as its title, rather than dimming it", async () => {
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

    const row = (await screen.findByRole("checkbox", { name: "Alpha" })).closest("label") as HTMLElement;
    expect(row.className).not.toMatch(/opacity-/);
    expect(row).toHaveClass("cursor-not-allowed");
    expect(within(row).getByText("Alpha")).toHaveClass("text-muted-foreground");
    expect(within(row).getByText("Locked")).toBeInTheDocument();
    expect(row).toHaveAttribute("title", "This agent's project membership is managed by the system.");
  });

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

  it("says on a team's tab that ticking a project does not add its members' agents", async () => {
    renderTab({ entityType: "team", entityId: "team-1", entityLabel: "team 'Research'" });
    await screen.findByTestId("entity-projects-list");
    expect(screen.getByTestId("entity-projects-header")).toHaveTextContent(
      "Tick a project to make the team available there. Its members' agents are added to a project separately.",
    );
  });

  it("puts a team in several projects at once, with checkboxes, through project links", async () => {
    renderTab({ entityType: "team", entityId: "team-1", entityLabel: "team 'Research'" });
    const alpha = await screen.findByRole("checkbox", { name: "Alpha" });
    const beta = screen.getByRole("checkbox", { name: "Beta" });
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    fireEvent.click(beta);
    await waitFor(() => expect(state.link).toHaveBeenCalledWith(expect.anything(), "project-b", "team", "team-1"));
    await waitFor(() => expect(beta).toBeChecked());
    expect(alpha).toBeChecked();
    expect(state.contextBulk).not.toHaveBeenCalled();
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
