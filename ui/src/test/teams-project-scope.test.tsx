/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamRefusalError, type Team } from "@/gateway/teamsApi";

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  status: "connected",
  teamsByScope: {} as Record<string, unknown>,
  listTeams: vi.fn(),
  createTeam: vi.fn(),
  deleteTeam: vi.fn(),
  toastError: vi.fn(),
  linkEntity: vi.fn(),
  setAllProjects: vi.fn(),
  setSelectedProjectId: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: state.toastError } }));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => {
    const concrete = state.scopeReady && state.projectsEnabled && !state.allProjects;
    return {
      enabled: state.projectsEnabled,
      ready: state.scopeReady,
      allProjects: state.allProjects,
      scopeProjectId: concrete ? "project-a" : undefined,
      selectedProject: state.allProjects ? null : { id: "project-a", name: "Alpha Project" },
      projects: [
        { id: "project-a", name: "Alpha Project" },
        { id: "project-b", name: "Beta Project" },
      ],
      lastProjectId: "project-a",
      requireProjectId: () => (concrete ? "project-a" : null),
      setAllProjects: state.setAllProjects,
      setSelectedProjectId: state.setSelectedProjectId,
    };
  },
}));

vi.mock("@/gateway/teamsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/teamsApi")>()),
  listTeams: state.listTeams,
  createTeam: state.createTeam,
  deleteTeam: state.deleteTeam,
}));

const gateway = vi.hoisted(() => ({
  status: "connected",
  request: vi.fn(),
  on: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: state.status, error: null }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({
    data: {
      agents: [
        { id: "lead", name: "Lead Agent", isDefault: false, sessions: { count: 0 } },
        { id: "helper", name: "Helper Agent", isDefault: false, sessions: { count: 0 } },
      ],
    },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/monitors/projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/projects")>()),
  linkEntity: state.linkEntity,
}));
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: vi.fn(async () => undefined) } }));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: () => undefined,
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import Teams from "@/pages/Teams";

/** A team's row on the list, found by its link, whose name starts with the team's. */
const rowLink = (name: string) => screen.findByRole("link", { name: new RegExp(`^${name}`) });
const queryRowLink = (name: string) => screen.queryByRole("link", { name: new RegExp(`^${name}`) });

function team(id: string, name: string): Team {
  return {
    id,
    name,
    summary: "",
    description: "",
    createdAt: "",
    updatedAt: "",
    members: [{ agentId: "lead", role: "manager", title: "Head", summary: "", description: "", reportsTo: null, position: 0, inProject: true }],
    projectIds: ["project-a"],
  };
}

/** What `teams.create` takes as a caller's own id: a UUID in lower case. */
const TEAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function Where() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

/** The page with a fresh query cache. `rerenderPage` draws it again with a new element, so it reads its mocked hooks afresh. */
function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={0}>
        <MemoryRouter initialEntries={["/manage/teams"]}>
          <Where />
          <Routes>
            <Route path="/manage/teams" element={<Teams />} />
            <Route path="/manage/teams/:teamId" element={<p>Team page</p>} />
            <Route path="/manage/teams/:teamId/:tab" element={<p>Team page</p>} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
  const result = render(tree());
  return { ...result, rerenderPage: () => result.rerender(tree()) };
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.status = "connected";
  state.teamsByScope = { "project-a": [team("t-a", "Alpha team")], "*": [team("t-a", "Alpha team"), team("t-b", "Beta team")] };
  state.listTeams.mockReset().mockImplementation(async (_gateway: unknown, projectId?: string) => state.teamsByScope[projectId ?? "*"]);
  state.createTeam.mockReset();
  state.deleteTeam.mockReset().mockImplementation(async (_gateway: unknown, id: string) => {
    for (const scope of Object.keys(state.teamsByScope)) {
      state.teamsByScope[scope] = (state.teamsByScope[scope] as Team[]).filter((row) => row.id !== id);
    }
  });
  state.toastError.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("deleting a team from the Teams page", () => {
  async function confirmDelete() {
    renderPage();
    await rowLink("Alpha team");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Alpha team actions" }), { key: "Enter" });
      await Promise.resolve();
    });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Delete team/ }));
    const dialog = await screen.findByRole("alertdialog", { name: 'Delete "Alpha team"?' });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete team" }));
  }

  it("asks, deletes, and the team leaves the page", async () => {
    await confirmDelete();
    await waitFor(() => expect(state.deleteTeam).toHaveBeenCalledWith(gateway, "t-a"));
    await waitFor(() => expect(queryRowLink("Alpha team")).not.toBeInTheDocument());
  });

  it("keeps the team and says why when the runtime refuses", async () => {
    state.deleteTeam.mockRejectedValue(new Error("There is no team t-a."));
    await confirmDelete();
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith('Couldn\'t delete "Alpha team"', expect.objectContaining({ description: "There is no team t-a." })));
    expect(await rowLink("Alpha team")).toBeInTheDocument();
  });
});

describe("the Teams list is rows", () => {
  it("one a team, with its summary, its count and how many members are not in the project, and no chart or member actions", async () => {
    const research: Team = {
      ...team("t-a", "Alpha team"),
      summary: "Finds things out",
      members: [
        ...team("t-a", "Alpha team").members,
        { agentId: "helper", role: "worker", title: "", summary: "", description: "", reportsTo: null, position: 1, inProject: false },
        { agentId: "gone", role: "worker", title: "", summary: "", description: "", reportsTo: null, position: 2, inProject: true },
      ],
    };
    state.teamsByScope = { "project-a": [research], "*": [research] };
    renderPage();
    const row = await rowLink("Alpha team");
    expect(row).toHaveTextContent("Finds things out");
    expect(row).toHaveTextContent("3 members");
    expect(row).toHaveTextContent("1 not in Alpha Project · 1 missing");
    expect(screen.queryByRole("button", { name: "Add member" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: /chart/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Add to/)).not.toBeInTheDocument();
  });

  it("opens the team when its row is pressed", async () => {
    renderPage();
    fireEvent.click(await rowLink("Alpha team"));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/teams\/t-a$/));
  });

  it("names each team's projects in All projects, and checks no member against a project", async () => {
    state.allProjects = true;
    state.teamsByScope["*"] = [team("t-a", "Alpha team"), { ...team("t-b", "Beta team"), projectIds: ["project-a", "project-b"] }];
    renderPage();
    expect(await rowLink("Beta team")).toHaveTextContent("In Alpha Project, Beta Project");
    expect(screen.queryByText(/not in/)).not.toBeInTheDocument();
  });
});

describe("the Teams page follows the project on screen", () => {
  it("reads only the selected project's teams, asking the runtime by project", async () => {
    renderPage();
    expect(await rowLink("Alpha team")).toBeInTheDocument();
    expect(queryRowLink("Beta team")).not.toBeInTheDocument();
    expect(state.listTeams).toHaveBeenCalledWith(gateway, "project-a");
    expect(screen.getByText(/Showing teams in Alpha Project/)).toBeInTheDocument();
  });

  it("reads every team in All projects, and New team is unavailable there with the reason", async () => {
    state.allProjects = true;
    renderPage();
    expect(await rowLink("Beta team")).toBeInTheDocument();
    expect(state.listTeams).toHaveBeenCalledWith(gateway, undefined);
    const button = screen.getByRole("button", { name: "New team" });
    expect(button).toBeDisabled();
    fireEvent.focus(button.parentElement!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Choose a project to create one");
  });

  it("reads every team with Projects off, and New team makes one with no project named", async () => {
    state.projectsEnabled = false;
    state.createTeam.mockResolvedValue(team("t-new", "Gamma"));
    renderPage();
    expect(await rowLink("Beta team")).toBeInTheDocument();
    expect(state.listTeams).toHaveBeenCalledWith(gateway, undefined);
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "New team" }));
    expect(sheet.queryByText(/It will be in/)).not.toBeInTheDocument();
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(sheet.getByRole("button", { name: "Create team" }));
    await waitFor(() => expect(state.createTeam).toHaveBeenCalledWith(gateway, { id: expect.stringMatching(TEAM_ID), name: "Gamma" }));
  });

  it("makes a new team in the sheet, in the project on screen, with all its words in one call, and opens its page", async () => {
    state.createTeam.mockResolvedValue(team("t-new", "Gamma"));
    renderPage();
    await rowLink("Alpha team");
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "New team" }));
    expect(sheet.getByText(/It will be in Alpha Project\./)).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Create team" })).toBeDisabled();
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "  Gamma  " } });
    fireEvent.change(sheet.getByLabelText("Summary"), { target: { value: "Writes things" } });
    fireEvent.change(sheet.getByLabelText("Notes for agents (markdown)"), { target: { value: "Drafts and edits." } });
    fireEvent.click(sheet.getByRole("button", { name: "Create team" }));
    await waitFor(() => expect(state.createTeam).toHaveBeenCalledWith(gateway, {
      id: expect.stringMatching(TEAM_ID),
      name: "Gamma",
      summary: "Writes things",
      description: "Drafts and edits.",
      projectIds: ["project-a"],
    }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/teams\/t-new$/));
  });

  it("puts focus back on New team when its sheet is cancelled, though the press that opened it focused nothing", async () => {
    renderPage();
    await rowLink("Alpha team");
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "New team" }));
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "New team" })).toHaveFocus());
  });

  it("writes nothing when the new team's sheet is cancelled", async () => {
    renderPage();
    await rowLink("Alpha team");
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "New team" }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New team" })).not.toBeInTheDocument());
    expect(state.createTeam).not.toHaveBeenCalled();
  });

  it("says none are in this project when other projects have teams", async () => {
    state.teamsByScope = { "project-a": [], "*": [team("t-b", "Beta team")] };
    renderPage();
    expect(await screen.findByText("No teams in this project")).toBeInTheDocument();
    expect(screen.queryByText("No teams yet")).not.toBeInTheDocument();
  });

  it("offers New team and Add existing... in a project with none, and New team gives focus back to it", async () => {
    // It offered Add... and Switch to Default Project only, so a project with no teams had no way to make one,
    // and then Switch, which had nothing to do with teams (operator, 2026-11-12).
    state.teamsByScope = { "project-a": [], "*": [team("t-b", "Beta team")] };
    renderPage();
    expect(await screen.findByText("No teams in this project")).toBeInTheDocument();
    expect(screen.getByText("Make one, or add existing teams to this project.")).toBeInTheDocument();
    const addExisting = screen.getByRole("button", { name: "Add existing…" });
    const row = within(addExisting.parentElement!);
    expect(row.getAllByRole("button").map((button) => button.textContent)).toEqual(["New team", "Add existing…"]);
    const newTeam = row.getByRole("button", { name: "New team" });
    fireEvent.click(newTeam);
    const sheet = within(await screen.findByRole("dialog", { name: "New team" }));
    expect(sheet.getByText(/It will be in Alpha Project\./)).toBeInTheDocument();
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(newTeam).toHaveFocus());
  });

  it("adds an existing team to the project on screen in place, and never changes the project", async () => {
    const beta = { ...team("t-b", "Beta team"), projectIds: ["project-b"] };
    state.teamsByScope = { "project-a": [], "*": [beta] };
    state.linkEntity.mockReset().mockImplementation(async (_gateway: unknown, projectId: string) => {
      const linked = { ...beta, projectIds: [...beta.projectIds, projectId] };
      state.teamsByScope = { "project-a": [linked], "*": [linked] };
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Add existing…" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Add existing teams" }));
    const box = await sheet.findByRole("checkbox", { name: /^Beta team/ });
    expect(sheet.getByText("Beta Project")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/teams$/);
    fireEvent.click(box);
    fireEvent.click(sheet.getByRole("button", { name: "Add team" }));
    await waitFor(() => expect(state.linkEntity).toHaveBeenCalledWith(gateway, "project-a", "team", "t-b"));
    expect(await rowLink("Beta team")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Add existing teams" })).not.toBeInTheDocument();
    expect(state.setAllProjects).not.toHaveBeenCalled();
    expect(state.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("says there are no teams yet when there are none anywhere, and offers one New team", async () => {
    state.teamsByScope = { "project-a": [], "*": [] };
    renderPage();
    expect(await screen.findByText("No teams yet")).toBeInTheDocument();
    // The empty state's, not the header's as well: a phone showed both at once (roll 33).
    const newTeam = screen.getByRole("button", { name: "New team" });
    expect(newTeam.closest("[data-assist-surface]")).not.toBeNull();
    fireEvent.click(newTeam);
    const sheet = within(await screen.findByRole("dialog", { name: "New team" }));
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(newTeam).toHaveFocus());
  });

  it("leaves the header's New team out of a project with none, whose empty state has its own", async () => {
    state.teamsByScope = { "project-a": [], "*": [team("t-b", "Beta team")] };
    renderPage();
    expect(await screen.findByText("No teams in this project")).toBeInTheDocument();
    const newTeam = screen.getByRole("button", { name: "New team" });
    expect(newTeam.closest("[data-assist-surface]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Add existing…" }).parentElement).toContainElement(newTeam);
  });

  it("brings the header's New team back as soon as the project has a team", async () => {
    const beta = { ...team("t-b", "Beta team"), projectIds: ["project-b"] };
    state.teamsByScope = { "project-a": [], "*": [beta] };
    state.linkEntity.mockReset().mockImplementation(async (_gateway: unknown, projectId: string) => {
      const linked = { ...beta, projectIds: [...beta.projectIds, projectId] };
      state.teamsByScope = { "project-a": [linked], "*": [linked] };
    });
    renderPage();
    const addExisting = await screen.findByRole("button", { name: "Add existing…" });
    expect(screen.getAllByRole("button", { name: "New team" })).toHaveLength(1);
    fireEvent.click(addExisting);
    const sheet = within(await screen.findByRole("dialog", { name: "Add existing teams" }));
    fireEvent.click(await sheet.findByRole("checkbox", { name: /^Beta team/ }));
    fireEvent.click(sheet.getByRole("button", { name: "Add team" }));
    expect(await rowLink("Beta team")).toBeInTheDocument();
    const newTeam = screen.getByRole("button", { name: "New team" });
    expect(newTeam.closest("[data-assist-surface]")).toBeNull();
    expect(newTeam).toBeEnabled();
  });

  it("keeps the header's New team, disabled, where the empty state has none: no teams in All projects", async () => {
    state.allProjects = true;
    state.teamsByScope = { "*": [] };
    renderPage();
    expect(await screen.findByText("No teams yet")).toBeInTheDocument();
    const newTeam = screen.getByRole("button", { name: "New team" });
    expect(newTeam.closest("[data-assist-surface]")).toBeNull();
    expect(newTeam).toBeDisabled();
  });

  it("shows the runtime's sentence when the list cannot be read, with a way to try again", async () => {
    state.listTeams.mockRejectedValue(new Error("The teams store is not ready."));
    renderPage();
    expect(await screen.findByText(/Could not load teams: The teams store is not ready\./)).toBeInTheDocument();
    state.listTeams.mockResolvedValue([team("t-a", "Alpha team")]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await rowLink("Alpha team")).toBeInTheDocument();
  });

  it("keeps the teams on screen through a connection blip that takes the scope away", async () => {
    const page = renderPage();
    await rowLink("Alpha team");
    // The blip: the gateway is not connected, and Projects reads as off until the features return,
    // so the list's key moves from the project to every team.
    state.projectsEnabled = false;
    state.status = "connecting";
    page.rerenderPage();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Loading teams...")).not.toBeInTheDocument();
    expect(queryRowLink("Alpha team")).toBeInTheDocument();
    expect(queryRowLink("Beta team")).not.toBeInTheDocument();
    expect(state.listTeams).toHaveBeenCalledTimes(1);
  });

  it("says it is loading while the list is on its way", async () => {
    state.listTeams.mockReturnValue(new Promise(() => undefined));
    renderPage();
    expect(await screen.findByText("Loading teams...")).toBeInTheDocument();
  });

  it("reads nothing until the project scope is known", () => {
    state.scopeReady = false;
    renderPage();
    expect(screen.getByText("Loading project scope...")).toBeInTheDocument();
    expect(state.listTeams).not.toHaveBeenCalled();
  });
});

describe("the New team sheet", () => {
  async function openDialog() {
    renderPage();
    await rowLink("Alpha team");
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    return within(await screen.findByRole("dialog", { name: "New team" }));
  }

  it("sends one team id for every submit from one opening, and a new one when it opens again", async () => {
    // A dropped answer: the team may have been made, so a retry must name the same one.
    state.createTeam.mockRejectedValue(new TeamRefusalError("The connection closed.", "UNAVAILABLE", undefined, false));
    const dialog = await openDialog();
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create team" }));
    expect(await dialog.findByText("The connection closed.")).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Create team" }));
    await waitFor(() => expect(state.createTeam).toHaveBeenCalledTimes(2));
    const sent = () => state.createTeam.mock.calls.map(([, input]) => (input as { id?: string }).id);
    const [first, again] = sent();
    expect(first).toMatch(TEAM_ID);
    expect(again).toBe(first);

    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    const reopened = within(await screen.findByRole("dialog", { name: "New team" }));
    fireEvent.change(reopened.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(reopened.getByRole("button", { name: "Create team" }));
    await waitFor(() => expect(state.createTeam).toHaveBeenCalledTimes(3));
    expect(sent()[2]).toMatch(TEAM_ID);
    expect(sent()[2]).not.toBe(first);
  });

  it("caps the name, the summary and the description at the contract's length", async () => {
    const dialog = await openDialog();
    expect(dialog.getByLabelText("Name")).toHaveAttribute("maxLength", "80");
    expect(dialog.getByLabelText("Summary")).toHaveAttribute("maxLength", "200");
    expect(dialog.getByLabelText("Notes for agents (markdown)")).toHaveAttribute("maxLength", "4000");
  });

  it("keeps both fields' text on a refusal that names the summary, and marks only the summary", async () => {
    const sentence = "The summary is too long: it can be at most 200 characters. Shorten it and try again.";
    state.createTeam.mockRejectedValue(new TeamRefusalError(sentence, "team_text_invalid", "summary"));
    const dialog = await openDialog();
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.change(dialog.getByLabelText("Summary"), { target: { value: "Writes things" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create team" }));
    const summary = dialog.getByLabelText("Summary");
    await waitFor(() => expect(summary).toHaveAttribute("aria-invalid", "true"));
    expect(summary).toHaveAccessibleDescription(sentence);
    expect(summary).toHaveValue("Writes things");
    expect(dialog.getByLabelText("Name")).toHaveValue("Gamma");
    expect(dialog.getByLabelText("Name")).toHaveAttribute("aria-invalid", "false");
  });

  it.each([
    ["a refusal that names no field", new TeamRefusalError("There is no project project-z.", "project_not_found")],
    ["a dropped frame", new TeamRefusalError("The connection closed.", "UNAVAILABLE", undefined, false)],
  ])("says %s above the buttons and marks no field", async (_case, refusal) => {
    state.createTeam.mockRejectedValue(refusal);
    const dialog = await openDialog();
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create team" }));
    expect(await dialog.findByText(refusal.message)).toBeInTheDocument();
    expect(dialog.getByLabelText("Name")).toHaveAttribute("aria-invalid", "false");
    expect(dialog.getByLabelText("Summary")).toHaveAttribute("aria-invalid", "false");
    expect(dialog.getByLabelText("Name")).toHaveValue("Gamma");
  });
});
