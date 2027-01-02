/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { status: "connected", request: vi.fn(), on: vi.fn(() => () => {}) },
  linkEntity: vi.fn(),
  unlinkEntity: vi.fn(),
  listProjectLinks: vi.fn(),
  updateProject: vi.fn(),
  setProjectAvatar: vi.fn(),
  uploadProjectAvatar: vi.fn(),
  searchProjectAvatarIcons: vi.fn(),
  refreshProjects: vi.fn(),
  openWithPrompt: vi.fn(),
  setSelectedProjectId: vi.fn(),
  projects: [] as Array<Record<string, unknown>>,
  listNamedWorkspaces: vi.fn(),
  listSessionIndex: vi.fn(),
  jobs: Array.from({ length: 45 }, (_, index) => ({
    id: `job-${index + 1}`,
    title: `Job ${String(index + 1).padStart(2, "0")}`,
  })),
  agents: [{ id: "writer", name: "Writer" }],
  memories: [{ slug: "research", title: "Research" }],
  emptyItems: [],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: state.projects,
    pinnedProjectIds: new Set<string>(),
    setSelectedProjectId: state.setSelectedProjectId,
  }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt }),
  useAssistDefinitions: vi.fn(),
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: vi.fn(),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({
    listNamedWorkspaces: state.listNamedWorkspaces,
    listSessionIndex: state.listSessionIndex,
  }),
  useJobList: () => ({ jobs: state.jobs }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => state.agents,
  useMemorySystemList: () => state.memories,
}));
vi.mock("@/pages/projects/ProjectSkillsPanel", () => ({
  default: () => <div>Project skills</div>,
}));
vi.mock("@/pages/projects/ProjectContextPanel", () => ({
  default: ({
    project,
    section,
    onSectionChange,
  }: {
    project: { name: string };
    section: "agents" | "memory-spaces" | "workspaces" | "fold-sources";
    onSectionChange: (
      section: "agents" | "memory-spaces" | "workspaces" | "fold-sources",
    ) => void;
  }) => (
    <div>
      <div>
        Knowledge for {project.name}: {section}
      </div>
      <button type="button" onClick={() => onSectionChange("memory-spaces")}>
        Open knowledge memories
      </button>
      <button type="button" onClick={() => onSectionChange("workspaces")}>
        Open knowledge workspaces
      </button>
    </div>
  ),
}));
vi.mock("@/hooks/useCronJobs", () => ({
  useCronJobs: () => ({ jobs: state.emptyItems }),
}));
vi.mock("@/hooks/useFlows", () => ({
  useFlows: () => ({ flows: state.emptyItems }),
}));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: { refresh: state.refreshProjects },
}));
vi.mock("@/monitors/projects", async () => {
  const actual = await vi.importActual<typeof import("@/monitors/projects")>(
    "@/monitors/projects",
  );
  return {
    ...actual,
    linkEntity: state.linkEntity,
    unlinkEntity: state.unlinkEntity,
    listProjectLinks: state.listProjectLinks,
    reconcileProjectEntities: vi.fn().mockResolvedValue(undefined),
    updateProject: state.updateProject,
    setProjectAvatar: state.setProjectAvatar,
    uploadProjectAvatar: state.uploadProjectAvatar,
    searchProjectAvatarIcons: state.searchProjectAvatarIcons,
  };
});

import { ProjectDashboard } from "@/pages/projects/ProjectDashboard";

const project = {
  id: "project-1",
  name: "Client Launch",
  description: "Launch work",
  avatar: { kind: "default" as const },
  defaultWorkspaceId: null,
  parentId: null,
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-12T00:00:00.000Z",
  counts: {
    agent: 1,
    workspace: 2,
    memory: 1,
    job: 45,
    flow: 3,
    scheduled_task: 4,
    contact_list: 2,
    team: 1,
  },
};

const defaultProject = {
  ...project,
  id: "00000000-0000-0000-0000-000000000000",
  name: "Default Project",
  description: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  state.gateway.request.mockResolvedValue({ ok: true, payload: { lists: [] } });
  state.gateway.on.mockReturnValue(() => {});
  state.listProjectLinks.mockResolvedValue([
    { projectId: project.id, entityType: "job", entityId: "job-1" },
  ]);
  state.listNamedWorkspaces.mockResolvedValue([
    { id: "workspace-1", name: "Launch assets" },
    { id: "workspace-2", name: "Launch operations" },
  ]);
  state.listSessionIndex.mockResolvedValue({
    total: 12,
    sessions: [
      {
        sessionKey: "agent:main:aa:chat-1",
        agentId: "main",
        title: "Latest planning chat",
        lastTextAt: "2026-07-12T07:00:00.000Z",
        updatedAt: "2026-07-12T07:00:00.000Z",
        messageCount: 8,
      },
    ],
  });
  state.linkEntity.mockResolvedValue(undefined);
  state.unlinkEntity.mockResolvedValue(undefined);
  state.refreshProjects.mockResolvedValue(undefined);
  state.updateProject.mockResolvedValue(project);
  state.setProjectAvatar.mockResolvedValue(project);
  state.uploadProjectAvatar.mockResolvedValue(project);
  state.searchProjectAvatarIcons.mockResolvedValue([]);
  state.projects = [project, defaultProject];
});

function LocationProbe() {
  const location = useLocation();
  return (
    <output aria-label="Current project route">{location.pathname}</output>
  );
}

function renderDashboard(path = "/project", currentProject = project) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/project/*"
          element={
            <>
              <ProjectDashboard project={currentProject} />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("ProjectDashboard", () => {
  it("shows project metrics and recent chats before management controls", async () => {
    renderDashboard();

    expect(
      screen.getByRole("heading", { name: "Client Launch" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Latest planning chat")).toBeInTheDocument();
    expect(screen.getAllByText("12").length).toBeGreaterThan(0);
    expect(screen.getByText("Recent chats")).toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText("Search jobs"),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["Agents", "/project/agents"],
    ["Memory Spaces", "/project/knowledge"],
    ["Workspaces", "/project/knowledge/workspaces"],
  ])("opens the %s relationship in Project Knowledge", async (label, route) => {
    renderDashboard();

    const buttons = screen.getAllByRole("button", { name: new RegExp(label) });
    fireEvent.click(buttons[buttons.length - 1]!);
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        route,
      ),
    );
  });

  it("gives dashboard and membership tabs canonical routes", async () => {
    renderDashboard();
    expect(
      screen.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(expect.arrayContaining([
      "Overview",
      "Agents",
      "Automations",
      "Resources",
      "Knowledge",
      "Advanced",
    ]));

    fireEvent.click(screen.getByRole("button", { name: "Automations" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/automations",
      ),
    );

    fireEvent.mouseDown(await screen.findByRole("tab", { name: /Jobs/i }), {
      button: 0,
      ctrlKey: false,
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/automations",
      ),
    );
    expect(
      screen.getAllByRole("tab").map((tab) => tab.textContent),
    ).toEqual([
      expect.stringContaining("Jobs"),
      expect.stringContaining("Flows"),
      expect.stringContaining("Scheduled tasks"),
    ]);
    expect(
      screen.queryByRole("heading", { name: "Project resources" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Jobs assigned to this project. Moving a job here removes it from its previous project.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Resources" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/manage",
      ),
    );
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      expect.stringContaining("Contact lists"),
      expect.stringContaining("Teams"),
      expect.stringContaining("Skills"),
    ]);

    const knowledgeTab = screen.getByRole("button", { name: "Knowledge" });
    expect(knowledgeTab).toHaveClass("min-h-11");
    fireEvent.click(knowledgeTab);
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/knowledge",
      ),
    );
    expect(
      await screen.findByText("Knowledge for Client Launch: memory-spaces"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/agents",
      ),
    );
    expect(
      await screen.findByText("Knowledge for Client Launch: agents"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Overview" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project",
      ),
    );
  });

  it.each([
    ["/project/knowledge", "memory-spaces"],
    ["/project/knowledge/workspaces", "workspaces"],
    ["/project/knowledge/fold-sources", "fold-sources"],
  ])("keeps the Knowledge sub-route %s", async (route, section) => {
    renderDashboard(route);

    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        route,
      ),
    );
    expect(
      screen.getByText(`Knowledge for Client Launch: ${section}`),
    ).toBeInTheDocument();
  });

  it("updates the URL when the Knowledge panel changes section", async () => {
    renderDashboard("/project/knowledge");

    fireEvent.click(
      await screen.findByRole("button", { name: "Open knowledge workspaces" }),
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/knowledge/workspaces",
      ),
    );
  });

  it("gives project-owned skills their own canonical Resources section", async () => {
    renderDashboard("/project/manage");

    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Skills" }), {
      button: 0,
      ctrlKey: false,
    });

    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/manage/skills",
      ),
    );
    expect(await screen.findByText("Project skills")).toBeInTheDocument();
    expect(
      screen.queryByText("Project membership"),
    ).not.toBeInTheDocument();
  });

  it("gives teams their own Resources section, where a team is added to the project", async () => {
    state.gateway.request.mockImplementation(async (method: string) =>
      method === "teams.list"
        ? { ok: true, payload: { teams: [{ id: "team-1", name: "Research", members: [], projectIds: [] }] } }
        : { ok: true, payload: { lists: [] } },
    );
    renderDashboard("/project/manage/team");

    expect(await screen.findByRole("tab", { name: /Teams/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Current project route")).toHaveTextContent("/project/manage/team");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Research" }));
    fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
    await waitFor(() =>
      expect(state.linkEntity).toHaveBeenCalledWith(state.gateway, project.id, "team", "team-1"),
    );
  });

  it("loads the links it knows when the runtime answers a type this build does not", async () => {
    const toastError = vi.spyOn(toast, "error");
    state.gateway.request.mockImplementation(async (method: string) =>
      method === "teams.list"
        ? { ok: true, payload: { ok: true, teams: [{ id: "team-1", name: "Research", members: [], projectIds: [] }] } }
        : { ok: true, payload: { lists: [] } },
    );
    state.listProjectLinks.mockResolvedValue([
      { projectId: project.id, entityType: "team", entityId: "team-1" },
      { projectId: project.id, entityType: "widget", entityId: "widget-1" },
      { projectId: project.id, entityType: "contact_list", entityId: "list-1" },
    ]);
    renderDashboard("/project/manage/team");

    const teamsTab = await screen.findByRole("tab", { name: /Teams/ });
    await waitFor(() => expect(teamsTab).toHaveTextContent("Teams1"));
    expect(screen.getByRole("tab", { name: /Contact lists/ })).toHaveTextContent("Contact lists1");
    expect(toastError).not.toHaveBeenCalled();
    toastError.mockRestore();
  });

  it.each([
    ["/project/edit", "/project"],
    ["/project/edit/job", "/project/automations"],
    ["/project/manage/flow", "/project/automations/flows"],
    ["/project/manage/scheduled_task", "/project/automations/scheduled-tasks"],
    ["/project/knowledge/memory-spaces", "/project/knowledge"],
    ["/project/edit/advanced", "/project/advanced"],
  ])("redirects the legacy route %s to %s", async (legacy, canonical) => {
    renderDashboard(legacy);

    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        canonical,
      ),
    );
  });

  it("does not retain an obsolete /project/context alias", async () => {
    renderDashboard("/project/context");

    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project",
      ),
    );
  });

  it("shows the project instruction file on its own route-backed tab", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method !== "instructions.get") return { ok: true, payload: {} };
      return {
        ok: true,
        payload: {
          scope: "project",
          projectId: project.id,
          fileName: "PROJECT-AGENTS.md",
          filePath: `/data/state/projects/${project.id}/PROJECT-AGENTS.md`,
          exists: false,
          content: "",
          bytes: 0,
          revision: null,
          maxBytes: 20000,
        },
      };
    });

    renderDashboard("/project/instructions");

    expect(await screen.findByText("PROJECT-AGENTS.md")).toBeInTheDocument();
    expect(
      screen.getByText(
        `/data/state/projects/${project.id}/PROJECT-AGENTS.md`,
      ),
    ).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenCalledWith("instructions.get", {
      scope: "project",
      projectId: project.id,
    });
  });

  it("navigates to the Instructions tab from the tab strip", async () => {
    renderDashboard();

    fireEvent.click(screen.getByRole("button", { name: "Instructions" }));

    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(
        "/project/instructions",
      ),
    );
  });

  it("opens a logged assistant review before project deletion", async () => {
    renderDashboard("/project/advanced");

    expect(
      screen.getByRole("heading", { name: "Delete project" }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Review deletion with assistant" }),
    );

    expect(state.openWithPrompt).toHaveBeenCalledOnce();
    const [prompt, options] = state.openWithPrompt.mock.calls[0] as [
      string,
      { mode: string },
    ];
    expect(prompt).toContain(`Client Launch (${project.id})`);
    expect(prompt).toContain(`Default Project (${defaultProject.id})`);
    expect(prompt).toContain("Load the delete-project skill");
    expect(prompt).not.toContain("inventory");
    expect(prompt).not.toContain("SQLite");
    expect(options).toEqual({ mode: "send" });
  });

  it("refuses to start a deletion review while the project has sub-projects", () => {
    state.projects = [
      project,
      defaultProject,
      { ...project, id: "project-2", name: "Europe", parentId: project.id },
      { ...project, id: "project-3", name: "Beta GmbH", parentId: project.id },
    ];
    renderDashboard("/project/advanced");

    expect(screen.getByTestId("project-delete-has-sub-projects")).toHaveTextContent(
      "Client Launch can't be deleted while Beta GmbH and Europe are under it. Move them first with Parent project on each one's Overview.",
    );
    const start = screen.getByRole("button", { name: "Review deletion with assistant" });
    expect(start).toBeDisabled();
    fireEvent.click(start);
    expect(state.openWithPrompt).not.toHaveBeenCalled();
  });

  it("the refusal names each sub-project with a link to its Overview", async () => {
    state.projects = [
      project,
      defaultProject,
      { ...project, id: "project-2", name: "Europe", parentId: project.id },
      { ...project, id: "project-3", name: "Beta GmbH", parentId: project.id },
    ];
    renderDashboard("/project/advanced");

    const refusal = screen.getByTestId("project-delete-has-sub-projects");
    expect(
      within(refusal).getAllByRole("button").map((link) => link.textContent),
    ).toEqual(["Beta GmbH", "Europe"]);

    fireEvent.click(within(refusal).getByRole("button", { name: "Europe" }));

    expect(state.setSelectedProjectId).toHaveBeenCalledWith("project-2");
    await waitFor(() =>
      expect(screen.getByLabelText("Current project route")).toHaveTextContent(/^\/project$/),
    );
  });

  it("the migration destination is the shared tree picker, without the project or anything under it", async () => {
    const holding = { ...project, id: "holding", name: "Northwind Holding", parentId: null };
    const launch = { ...project, parentId: holding.id };
    state.projects = [
      holding,
      launch,
      { ...project, id: "launch-eu", name: "Launch Europe", parentId: launch.id },
      { ...project, id: "beta", name: "Beta GmbH", parentId: holding.id },
      defaultProject,
    ];
    renderDashboard("/project/advanced", launch);

    const trigger = screen.getByRole("button", {
      name: "Proposed migration destination: Default Project",
    });
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    fireEvent.click(trigger);

    const rows = [
      ...document.querySelectorAll<HTMLButtonElement>("[data-project-tree-depth]"),
    ].map((row) => [row.textContent, row.getAttribute("data-project-tree-depth")]);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["Northwind Holding", "0"],
        ["Beta GmbH", "1"],
        ["Default Project", "0"],
      ]),
    );
    expect(rows.map(([name]) => name)).not.toContain("Client Launch");
    expect(rows.map(([name]) => name)).not.toContain("Launch Europe");

    fireEvent.click(screen.getByRole("button", { name: "Beta GmbH" }));
    expect(
      screen.getByRole("button", { name: "Proposed migration destination: Beta GmbH" }),
    ).toBeInTheDocument();
  });

  it("prevents a duplicate project title in the inline editor", async () => {
    state.projects = [
      project,
      { ...defaultProject, id: "project-2", name: "Existing Project" },
    ];
    renderDashboard("/project");

    expect(screen.queryByText("Project details")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Project name")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit project name" }));
    const nameInput = screen.getByLabelText("Project name");
    fireEvent.change(nameInput, { target: { value: " existing project " } });

    expect(
      screen.getByText("A project with this name already exists."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Save project name" }),
    ).toBeDisabled();
    expect(state.updateProject).not.toHaveBeenCalled();
  });

  it("opens header editors on double-click and keeps only one open", () => {
    renderDashboard("/project");

    fireEvent.doubleClick(screen.getByRole("heading", { name: project.name }));
    expect(screen.getByLabelText("Project name")).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByText(project.description));
    expect(screen.queryByLabelText("Project name")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Project description")).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByRole("heading", { name: project.name }));
    expect(
      screen.queryByLabelText("Project description"),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("Project name")).toBeInTheDocument();
  });

  it.each([
    "/project/agents",
    "/project/automations",
    "/project/automations/flows",
    "/project/automations/scheduled-tasks",
    "/project/manage",
    "/project/knowledge",
    "/project/knowledge/workspaces",
    "/project/knowledge/fold-sources",
    "/project/instructions",
    "/project/advanced",
  ])(
    "keeps project editing controls off %s",
    (route) => {
      renderDashboard(route);

      expect(
        screen.queryByRole("button", { name: "Change project avatar" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Edit project name" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Edit project description" }),
      ).not.toBeInTheDocument();
    },
  );

  it.each([
    "/project/agents",
    "/project/automations",
    "/project/automations/flows",
    "/project/automations/scheduled-tasks",
    "/project/manage",
    "/project/knowledge",
    "/project/knowledge/workspaces",
    "/project/knowledge/fold-sources",
    "/project/instructions",
    "/project/advanced",
  ])("hides the project identity block on %s", (route) => {
    renderDashboard(route);

    expect(
      screen.queryByLabelText(`Project avatar for ${project.name}`),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Manage Project")).not.toBeInTheDocument();
  });

  it("offers New project on the Overview, beside the project, and opens the create dialog", () => {
    renderDashboard("/project");

    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(screen.getByRole("dialog", { name: "Create Project" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("");
  });

  it("keeps the Default Project name immutable while allowing description editing", () => {
    renderDashboard("/project", defaultProject);

    const heading = screen.getByRole("heading", { name: "Default Project" });
    expect(screen.queryByRole("button", { name: "Edit project name" })).not.toBeInTheDocument();
    fireEvent.doubleClick(heading);
    expect(screen.queryByLabelText("Project name")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit project description" }));
    expect(screen.getByLabelText("Project description")).toBeInTheDocument();
  });

  it("saves inline project name and description changes", async () => {
    renderDashboard("/project");

    fireEvent.doubleClick(screen.getByRole("heading", { name: project.name }));
    fireEvent.change(screen.getByLabelText("Project name"), {
      target: { value: "Launch Two" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save project name" }),
    );
    await waitFor(() =>
      expect(state.updateProject).toHaveBeenCalledWith(
        state.gateway,
        project.id,
        { name: "Launch Two" },
      ),
    );

    fireEvent.doubleClick(screen.getByText(project.description));
    fireEvent.change(screen.getByLabelText("Project description"), {
      target: { value: "Second launch" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save project description" }),
    );
    await waitFor(() =>
      expect(state.updateProject).toHaveBeenCalledWith(
        state.gateway,
        project.id,
        { description: "Second launch" },
      ),
    );
    expect(state.refreshProjects).toHaveBeenCalledTimes(2);
  });

  it("searches and saves a project icon from the Overview header", async () => {
    renderDashboard("/project");

    fireEvent.click(screen.getByRole("button", { name: "Change project avatar" }));
    const iconsTab = await screen.findByRole("tab", { name: "Icons" });
    fireEvent.mouseDown(iconsTab, { button: 0, ctrlKey: false });
    const searchInput = screen.getByPlaceholderText("Search icons...");
    expect(screen.getByRole("option", { name: "Project" })).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "brain" } });
    expect(screen.getByRole("option", { name: "Brain" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Briefcase" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Brain" }));
    expect(state.setProjectAvatar).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(state.setProjectAvatar).toHaveBeenCalledWith(
        state.gateway,
        project.id,
        { kind: "icon", value: "lucide:brain" },
      ),
    );
    expect(state.refreshProjects).toHaveBeenCalledOnce();
  });

  it("can choose letters and a colour pair from the Overview Name and picture window", async () => {
    const toastSuccess = vi.spyOn(toast, "success");
    try {
      renderDashboard("/project");

      fireEvent.click(screen.getByRole("button", { name: "Change project avatar" }));
      fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Launch Renamed" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Letters" }), { target: { value: "CL" } });
      fireEvent.click(screen.getByRole("radio", { name: "Emerald" }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved."));
      expect(state.setProjectAvatar).toHaveBeenCalledWith(
        state.gateway,
        project.id,
        { kind: "initials", value: '{"text":"CL","color":"emerald"}' },
      );
      expect(state.updateProject).toHaveBeenCalledWith(state.gateway, project.id, { name: "Launch Renamed" });
      expect(toastSuccess).toHaveBeenCalledTimes(1);
    } finally {
      toastSuccess.mockRestore();
    }
  });

  it("reports a picture save failure only inside the window, not as a second toast", async () => {
    const toastError = vi.spyOn(toast, "error");
    state.setProjectAvatar.mockRejectedValueOnce(new Error("invalid_project_avatar_initials"));
    try {
      renderDashboard("/project");

      fireEvent.click(screen.getByRole("button", { name: "Change project avatar" }));
      fireEvent.click(await screen.findByRole("radio", { name: "Teal" }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/picture could not be saved: Please try again\./i);
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      toastError.mockRestore();
    }
  });

  it("infinitely reveals large job lists and bulk-moves selected jobs into the project", async () => {
    renderDashboard("/project/automations");

    expect(
      await screen.findByPlaceholderText("Search jobs"),
    ).toBeInTheDocument();
    expect(screen.getByText("Job 20")).toBeInTheDocument();
    expect(screen.queryByText("Job 21")).not.toBeInTheDocument();

    const list = screen.getByTestId("project-membership-list");
    expect(list).toHaveClass("scrollbar-none");
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 500 },
      scrollTop: { configurable: true, value: 450 },
    });
    fireEvent.scroll(list);
    await waitFor(() => expect(screen.getByText("Job 21")).toBeInTheDocument());
    expect(screen.getByText("Job 40")).toBeInTheDocument();
    expect(screen.queryByText("Job 41")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Next jobs page" }),
    ).not.toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText("Search jobs");
    fireEvent.change(searchInput, { target: { value: "Job 45" } });
    expect(await screen.findByText("Job 45")).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: "" } });
    expect(searchInput).toHaveValue("");
    fireEvent.scroll(list);
    await waitFor(() => expect(screen.getByText("Job 21")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Job 21" }));
    fireEvent.click(screen.getByRole("button", { name: "Move selected here" }));
    await waitFor(() =>
      expect(state.linkEntity).toHaveBeenCalledWith(
        state.gateway,
        project.id,
        "job",
        "job-21",
      ),
    );
  });
  describe("the project's membership tables open like the Projects tab", () => {
    it("heads a table with its heading, its count and one line, on the page's paint", async () => {
      renderDashboard("/project/automations");

      const header = await screen.findByTestId("project-section-header");
      expect(within(header).getByRole("heading", { level: 2, name: "Jobs in this project" })).toBeInTheDocument();
      expect(header).toHaveTextContent("1 of 45 assigned");
      expect(
        within(header).getByText(
          "Jobs assigned to this project. Moving a job here removes it from its previous project.",
        ),
      ).toBeInTheDocument();
      // The section is named by its heading, and nothing of it sticks or paints a band.
      const section = screen.getByRole("region", { name: "Jobs in this project" });
      expect(section).toContainElement(header);
      expect(screen.queryByTestId("project-knowledge-toolbar")).not.toBeInTheDocument();
      expect(section.querySelector(".sticky")).toBeNull();
    });

    it("draws the shell's shared search and keeps it to a long list", async () => {
      renderDashboard("/project/automations");

      const search = await screen.findByRole("searchbox", { name: "Search jobs" });
      expect(search.closest("[data-shell-search-field]")).not.toBeNull();
      expect(screen.getByTestId("project-list-toolbar")).toContainElement(search);
      // The table has no filter, so it draws none.
      expect(screen.queryByRole("group", { name: /^Show / })).not.toBeInTheDocument();

      // Flows is a short list (none here): the toolbar keeps its bulk controls and drops the search.
      fireEvent.mouseDown(screen.getByRole("tab", { name: /Flows/i }), { button: 0, ctrlKey: false });
      await waitFor(() =>
        expect(screen.getByLabelText("Current project route")).toHaveTextContent("/project/automations/flows"),
      );
      expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
      expect(screen.queryByTestId("project-list-toolbar")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Select loaded" })).toBeDisabled();
    });

    it("shows Select loaded alone until something is ticked, then the rest in the same first row of the card", async () => {
      renderDashboard("/project/automations");
      await screen.findByRole("searchbox", { name: "Search jobs" });

      const controls = screen.getByTestId("project-selection-controls");
      expect(screen.getByTestId("project-list-toolbar")).not.toContainElement(controls);
      expect(controls.nextElementSibling).toContainElement(screen.getByTestId("project-membership-list"));
      expect(within(controls).getAllByRole("button").map((button) => button.textContent)).toEqual(["Select loaded"]);
      expect(screen.queryByRole("button", { name: "Clear selected" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Move selected here" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("checkbox", { name: "Select Job 02" }));
      expect(screen.getByTestId("project-selection-controls")).toBe(controls);
      expect(within(controls).getByText("1 selected")).toBeInTheDocument();
      expect(within(controls).getAllByRole("button").map((button) => button.textContent)).toEqual([
        "Select loaded",
        "Clear selected",
        "Move selected here",
        "Remove selected",
      ]);

      fireEvent.click(within(controls).getByRole("button", { name: "Select loaded" }));
      expect(within(controls).getByText("20 selected")).toBeInTheDocument();
      expect(within(controls).getByRole("button", { name: "Select loaded" })).toBeDisabled();

      fireEvent.click(within(controls).getByRole("button", { name: "Clear selected" }));
      expect(within(controls).getAllByRole("button").map((button) => button.textContent)).toEqual(["Select loaded"]);
    });

    it("says an empty table is empty, under its heading and a zero count", async () => {
      renderDashboard("/project/automations/flows");

      const header = await screen.findByTestId("project-section-header");
      expect(within(header).getByRole("heading", { level: 2, name: "Flows in this project" })).toBeInTheDocument();
      expect(header).toHaveTextContent("0 of 0 assigned");
      expect(header).toHaveTextContent("Flows available to this project.");
      expect(screen.getByText("No flows found.")).toBeInTheDocument();
    });
  });
});
