/** @vitest-environment jsdom */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Team } from "@/gateway/teamsApi";
import { cardOf, makeTeam, renderTeamRoutes } from "./helpers/team-page-fixtures";

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  status: "connected",
  rosterLoaded: true,
  answer: null as unknown,
  deleteTeam: vi.fn(),
  toastError: vi.fn(),
  handlers: new Map<string, (payload: unknown) => void>(),
  statusHandlers: [] as Array<(status: string) => void>,
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: state.projectsEnabled,
    ready: state.scopeReady,
    allProjects: state.allProjects,
    scopeProjectId: state.projectsEnabled && !state.allProjects ? "project-a" : undefined,
    selectedProject: state.allProjects ? null : { id: "project-a", name: "Alpha Project" },
    requireProjectId: () => (state.allProjects ? null : "project-a"),
  }),
}));
vi.mock("@/gateway/teamsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/teamsApi")>()),
  deleteTeam: state.deleteTeam,
}));
// The gateway answers every teams read: the real `getTeam` runs, refusal path included.
const gateway = vi.hoisted(() => ({
  status: "connected",
  request: vi.fn(),
  on: vi.fn((event: string, handler: (payload: unknown) => void) => {
    state.handlers.set(event, handler);
    return () => undefined;
  }),
  onStatus: vi.fn((handler: (status: string) => void) => {
    state.statusHandlers.push(handler);
    return () => undefined;
  }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: state.status, error: null }) }));
vi.mock("@/monitors/hooks", async () => {
  const { ROSTER_AGENTS: agents } = await import("./helpers/team-page-fixtures");
  return { useAgentsMonitor: () => ({ data: state.rosterLoaded ? { agents } : null, loading: !state.rosterLoaded, error: null }) };
});
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: vi.fn(async () => undefined) } }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: state.toastError } }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinitions: vi.fn(), useAssistDefinition: vi.fn() }));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`, handleAvatarError: () => undefined }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({
  EntityProjectsTab: (props: { entityType: string; entityId: string }) => <p data-testid="entity-projects">{props.entityType}:{props.entityId}</p>,
}));

import TeamPage from "@/pages/teams/TeamPage";

const renderAt = (path: string) => renderTeamRoutes(path, <TeamPage />);
const refusal = (code: string, message: string) => ({ ok: true, payload: { ok: false, code, message } });
/** The plain read of a team that is in no project on screen. */
const elsewhere = () => ({ ok: true, payload: { ok: true, team: { ...makeTeam(false), projectIds: ["project-b"] } } });

/** What the runtime answers `teams.get`: the team in project-a, or the refusal when it is not linked there. */
function answerTeams(scoped: () => unknown, plain: () => unknown = () => ({ ok: true, payload: { ok: true, team: makeTeam(false) } })) {
  gateway.request.mockImplementation(async (method: string, params: { projectId?: string }) =>
    method === "teams.get" ? (params.projectId ? scoped() : plain()) : { ok: true, payload: { ok: true } },
  );
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.status = "connected";
  state.rosterLoaded = true;
  state.handlers.clear();
  state.statusHandlers.length = 0;
  answerTeams(() => ({ ok: true, payload: { ok: true, team: makeTeam() } }));
  state.deleteTeam.mockReset().mockResolvedValue(undefined);
  state.toastError.mockReset();
});

afterEach(() => vi.clearAllMocks());

const getCalls = () => gateway.request.mock.calls.filter(([method]) => method === "teams.get");

describe("the team on screen and the project on screen", () => {
  it("reads nothing until the project scope is known", () => {
    state.scopeReady = false;
    renderAt("/manage/teams/t1");
    expect(screen.getByText("Loading project scope...")).toBeInTheDocument();
    expect(getCalls()).toHaveLength(0);
  });

  it("reads a deep-linked team that is not in the project without it, and says so", async () => {
    answerTeams(() => refusal("team_not_in_project", "Team Research is not in project project-a."), elsewhere);
    renderAt("/manage/teams/t1");
    expect(await screen.findByText(/This team is not in Alpha Project/)).toBeInTheDocument();
    expect(screen.queryByText("Could not open this team")).not.toBeInTheDocument();
    expect(screen.queryByText(/Not in Alpha Project/)).not.toBeInTheDocument();
    expect(getCalls().map(([, params]) => params)).toEqual([{ id: "t1", projectId: "project-a" }, { id: "t1" }]);
  });

  it("keeps the page when the project is unticked under it, and reads the team without the project", async () => {
    renderAt("/manage/teams/t1");
    await screen.findByText("Not in Alpha Project");
    answerTeams(() => refusal("team_not_in_project", "Team Research is not in project project-a."), elsewhere);
    act(() => state.handlers.get("projects.updated")?.({}));
    expect(await screen.findByText(/This team is not in Alpha Project/)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Research chart" })).toBeInTheDocument();
    expect(screen.queryByText("Not in Alpha Project")).not.toBeInTheDocument();
  });

  it("reads with the project again once a later answer has the team back in it", async () => {
    answerTeams(() => refusal("team_not_in_project", "Team Research is not in project project-a."), elsewhere);
    renderAt("/manage/teams/t1");
    await screen.findByText(/This team is not in Alpha Project/);
    answerTeams(() => ({ ok: true, payload: { ok: true, team: makeTeam() } }));
    act(() => state.handlers.get("projects.updated")?.({}));
    expect(await screen.findByText("Not in Alpha Project")).toBeInTheDocument();
    expect(screen.queryByText(/This team is not in Alpha Project/)).not.toBeInTheDocument();
  });

  it("does not go back and forth when the answers disagree", async () => {
    // The scoped read refuses while the plain read says the team is in the project.
    answerTeams(() => refusal("team_not_in_project", "Team Research is not in project project-a."));
    renderAt("/manage/teams/t1");
    await screen.findByText(/This team is not in Alpha Project/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(getCalls()).toHaveLength(2);
  });

  it("shows the runtime's sentence for a team that is not there, through the real refusal", async () => {
    answerTeams(() => refusal("team_not_found", "There is no team t9. List the teams to find its id."));
    renderAt("/manage/teams/t9");
    expect(await screen.findByText("Could not open this team")).toBeInTheDocument();
    expect(screen.getByText("There is no team t9. List the teams to find its id.")).toBeInTheDocument();
  });

  it("keeps the team on screen when a refresh fails", async () => {
    renderAt("/manage/teams/t1");
    await screen.findByText("Lead Agent");
    answerTeams(() => ({ ok: false, error: { code: "UNAVAILABLE", message: "The store is busy." } }));
    act(() => state.handlers.get("teams.changed")?.({ teamIds: ["t1"] }));
    // The refresh and its one retry both fail; then the query holds the error beside the team.
    await waitFor(() => expect(getCalls()).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("list", { name: "Research chart" })).toBeInTheDocument();
    expect(screen.queryByText("Could not open this team")).not.toBeInTheDocument();
  });

  it("keeps the team on screen when it has just left the project and the read without it fails", async () => {
    renderAt("/manage/teams/t1");
    await screen.findByText("Not in Alpha Project");
    answerTeams(
      () => refusal("team_not_in_project", "Team Research is not in project project-a."),
      () => ({ ok: false, error: { code: "UNAVAILABLE", message: "The store is busy." } }),
    );
    act(() => state.handlers.get("projects.updated")?.({}));
    // The scoped read is refused; the read without the project fails, and again on its one retry.
    await waitFor(() => expect(getCalls()).toHaveLength(4));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getCalls().slice(2).map(([, params]) => params)).toEqual([{ id: "t1" }, { id: "t1" }]);
    expect(screen.getByRole("list", { name: "Research chart" })).toBeInTheDocument();
    expect(screen.queryByText("Could not open this team")).not.toBeInTheDocument();
    expect(screen.getByText(/This team is not in Alpha Project/)).toBeInTheDocument();
    // What the scoped read said about the project is not shown outside it.
    expect(screen.queryByText("Not in Alpha Project")).not.toBeInTheDocument();
  });
});

describe("All projects, the projects tab and the tab paths", () => {
  it("reads the team without a project in All projects, and shows no project warnings", async () => {
    state.allProjects = true;
    renderAt("/manage/teams/t1");
    await screen.findByText("Helper Agent");
    expect(getCalls().map(([, params]) => params)).toEqual([{ id: "t1" }]);
    expect(screen.queryByText(/Not in/)).not.toBeInTheDocument();
    expect(screen.queryByText(/This team is not in/)).not.toBeInTheDocument();
  });

  it("is the shared projects tab, for entity type team", async () => {
    renderAt("/manage/teams/t1/projects");
    expect(await screen.findByTestId("entity-projects")).toHaveTextContent("team:t1");
  });

  it("sends an unknown tab to the chart at the bare path", async () => {
    renderAt("/manage/teams/t1/nope");
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/teams\/t1$/));
  });
});

describe("the page reads again when the runtime says something changed", () => {
  it.each([
    ["teams.changed", () => state.handlers.get("teams.changed")?.({ teamIds: ["t1"] })],
    ["projects.updated", () => state.handlers.get("projects.updated")?.({})],
    ["a reconnect", () => state.statusHandlers.forEach((handler) => handler("connected"))],
  ])("on %s", async (_name, fire) => {
    renderAt("/manage/teams/t1");
    await screen.findByText("Lead Agent");
    const renamed: Team = { ...makeTeam(), name: "Inquiry" };
    answerTeams(() => ({ ok: true, payload: { ok: true, team: renamed } }));
    act(() => fire());
    expect(await screen.findByRole("heading", { name: "Inquiry" })).toBeInTheDocument();
  });
});

describe("the roster and the connection", () => {
  it("draws members neutrally while the agents load, never as missing, and Add member waits", async () => {
    state.rosterLoaded = false;
    renderAt("/manage/teams/t1/members");
    await screen.findAllByText("lead");
    expect(screen.queryByText(/no longer exists/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add member" })).toBeDisabled();
    expect(screen.getByText("Loading the agents…")).toBeInTheDocument();
  });

  it("leaves Projects for the chart when Projects is off", async () => {
    state.projectsEnabled = false;
    renderAt("/manage/teams/t1/projects");
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/teams\/t1$/));
  });

  it("keeps the team, and the field being typed in, through a connection blip that takes the scope away", async () => {
    const page = renderAt("/manage/teams/t1/members");
    await screen.findAllByText("Lead Agent");
    const title = within(document.querySelector<HTMLElement>('[data-team-member-editor="helper"]')!).getByLabelText("Title");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Half typed" } });
    // The blip: the gateway is not connected, and Projects reads as off until the features return.
    state.projectsEnabled = false;
    state.status = "connecting";
    page.rerenderPage();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Loading the team")).not.toBeInTheDocument();
    expect(title).toBeInTheDocument();
    expect(title).toHaveValue("Half typed");
  });

  it("stays on Projects through a connection blip, which clears the features for a moment", async () => {
    state.projectsEnabled = false;
    state.status = "connecting";
    renderAt("/manage/teams/t1/projects");
    expect(screen.getByTestId("location")).toHaveTextContent("/manage/teams/t1/projects");
  });
});

describe("deleting the team from its page", () => {
  async function confirmDelete() {
    renderAt("/manage/teams/t1");
    await screen.findByText("Lead Agent");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Team actions" }), { key: "Enter" });
      await Promise.resolve();
    });
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Delete team/ }));
    const dialog = await screen.findByRole("alertdialog", { name: 'Delete "Research"?' });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete team" }));
  }

  it("asks, deletes and goes back to Teams", async () => {
    await confirmDelete();
    await waitFor(() => expect(state.deleteTeam).toHaveBeenCalledWith(gateway, "t1"));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/teams$/));
  });

  it("stays and says why when the runtime refuses", async () => {
    state.deleteTeam.mockRejectedValue(new Error("There is no team t1."));
    await confirmDelete();
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith('Couldn\'t delete "Research"', expect.objectContaining({ description: "There is no team t1." })));
    expect(screen.getByTestId("location")).toHaveTextContent("/manage/teams/t1");
    expect(cardOf("lead")).toBeInTheDocument();
  });
});
