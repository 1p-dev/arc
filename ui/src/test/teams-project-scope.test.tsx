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
      lastProjectId: "project-a",
      requireProjectId: () => (concrete ? "project-a" : null),
      setAllProjects: vi.fn(),
      setSelectedProjectId: vi.fn(),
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
    data: { agents: [{ id: "lead", name: "Lead Agent", isDefault: false, sessions: { count: 0 } }] },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: () => undefined,
}));

vi.mock("@/components/ProjectScopedEmptyState", () => ({
  ProjectScopedEmptyState: ({ noun }: { noun: string }) => <div>No {noun} in this project</div>,
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import Teams from "@/pages/Teams";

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
    await screen.findByRole("heading", { name: "Alpha team" });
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
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Alpha team" })).not.toBeInTheDocument());
  });

  it("keeps the team and says why when the runtime refuses", async () => {
    state.deleteTeam.mockRejectedValue(new Error("There is no team t-a."));
    await confirmDelete();
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith('Couldn\'t delete "Alpha team"', expect.objectContaining({ description: "There is no team t-a." })));
    expect(screen.getByRole("heading", { name: "Alpha team" })).toBeInTheDocument();
  });
});

describe("Add member on the Teams list", () => {
  it("says why it is unavailable on the page, and as the button's description, at fifty members", async () => {
    const full: Team = {
      ...team("t-a", "Alpha team"),
      members: Array.from({ length: 50 }, (_, i) => ({ ...team("t-a", "Alpha team").members[0], agentId: `m${i}`, position: i })),
    };
    state.teamsByScope = { "project-a": [full], "*": [full] };
    renderPage();
    await screen.findByRole("heading", { name: "Alpha team" });
    const add = screen.getByRole("button", { name: "Add member" });
    expect(add).toBeDisabled();
    expect(screen.getByText("A team holds at most 50 members.")).toBeInTheDocument();
    expect(add).toHaveAccessibleDescription("A team holds at most 50 members.");
    expect(add).not.toHaveAttribute("title");
  });
});

describe("the Teams page follows the project on screen", () => {
  it("reads only the selected project's teams, asking the runtime by project", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "Alpha team" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Beta team" })).not.toBeInTheDocument();
    expect(state.listTeams).toHaveBeenCalledWith(gateway, "project-a");
    expect(screen.getByText(/Showing teams in Alpha Project/)).toBeInTheDocument();
  });

  it("reads every team in All projects, and New team is unavailable there with the reason", async () => {
    state.allProjects = true;
    renderPage();
    expect(await screen.findByRole("heading", { name: "Beta team" })).toBeInTheDocument();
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
    expect(await screen.findByRole("heading", { name: "Beta team" })).toBeInTheDocument();
    expect(state.listTeams).toHaveBeenCalledWith(gateway, undefined);
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(screen.getByRole("button", { name: "Create team" }));
    await waitFor(() => expect(state.createTeam).toHaveBeenCalledWith(gateway, { id: expect.stringMatching(TEAM_ID), name: "Gamma" }));
  });

  it("makes a new team in the project on screen and opens its Members tab", async () => {
    state.createTeam.mockResolvedValue(team("t-new", "Gamma"));
    renderPage();
    await screen.findByRole("heading", { name: "Alpha team" });
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "  Gamma  " } });
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "Writes things" } });
    fireEvent.click(screen.getByRole("button", { name: "Create team" }));
    await waitFor(() => expect(state.createTeam).toHaveBeenCalledWith(gateway, {
      id: expect.stringMatching(TEAM_ID),
      name: "Gamma",
      summary: "Writes things",
      projectIds: ["project-a"],
    }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/manage/teams/t-new/members"));
  });

  it("says none are in this project when other projects have teams", async () => {
    state.teamsByScope = { "project-a": [], "*": [team("t-b", "Beta team")] };
    renderPage();
    expect(await screen.findByText("No teams in this project")).toBeInTheDocument();
    expect(screen.queryByText("No teams yet")).not.toBeInTheDocument();
  });

  it("says there are no teams yet when there are none anywhere, and offers New team", async () => {
    state.teamsByScope = { "project-a": [], "*": [] };
    renderPage();
    expect(await screen.findByText("No teams yet")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New team" })).toHaveLength(2);
  });

  it("shows the runtime's sentence when the list cannot be read, with a way to try again", async () => {
    state.listTeams.mockRejectedValue(new Error("The teams store is not ready."));
    renderPage();
    expect(await screen.findByText(/Could not load teams: The teams store is not ready\./)).toBeInTheDocument();
    state.listTeams.mockResolvedValue([team("t-a", "Alpha team")]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Alpha team" })).toBeInTheDocument();
  });

  it("keeps the teams on screen through a connection blip that takes the scope away", async () => {
    const page = renderPage();
    await screen.findByRole("heading", { name: "Alpha team" });
    // The blip: the gateway is not connected, and Projects reads as off until the features return,
    // so the list's key moves from the project to every team.
    state.projectsEnabled = false;
    state.status = "connecting";
    page.rerenderPage();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Loading teams...")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Alpha team" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Beta team" })).not.toBeInTheDocument();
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

describe("the New team dialog", () => {
  async function openDialog() {
    renderPage();
    await screen.findByRole("heading", { name: "Alpha team" });
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    return within(await screen.findByRole("dialog"));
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
    const reopened = within(await screen.findByRole("dialog"));
    fireEvent.change(reopened.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(reopened.getByRole("button", { name: "Create team" }));
    await waitFor(() => expect(state.createTeam).toHaveBeenCalledTimes(3));
    expect(sent()[2]).toMatch(TEAM_ID);
    expect(sent()[2]).not.toBe(first);
  });

  it("caps the name and the summary at the contract's length", async () => {
    const dialog = await openDialog();
    expect(dialog.getByLabelText("Name")).toHaveAttribute("maxLength", "80");
    expect(dialog.getByLabelText("Summary")).toHaveAttribute("maxLength", "200");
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
    expect(dialog.getByLabelText("Name")).not.toHaveAttribute("aria-invalid");
  });

  it.each([
    ["a refusal that names no field", new TeamRefusalError("There is no project project-z.", "project_not_found")],
    ["a dropped frame", new TeamRefusalError("The connection closed.", "UNAVAILABLE", undefined, false)],
  ])("says %s for the dialog as a whole and marks no field", async (_case, refusal) => {
    state.createTeam.mockRejectedValue(refusal);
    const dialog = await openDialog();
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Gamma" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create team" }));
    expect(await dialog.findByText(refusal.message)).toBeInTheDocument();
    expect(dialog.getByLabelText("Name")).not.toHaveAttribute("aria-invalid");
    expect(dialog.getByLabelText("Summary")).not.toHaveAttribute("aria-invalid");
    expect(dialog.getByLabelText("Name")).toHaveValue("Gamma");
  });
});
