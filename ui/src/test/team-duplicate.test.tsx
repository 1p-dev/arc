/** @vitest-environment jsdom */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamRefusalError, type Team } from "@/gateway/teamsApi";
import { makeTeam, renderTeamRoutes } from "./helpers/team-page-fixtures";

/**
 * Duplicate team (private-repo 1p/plans/arc/decisions/2026-nov/general.md, "A division or a team clones in one
 * step"): from a row's menu on the Teams page and from a team's Team actions menu, a sheet with one field, the copy's
 * name, suggested free of the names in the team's projects; Duplicate makes the copy and opens its page.
 */

const state = vi.hoisted(() => ({
  allProjects: false,
  teams: [] as unknown[],
  team: null as unknown,
  listTeams: vi.fn(),
  getTeam: vi.fn(),
  duplicateTeam: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: state.toastSuccess, error: vi.fn(), info: vi.fn() } }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: state.allProjects,
    scopeProjectId: state.allProjects ? undefined : "project-a",
    selectedProject: state.allProjects ? null : { id: "project-a", name: "Alpha Project" },
    projects: [
      { id: "project-a", name: "Alpha Project" },
      { id: "project-b", name: "Beta Project" },
    ],
    lastProjectId: "project-a",
    requireProjectId: () => (state.allProjects ? null : "project-a"),
    setAllProjects: vi.fn(),
    setSelectedProjectId: vi.fn(),
  }),
}));
vi.mock("@/gateway/teamsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/teamsApi")>()),
  listTeams: state.listTeams,
  getTeam: state.getTeam,
  duplicateTeam: state.duplicateTeam,
}));
const gateway = vi.hoisted(() => ({
  status: "connected",
  request: vi.fn(),
  on: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: "connected", error: null }) }));
vi.mock("@/monitors/hooks", async () => {
  const { ROSTER_AGENTS: agents } = await import("./helpers/team-page-fixtures");
  return { useAgentsMonitor: () => ({ data: { agents }, loading: false, error: null }) };
});
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: vi.fn(async () => undefined) } }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`, handleAvatarError: () => undefined }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => <p>Projects tab</p> }));

import Teams from "@/pages/Teams";
import TeamPage from "@/pages/teams/TeamPage";
import { suggestedCopyName } from "@/pages/teams/copy-name";

/** What `teams.duplicate` takes as a caller's own id: a UUID in lower case. */
const TEAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function team(id: string, name: string, projectIds = ["project-a"]): Team {
  return { ...makeTeam(), id, name, projectIds };
}

const where = () => screen.getByTestId("location");

/** Opens a menu by its button. The button is found before `act`: inside it nothing commits, so it never appears. */
async function openMenu(button: string) {
  const trigger = await screen.findByRole("button", { name: button });
  await act(async () => {
    fireEvent.keyDown(trigger, { key: "Enter" });
    await Promise.resolve();
  });
  return within(await screen.findByRole("menu"));
}

/** The Teams page, its row's menu open on Duplicate team…, and the sheet that opens. */
async function duplicateFromRow(name = "Research") {
  renderTeamRoutes("/manage/teams", <p>Team page</p>, <Teams />);
  const menu = await openMenu(`${name} actions`);
  fireEvent.click(menu.getByRole("menuitem", { name: "Duplicate team…" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Duplicate team" }));
  await sheet.findByLabelText("Name");
  return sheet;
}

beforeEach(() => {
  state.allProjects = false;
  state.teams = [team("t1", "Research"), team("t2", "Writers")];
  state.team = team("t1", "Research");
  state.listTeams.mockReset().mockImplementation(async () => state.teams);
  state.getTeam.mockReset().mockImplementation(async () => state.team);
  state.duplicateTeam.mockReset().mockResolvedValue(team("t-copy", "Research copy"));
  state.toastSuccess.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Duplicate team on the Teams page", () => {
  it("is in each row's menu, between Open and Delete team", async () => {
    renderTeamRoutes("/manage/teams", <p>Team page</p>, <Teams />);
    const menu = await openMenu("Research actions");
    expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Open", "Duplicate team…", "Delete team"]);
  });

  it("is greyed out in All projects with New team's reason", async () => {
    state.allProjects = true;
    renderTeamRoutes("/manage/teams", <p>Team page</p>, <Teams />);
    const item = (await openMenu("Research actions")).getByRole("menuitem", { name: /Duplicate team…/ });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent("Choose a project to create one");
  });

  it("suggests the team's name with copy after it", async () => {
    const sheet = await duplicateFromRow();
    expect(sheet.getByLabelText("Name")).toHaveValue("Research copy");
    expect(sheet.getByText(/the same agents as Research/)).toBeInTheDocument();
  });

  it("suggests copy 2, then copy 3, when a team in its projects has the name already", async () => {
    state.teams = [team("t1", "Research"), team("t3", "research COPY"), team("t4", "Research copy 2")];
    const sheet = await duplicateFromRow();
    expect(sheet.getByLabelText("Name")).toHaveValue("Research copy 3");
  });

  it("makes the copy with the name and the sheet's own id, opens the copy's page and says so", async () => {
    const sheet = await duplicateFromRow();
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "  Research Paris  " } });
    state.duplicateTeam.mockResolvedValue(team("t-copy", "Research Paris"));
    fireEvent.click(sheet.getByRole("button", { name: "Duplicate" }));
    await waitFor(() => expect(state.duplicateTeam).toHaveBeenCalledWith(gateway, "t1", { id: expect.stringMatching(TEAM_ID), name: "Research Paris" }));
    await waitFor(() => expect(where()).toHaveTextContent(/^\/manage\/teams\/t-copy$/));
    expect(state.toastSuccess).toHaveBeenCalledWith('Duplicated "Research" as "Research Paris"');
    expect(screen.queryByRole("dialog", { name: "Duplicate team" })).not.toBeInTheDocument();
  });

  it("shows the runtime's refusal of the name under the name field, and keeps the sheet open", async () => {
    const sentence = "Alpha Project already has a team named Research copy. Give the copy another name.";
    state.duplicateTeam.mockRejectedValue(new TeamRefusalError(sentence, "team_name_taken", "name"));
    const sheet = await duplicateFromRow();
    fireEvent.click(sheet.getByRole("button", { name: "Duplicate" }));
    const name = sheet.getByLabelText("Name");
    await waitFor(() => expect(name).toHaveAttribute("aria-invalid", "true"));
    expect(name).toHaveAccessibleDescription(sentence);
    expect(name).toHaveValue("Research copy");
    expect(where()).toHaveTextContent(/^\/manage\/teams$/);
    expect(state.toastSuccess).not.toHaveBeenCalled();
  });

  it("writes nothing when cancelled", async () => {
    const sheet = await duplicateFromRow();
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Duplicate team" })).not.toBeInTheDocument());
    expect(state.duplicateTeam).not.toHaveBeenCalled();
  });
});

describe("Duplicate team on a team's page", () => {
  it("is in the Team actions menu above Delete team, and Duplicate opens the copy's page", async () => {
    renderTeamRoutes("/manage/teams/t1", <TeamPage />);
    await screen.findByRole("heading", { level: 1, name: "Research" });
    const menu = await openMenu("Team actions");
    expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Duplicate team…", "Delete team"]);
    fireEvent.click(menu.getByRole("menuitem", { name: "Duplicate team…" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Duplicate team" }));
    expect(await sheet.findByLabelText("Name")).toHaveValue("Research copy");
    fireEvent.click(sheet.getByRole("button", { name: "Duplicate" }));
    await waitFor(() => expect(where()).toHaveTextContent(/^\/manage\/teams\/t-copy$/));
    expect(state.duplicateTeam).toHaveBeenCalledWith(gateway, "t1", { id: expect.stringMatching(TEAM_ID), name: "Research copy" });
  });
});

describe("the suggested name of a copy", () => {
  const research = { name: "Research", projectIds: ["project-a"] };

  it("is the name with copy after it, then copy 2, copy 3 and on", () => {
    expect(suggestedCopyName(research, [research])).toBe("Research copy");
    expect(suggestedCopyName(research, [research, { name: "Research copy", projectIds: ["project-a"] }])).toBe("Research copy 2");
  });

  it("counts only a team that shares a project with the one copied", () => {
    expect(suggestedCopyName(research, [{ name: "Research copy", projectIds: ["project-b"] }])).toBe("Research copy");
    expect(suggestedCopyName(research, [{ name: "Research copy", projectIds: ["project-b", "project-a"] }])).toBe("Research copy 2");
  });

  it("reads names as the runtime does: trimmed, whatever their case", () => {
    expect(suggestedCopyName(research, [{ name: "  RESEARCH COPY ", projectIds: ["project-a"] }])).toBe("Research copy 2");
  });

  it("stays within the name limit, shortening the name rather than the copy", () => {
    const long = { name: "n".repeat(80), projectIds: ["project-a"] };
    expect(suggestedCopyName(long, [long])).toBe(`${"n".repeat(75)} copy`);
    expect(suggestedCopyName(long, [long, { name: `${"n".repeat(75)} copy`, projectIds: ["project-a"] }])).toBe(`${"n".repeat(73)} copy 2`);
  });
});
