/** @vitest-environment jsdom */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamRefusalError, type Team } from "@/gateway/teamsApi";
import { makeTeam, member, nodeOf, openPicker, openerOf, renderTeamRoutes, rowOf } from "./helpers/team-page-fixtures";

const state = vi.hoisted(() => ({
  mobile: false,
  team: null as unknown,
  getTeam: vi.fn(),
  setTeamMember: vi.fn(),
  removeTeamMember: vi.fn(),
  updateTeam: vi.fn(),
  bulkUpdate: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", async () => {
  const { PROJECTS: projects } = await import("./helpers/team-page-fixtures");
  return {
    useProject: () => ({
      enabled: true,
      ready: true,
      allProjects: false,
      scopeProjectId: "project-a",
      selectedProject: { id: "project-a", name: "Alpha Project" },
      projects,
      requireProjectId: () => "project-a",
    }),
  };
});
vi.mock("@/gateway/teamsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/teamsApi")>()),
  getTeam: state.getTeam,
  setTeamMember: state.setTeamMember,
  removeTeamMember: state.removeTeamMember,
  updateTeam: state.updateTeam,
}));
vi.mock("@/gateway/contextConnectionsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/contextConnectionsApi")>()),
  bulkUpdateContextConnections: state.bulkUpdate,
}));
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: vi.fn(async () => undefined) } }));
const gateway = vi.hoisted(() => ({ status: "connected", request: vi.fn(), on: vi.fn((_event: string, _handler: (payload: unknown) => void) => () => undefined), onStatus: vi.fn(() => () => undefined) }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: "connected", error: null }) }));
vi.mock("@/monitors/hooks", async () => {
  const { ROSTER_AGENTS: agents } = await import("./helpers/team-page-fixtures");
  return { useAgentsMonitor: () => ({ data: { agents }, loading: false, error: null }) };
});
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));
vi.mock("sonner", () => ({ toast: { success: state.toastSuccess, error: state.toastError, info: state.toastInfo } }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`, handleAvatarError: () => undefined }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({
  EntityProjectsTab: (props: { entityType: string; entityId: string }) => <p data-testid="entity-projects">{props.entityType}:{props.entityId}</p>,
}));

import TeamPage from "@/pages/teams/TeamPage";

const renderAt = (path = "/manage/teams/t1") => renderTeamRoutes(path, <TeamPage />);
const current = () => state.team as Team;

async function openMember(agentId: string) {
  fireEvent.click(await waitFor(() => openerOf(agentId)));
  return within(await screen.findByRole("dialog", { name: "Edit member" }));
}

async function openRowMenu(name: string) {
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("button", { name: `${name} actions` }), { key: "Enter" });
    await Promise.resolve();
  });
  return within(await screen.findByRole("menu"));
}

/** What the runtime sends when a team changes: the page reads it again. */
function teamsChanged() {
  const handler = gateway.on.mock.calls.find(([event]) => event === "teams.changed")?.[1] as (payload: unknown) => void;
  act(() => handler({ teamIds: ["t1"] }));
}

/** Radix listens for a press outside a sheet from the task after it opens. */
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Keeps a sheet on screen after it is dismissed, as one that slides out would: Radix keeps an
 * element mounted while its computed animation changes on close, which jsdom never computes. The
 * sheet's portal layer and its content report an exit animation once the content reads closed.
 */
function holdSheetsOnTheirWayOut() {
  const real = window.getComputedStyle.bind(window);
  const closed = (element: Element) =>
    (element.matches("[data-player-one-modal-layer]") ? element.querySelector('[role="dialog"]') : element)
      ?.getAttribute("data-state") === "closed";
  return vi.spyOn(window, "getComputedStyle").mockImplementation((element: Element, pseudo?: string | null) => {
    const style = real(element, pseudo);
    if (!element.matches('[role="dialog"], [data-player-one-modal-layer]')) return style;
    return new Proxy(style, {
      get: (target, prop) => {
        if (prop === "animationName") return closed(element) ? "sheet-out" : "none";
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
}

/** The project notice above the members; throws until it is there, so `waitFor` waits for it. */
function projectNotice(): HTMLElement {
  const notice = document.querySelector<HTMLElement>("[data-team-project-notice]");
  if (!notice) throw new Error("no project notice");
  return notice;
}

const save = (sheet: ReturnType<typeof within>, name = "Save") => fireEvent.click(sheet.getByRole("button", { name }));

beforeEach(() => {
  state.mobile = false;
  state.team = makeTeam();
  state.getTeam.mockReset().mockImplementation(async () => state.team);
  state.setTeamMember.mockReset().mockImplementation(async (_g: unknown, _id: string, input: { agentId: string }) => {
    const existing = current().members.find((m) => m.agentId === input.agentId);
    const members = existing
      ? current().members.map((m) => (m.agentId === input.agentId ? { ...m, ...input } : m))
      : [...current().members, member(input.agentId, { ...input, position: current().members.length })];
    state.team = { ...current(), members };
    return state.team;
  });
  state.removeTeamMember.mockReset().mockImplementation(async (_g: unknown, _id: string, agentId: string) => {
    state.team = { ...current(), members: current().members.filter((m) => m.agentId !== agentId) };
    return state.team;
  });
  state.updateTeam.mockReset().mockImplementation(async (_g: unknown, _id: string, input: Partial<Team>) => {
    state.team = { ...current(), ...input };
    return state.team;
  });
  state.bulkUpdate.mockReset().mockResolvedValue({ ok: true, projectIds: ["project-a"], results: [], summary: { total: 1, updated: 1, unchanged: 0, failed: 0 } });
  state.toastError.mockReset();
  state.toastSuccess.mockReset();
  state.toastInfo.mockReset();
});

afterEach(() => vi.clearAllMocks());

describe("a member is a row", () => {
  it("with its role, who it reports to, its title and its summary", async () => {
    renderAt();
    await waitFor(() => rowOf("helper"));
    const helper = within(rowOf("helper"));
    expect(helper.getByText("Helper Agent")).toBeInTheDocument();
    expect(helper.getByText("Worker")).toBeInTheDocument();
    expect(helper.getByText("Reports to Lead Agent")).toBeInTheDocument();
    expect(helper.getByText("Fact checker · Checks each claim")).toBeInTheDocument();
    expect(within(rowOf("lead")).getByText("Manager")).toBeInTheDocument();
    expect(within(rowOf("lead")).queryByText(/Reports to/)).not.toBeInTheDocument();
    expect(state.getTeam).toHaveBeenCalledWith(gateway, "t1", "project-a");
  });

  it("names who a member reports to only when that one is in the team, as the chart draws it", async () => {
    // Older data: helper reports to an agent outside the team, which the chart puts on the top row.
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => (m.agentId === "helper" ? { ...m, reportsTo: "beta" } : m)) };
    renderAt();
    await waitFor(() => rowOf("helper"));
    expect(within(rowOf("helper")).queryByText(/Reports to/)).not.toBeInTheDocument();
    expect(within(rowOf("gone")).getByText("Reports to Lead Agent")).toBeInTheDocument();
  });

  it("opens the member's sheet, and the same member in the chart opens the same sheet", async () => {
    renderAt();
    let sheet = await openMember("helper");
    expect(sheet.getByText("Helper Agent")).toBeInTheDocument();
    expect(sheet.getByLabelText("Title")).toHaveValue("Fact checker");
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    fireEvent.click(nodeOf("helper"));
    sheet = within(await screen.findByRole("dialog", { name: "Edit member" }));
    expect(sheet.getByText("Helper Agent")).toBeInTheDocument();
    expect(sheet.getByLabelText("Title")).toHaveValue("Fact checker");
  });

  it("shows a member whose agent no longer exists as missing, not hidden", async () => {
    renderAt();
    await waitFor(() => rowOf("gone"));
    expect(within(rowOf("gone")).getByText("Missing")).toBeInTheDocument();
    expect(within(rowOf("gone")).getByText("This agent no longer exists.")).toBeInTheDocument();
    expect(within(rowOf("gone")).queryByText(/Not in/)).not.toBeInTheDocument();
    const menu = await openRowMenu("gone");
    expect(menu.queryByRole("menuitem", { name: /Open agent/ })).not.toBeInTheDocument();
    expect(menu.getByRole("menuitem", { name: /Remove from team/ })).toBeInTheDocument();
  });

  it("shows no description of its own: the member's notes are for agents, in its sheet", async () => {
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => (m.agentId === "helper" ? { ...m, description: "Give it every **claim** to check." } : m)) };
    renderAt();
    await waitFor(() => rowOf("helper"));
    expect(within(rowOf("helper")).getByText("Fact checker · Checks each claim")).toBeInTheDocument();
    expect(rowOf("helper")).not.toHaveTextContent(/every/);
  });
});

describe("the team's header", () => {
  it("shows the name and the summary and not the description, which is for agents", async () => {
    state.team = { ...makeTeam(), description: "## Sources\n\nReads the sources a brief names." };
    renderAt();
    expect(await screen.findByRole("heading", { level: 1, name: "Research" })).toBeInTheDocument();
    expect(screen.getByText("Finds things out")).toBeInTheDocument();
    expect(screen.queryByText(/Reads the sources/)).not.toBeInTheDocument();
    expect(screen.queryByText(/## Sources/)).not.toBeInTheDocument();
  });

  it.each([
    ["two projects", ["project-a", "project-b"], "Member of 2 projects.", "Alpha Project, Beta Project"],
    ["one project", ["project-a"], "Member of 1 project.", "Alpha Project"],
    ["no project", [], "Not in any project.", null],
  ])("says under the summary how many projects the team is in, with Change, for %s", async (_case, projectIds, words, title) => {
    state.team = { ...makeTeam(), projectIds };
    renderAt();
    const heading = await screen.findByRole("heading", { level: 1, name: "Research" });
    const line = document.querySelector<HTMLElement>("[data-team-projects]")!;
    // In the header, right after the summary, in the summary's muted paragraph.
    expect(heading.parentElement).toContainElement(line);
    expect(line.parentElement).toHaveTextContent(new RegExp(`^Finds things out${words.replace(".", "\\.")} Change the team's projects$`));
    expect(line).toHaveTextContent(`${words} Change`);
    if (title) expect(line).toHaveAttribute("title", title);
    else expect(line).not.toHaveAttribute("title");
    // No chips: the names are only in the title, and on the Projects tab.
    expect(within(line).queryByText("Alpha Project")).not.toBeInTheDocument();
    fireEvent.click(within(line).getByRole("button", { name: "Change the team's projects" }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/manage/teams/t1/projects"));
    expect(await screen.findByTestId("entity-projects")).toHaveTextContent("team:t1");
  });
});

describe("the chart", () => {
  it("draws each member under whoever it reports to, and holds no project action", async () => {
    renderAt();
    const chart = await screen.findByRole("list", { name: "Research chart" });
    const reports = within(chart).getByRole("list", { name: "Reports to Lead Agent" });
    expect([...reports.querySelectorAll("[data-team-chart-node]")].map((el) => el.getAttribute("data-team-chart-node"))).toEqual(["helper", "gone"]);
    const panel = chart.closest<HTMLElement>("[data-team-chart-panel]")!;
    // Its one button that is not a member is Full page.
    const others = within(panel).getAllByRole("button").filter((button) => !button.hasAttribute("data-team-chart-node"));
    expect(others.map((button) => button.getAttribute("aria-label"))).toEqual(["Full page"]);
    expect(within(panel).queryByText(/Not in/)).not.toBeInTheDocument();
    // The panel carries no heading on screen; a screen reader still hears its name.
    expect(screen.getByRole("region", { name: "Reporting chart" })).toBe(panel);
    expect(within(panel).queryByRole("heading")).not.toBeInTheDocument();
  });

  it("says no one reports to anyone yet, rather than repeat the list", async () => {
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => ({ ...m, reportsTo: null })) };
    renderAt();
    expect(await screen.findByText("No one reports to anyone yet. Open a member and set Reports to.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Research chart" })).not.toBeInTheDocument();
  });

  it("is not there when the team has no members", async () => {
    state.team = { ...makeTeam(), members: [] };
    renderAt();
    expect(await screen.findByText("No members yet")).toBeInTheDocument();
    expect(document.querySelector("[data-team-chart-panel]")).toBeNull();
  });

  it("is indented lines on a phone, each nested list named for whose reports it holds", async () => {
    state.mobile = true;
    renderAt();
    const nested = await screen.findByRole("list", { name: "Reports to Lead Agent" });
    expect([...nested.querySelectorAll("[data-team-chart-node]")].map((el) => el.getAttribute("data-team-chart-node"))).toEqual(["helper", "gone"]);
  });
});

describe("the member sheet writes on Save", () => {
  it("writes only the changed fields in one call, and Cancel writes nothing", async () => {
    renderAt();
    let sheet = await openMember("helper");
    expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Editor" } });
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledTimes(1));
    expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", title: "Editor" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    expect(await within(rowOf("helper")).findByText("Editor · Checks each claim")).toBeInTheDocument();
    expect(state.toastSuccess).not.toHaveBeenCalled();

    sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Summary"), { target: { value: "Something else" } });
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    expect(state.setTeamMember).toHaveBeenCalledTimes(1);
  });

  it("opens again with what is stored, not what a cancelled sheet held", async () => {
    renderAt();
    let sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Half typed" } });
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    sheet = await openMember("helper");
    expect(sheet.getByLabelText("Title")).toHaveValue("Fact checker");
  });

  it("keeps the sheet and what was typed on a refusal, under the field it names", async () => {
    const sentence = "The title must be one line of text without control or text-direction characters. Remove them and try again.";
    state.setTeamMember.mockRejectedValue(new TeamRefusalError(sentence, "team_text_invalid", "title"));
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Senior editor" } });
    fireEvent.change(sheet.getByLabelText("Summary"), { target: { value: "Edits" } });
    save(sheet);
    const title = sheet.getByLabelText("Title");
    await waitFor(() => expect(title).toHaveAttribute("aria-invalid", "true"));
    expect(title).toHaveValue("Senior editor");
    expect(title).toHaveAccessibleDescription(sentence);
    expect(sheet.getByLabelText("Summary")).toHaveValue("Edits");
    expect(sheet.getByLabelText("Summary")).toHaveAttribute("aria-invalid", "false");
    expect(screen.getByRole("dialog", { name: "Edit member" })).toBeInTheDocument();
  });

  it("says a refusal that names no field above the buttons, and Save can be pressed again", async () => {
    state.setTeamMember.mockRejectedValue(new TeamRefusalError("There is no team t1. List the teams to find its id.", "team_not_found"));
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Editor" } });
    save(sheet);
    expect(await sheet.findByText("There is no team t1. List the teams to find its id.")).toBeInTheDocument();
    expect(sheet.getByLabelText("Title")).toHaveAttribute("aria-invalid", "false");
    expect(sheet.getByLabelText("Title")).toHaveValue("Editor");
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledTimes(2));
  });

  it("caps each field at the contract's length", async () => {
    renderAt();
    const sheet = await openMember("helper");
    expect(sheet.getByLabelText("Title")).toHaveAttribute("maxLength", "80");
    expect(sheet.getByLabelText("Summary")).toHaveAttribute("maxLength", "200");
    expect(sheet.getByLabelText("Notes for agents (markdown)")).toHaveAttribute("maxLength", "4000");
    fireEvent.click(sheet.getByRole("radio", { name: "Other" }));
    expect(sheet.getByLabelText("Other role")).toHaveAttribute("maxLength", "40");
  });

  it("closes, and says so, when its member leaves the team meanwhile", async () => {
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Half typed" } });
    state.team = { ...current(), members: current().members.filter((m) => m.agentId !== "helper") };
    teamsChanged();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    expect(state.toastInfo).toHaveBeenCalledWith("Helper Agent is no longer in Research.");
    expect(state.setTeamMember).not.toHaveBeenCalled();
  });
});

describe("closing the member sheet", () => {
  it("is not done by a press outside while it holds a change, though a press outside closes it when it holds none", async () => {
    renderAt();
    await openMember("helper");
    await nextTask();
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());

    const sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Half typed" } });
    await nextTask();
    fireEvent.pointerDown(document.body);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("dialog", { name: "Edit member" })).toBeInTheDocument();
    expect(sheet.getByLabelText("Title")).toHaveValue("Half typed");
    expect(state.setTeamMember).not.toHaveBeenCalled();
  });

  it("is not done by Escape or the cross while its save is on its way", async () => {
    let finish: (team: Team) => void = () => undefined;
    state.setTeamMember.mockImplementation(() => new Promise<Team>((resolve) => { finish = resolve; }));
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Editor" } });
    save(sheet);
    await waitFor(() => expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled());
    expect(sheet.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(sheet.getByRole("button", { name: "Close" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("dialog", { name: "Edit member" })).toBeInTheDocument();
    await act(async () => finish({ ...current(), members: current().members.map((m) => (m.agentId === "helper" ? { ...m, title: "Editor" } : m)) }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
  });

  it("puts focus back on the member's row", async () => {
    renderAt();
    const opener = await waitFor(() => openerOf("helper"));
    act(() => opener.focus());
    fireEvent.click(opener);
    const sheet = within(await screen.findByRole("dialog", { name: "Edit member" }));
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(openerOf("helper")).toHaveFocus());
  });

  it("puts focus on the member's row when the press that opened it focused nothing, as in Safari, not on the page body", async () => {
    renderAt();
    // openMember clicks without focusing, so the page body holds focus as the sheet opens.
    const sheet = await openMember("helper");
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(openerOf("helper")).toHaveFocus());
  });

  it("says nothing when its member leaves after it was dismissed, while it is still on its way out", async () => {
    const spy = holdSheetsOnTheirWayOut();
    try {
      renderAt();
      const sheet = await openMember("helper");
      fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
      // Dismissed but still on screen.
      await waitFor(() => expect(document.querySelector('[role="dialog"][data-state="closed"]')).not.toBeNull());
      state.team = { ...current(), members: current().members.filter((m) => m.agentId !== "helper") };
      teamsChanged();
      await waitFor(() => expect(document.querySelector('[data-team-member-row="helper"]')).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(state.toastInfo).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("puts focus on the member's row when the sheet came from the row's menu, which has gone", async () => {
    renderAt();
    await waitFor(() => rowOf("helper"));
    const menu = await openRowMenu("Helper Agent");
    fireEvent.click(menu.getByRole("menuitem", { name: /Edit member/ }));
    await screen.findByRole("dialog", { name: "Edit member" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    await waitFor(() => expect(openerOf("helper")).toHaveFocus());
  });

  it("stays open, and says nothing, when its member leaves while its save is on its way", async () => {
    let finish: (team: Team) => void = () => undefined;
    state.setTeamMember.mockImplementation(() => new Promise<Team>((resolve) => { finish = resolve; }));
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Editor" } });
    save(sheet);
    await waitFor(() => expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled());
    const before = current();
    state.team = { ...before, members: before.members.filter((m) => m.agentId !== "helper") };
    teamsChanged();
    await waitFor(() => expect(document.querySelector('[data-team-member-row="helper"]')).toBeNull());
    expect(screen.getByRole("dialog", { name: "Edit member" })).toBeInTheDocument();
    // The save lands as it was pressed: setting a member adds it back.
    await act(async () => finish({ ...before, members: before.members.map((m) => (m.agentId === "helper" ? { ...m, title: "Editor" } : m)) }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.toastInfo).not.toHaveBeenCalled();
  });
});

describe("the role control", () => {
  it("offers Manager, Worker and Specialist whatever role is stored, so a worker becomes a manager in one press", async () => {
    renderAt();
    const sheet = await openMember("helper");
    const role = sheet.getByRole("group", { name: "Role" });
    expect(within(role).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Manager", "Worker", "Specialist", "Other"]);
    expect(within(role).getByRole("radio", { name: "Worker" })).toBeChecked();
    expect(role).toHaveAccessibleDescription("A manager may change this team. Otherwise a role only guides.");
    fireEvent.click(within(role).getByRole("radio", { name: "Manager" }));
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", role: "manager" }));
  });

  it("opens on Other with its text for a stored role that is none of the three, and still offers the three", async () => {
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => (m.agentId === "helper" ? { ...m, role: "reviewer" } : m)) };
    renderAt();
    const sheet = await openMember("helper");
    const role = sheet.getByRole("group", { name: "Role" });
    expect(within(role).getByRole("radio", { name: "Other" })).toBeChecked();
    expect(sheet.getByLabelText("Other role")).toHaveValue("reviewer");
    for (const name of ["Manager", "Worker", "Specialist"]) expect(within(role).getByRole("radio", { name })).not.toBeChecked();
  });

  it("takes any other word under Other and stores it as typed, and cannot be saved while it is empty", async () => {
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.click(sheet.getByRole("radio", { name: "Other" }));
    expect(sheet.getByText("Give the role a name, or choose one above.")).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(sheet.getByLabelText("Other role"), { target: { value: "Fact Reviewer" } });
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", role: "Fact Reviewer" }));
  });

  it("reads a stored role in any case as its word, and a save that left it alone does not rewrite it", async () => {
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => (m.agentId === "lead" ? { ...m, role: " Manager " } : m)) };
    renderAt();
    const sheet = await openMember("lead");
    expect(sheet.getByRole("radio", { name: "Manager" })).toBeChecked();
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Lead" } });
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledTimes(1));
    expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "lead", title: "Lead" });
  });
});

describe("adding a member", () => {
  it("writes the agent, its role and who it reports to in one call, and leaves its place to the runtime", async () => {
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Add member" }));
    expect(sheet.getByRole("button", { name: "Add member" })).toBeDisabled();
    fireEvent.click(sheet.getByRole("button", { name: "Agent Choose an agent" }));
    let picker = within(openPicker());
    for (const name of ["Public Bot", "Engram", "Passthrough", "Lead Agent", "Helper Agent"]) expect(picker.queryByText(name)).not.toBeInTheDocument();
    fireEvent.click(picker.getByText("Beta Agent"));
    fireEvent.click(sheet.getByRole("button", { name: "Reports to No one" }));
    picker = within(openPicker());
    fireEvent.click(picker.getByText("Lead Agent"));
    expect(sheet.getByRole("radio", { name: "Worker" })).toBeChecked();
    save(sheet, "Add member");
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledTimes(1));
    expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "beta", role: "worker", reportsTo: "lead" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add member" })).not.toBeInTheDocument());
  });

  it("cannot be saved once the chosen agent has joined the team meanwhile, so no member is written over", async () => {
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Add member" }));
    fireEvent.click(sheet.getByRole("button", { name: "Agent Choose an agent" }));
    fireEvent.click(within(openPicker()).getByText("Beta Agent"));
    expect(sheet.getByRole("button", { name: "Add member" })).toBeEnabled();
    // Beta joins as a manager elsewhere (another tab, the assistant) while the sheet is open.
    state.team = { ...current(), members: [...current().members, member("beta", { role: "manager", position: 3, inProject: true })] };
    teamsChanged();
    await waitFor(() => expect(sheet.getByRole("button", { name: "Add member" })).toBeDisabled());
    expect(sheet.getByRole("button", { name: "Agent Choose an agent" })).toBeInTheDocument();
    expect(state.setTeamMember).not.toHaveBeenCalled();
  });

  it("is unavailable at fifty members, and says so", async () => {
    state.team = { ...makeTeam(), members: Array.from({ length: 50 }, (_, i) => member(`m${i}`, { position: i })) };
    renderAt();
    const add = await screen.findByRole("button", { name: "Add member" });
    expect(add).toBeDisabled();
    expect(screen.getByText("A team holds at most 50 members.")).toBeInTheDocument();
    expect(add).toHaveAccessibleDescription("A team holds at most 50 members.");
  });

  it("says on the page, not only on hover, that every agent that can join is already in the team", async () => {
    state.team = { ...makeTeam(), members: ["lead", "helper", "beta"].map((id, i) => member(id, { position: i, inProject: true })) };
    renderAt();
    const add = await screen.findByRole("button", { name: "Add member" });
    expect(add).toBeDisabled();
    expect(screen.getByText("Every agent that can join is already in this team.")).toBeInTheDocument();
    expect(add).toHaveAccessibleDescription("Every agent that can join is already in this team.");
    expect(add).not.toHaveAttribute("title");
  });
});

describe("reports to", () => {
  it("offers only the team's managers, matched in any case, never the member itself, and No one", async () => {
    // Beta is a manager in another case; gone is a specialist and helper a worker.
    state.team = { ...makeTeam(), members: [...makeTeam().members, member("beta", { role: " Manager ", position: 3, inProject: true })] };
    renderAt();
    let sheet = await openMember("helper");
    fireEvent.click(sheet.getByRole("button", { name: "Reports to Lead Agent" }));
    let picker = within(openPicker());
    expect(picker.getByText("No one")).toBeInTheDocument();
    expect(picker.getByText("Lead Agent")).toBeInTheDocument();
    expect(picker.getByText("Beta Agent")).toBeInTheDocument();
    expect(picker.queryByText("gone")).not.toBeInTheDocument();
    expect(picker.queryByText("Helper Agent")).not.toBeInTheDocument();
    fireEvent.click(picker.getByText("Beta Agent"));
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", reportsTo: "beta" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());

    sheet = await openMember("lead");
    fireEvent.click(sheet.getByRole("button", { name: "Reports to No one" }));
    picker = within(openPicker());
    expect(picker.getByText("Beta Agent")).toBeInTheDocument();
    expect(picker.queryByText("Lead Agent")).not.toBeInTheDocument();
  });

  it("leaves out a manager below the member, which would close a loop, and No one stays", async () => {
    state.team = {
      ...makeTeam(),
      members: [
        member("lead", { role: "manager", position: 0, inProject: true }),
        member("beta", { role: "manager", reportsTo: "lead", position: 1, inProject: true }),
        member("helper", { reportsTo: "lead", position: 2, inProject: true }),
      ],
    };
    renderAt();
    let sheet = await openMember("lead");
    const reports = sheet.getByRole("button", { name: "Reports to No one" });
    expect(reports).toBeEnabled();
    fireEvent.click(reports);
    expect(within(openPicker()).queryByText("Beta Agent")).not.toBeInTheDocument();
    expect(within(openPicker()).getByText("No one")).toBeInTheDocument();
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());

    sheet = await openMember("helper");
    fireEvent.click(sheet.getByRole("button", { name: "Reports to Lead Agent" }));
    fireEvent.click(within(openPicker()).getByText("No one"));
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", reportsTo: null }));
  });

  it("is greyed out and reads Add a manager when the team has no manager, editing or adding", async () => {
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => ({ ...m, role: "worker", reportsTo: null })) };
    renderAt();
    const sheet = await openMember("helper");
    expect(sheet.getByRole("button", { name: "Reports to Add a manager" })).toBeDisabled();
    expect(sheet.getByText("Only a manager can be reported to. Give another member the manager role first.")).toBeInTheDocument();
    expect(sheet.queryByRole("button", { name: /^Reports to No one/ })).not.toBeInTheDocument();
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const adding = within(await screen.findByRole("dialog", { name: "Add member" }));
    expect(adding.getByRole("button", { name: "Reports to Add a manager" })).toBeDisabled();
  });

  it("is greyed out for the team's only manager, which has no one to report to", async () => {
    renderAt();
    const sheet = await openMember("lead");
    expect(sheet.getByRole("button", { name: "Reports to Add a manager" })).toBeDisabled();
  });

  it("keeps a member who reports to someone who is not a manager, says so, and a save that leaves it writes no reportsTo", async () => {
    state.team = {
      ...makeTeam(),
      members: [
        member("lead", { role: "manager", position: 0, inProject: true }),
        member("beta", { role: "worker", position: 1, inProject: true }),
        member("helper", { title: "Fact checker", reportsTo: "beta", position: 2, inProject: true }),
      ],
    };
    renderAt();
    const sheet = await openMember("helper");
    const reports = sheet.getByRole("button", { name: "Reports to Beta Agent" });
    expect(reports).toBeEnabled();
    expect(reports).toHaveAccessibleDescription("Not a manager");
    expect(sheet.getByText("Not a manager")).toBeInTheDocument();
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Editor" } });
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledTimes(1));
    expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", title: "Editor" });
  });
});

describe("the notes for agents", () => {
  it("are the team's description, written in markdown in Edit team with a preview, and saved", async () => {
    state.team = { ...makeTeam(), description: "Reads the sources a brief names." };
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Edit team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Edit team" }));
    const notes = sheet.getByLabelText("Notes for agents (markdown)");
    expect(notes).toHaveValue("Reads the sources a brief names.");
    expect(notes).toHaveAccessibleDescription("The team's remit, read by agents choosing who does the work.");
    expect(notes).toHaveAttribute("maxLength", "4000");
    expect(sheet.queryByLabelText("Description")).not.toBeInTheDocument();
    fireEvent.change(notes, { target: { value: "## Sources\n\n- Read **each** one" } });

    // The preview is the app's markdown editor, read only, loaded on first use.
    fireEvent.click(sheet.getByRole("radio", { name: "Preview" }));
    const preview = await waitFor(() => {
      const box = document.querySelector<HTMLElement>("[data-agent-notes-preview]");
      expect(box).toHaveTextContent("Sources");
      return box!;
    }, { timeout: 15_000 });
    // Drawn, not shown as written: the marks are gone and the words stay.
    expect(preview).toHaveTextContent("Read each one");
    expect(preview.textContent).not.toMatch(/##|\*\*/);
    expect(sheet.queryByLabelText("Notes for agents (markdown)")).not.toBeInTheDocument();

    fireEvent.click(sheet.getByRole("radio", { name: "Markdown" }));
    expect(sheet.getByLabelText("Notes for agents (markdown)")).toHaveValue("## Sources\n\n- Read **each** one");
    save(sheet);
    await waitFor(() => expect(state.updateTeam).toHaveBeenCalledWith(gateway, "t1", { description: "## Sources\n\n- Read **each** one" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit team" })).not.toBeInTheDocument());
    expect(screen.queryByText(/Sources/)).not.toBeInTheDocument();
  });

  it("show the runtime's refusal under the field and keep what was typed", async () => {
    const sentence = "The description is too long: it can be at most 4000 characters. Shorten it and try again.";
    state.updateTeam.mockRejectedValue(new TeamRefusalError(sentence, "team_text_invalid", "description"));
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Edit team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Edit team" }));
    fireEvent.change(sheet.getByLabelText("Notes for agents (markdown)"), { target: { value: "Too much" } });
    save(sheet);
    const notes = sheet.getByLabelText("Notes for agents (markdown)");
    await waitFor(() => expect(notes).toHaveAttribute("aria-invalid", "true"));
    expect(notes).toHaveAccessibleDescription(`The team's remit, read by agents choosing who does the work. ${sentence}`);
    expect(notes).toHaveValue("Too much");
  });

  it("are a member's description too, in its sheet, with a preview, and saved", async () => {
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => (m.agentId === "helper" ? { ...m, description: "Checks claims." } : m)) };
    renderAt();
    const sheet = await openMember("helper");
    const notes = sheet.getByLabelText("Notes for agents (markdown)");
    expect(notes).toHaveValue("Checks claims.");
    expect(notes).toHaveAccessibleDescription("This agent's role in the team, read by agents choosing who does the work.");
    expect(sheet.queryByLabelText("Description")).not.toBeInTheDocument();
    fireEvent.change(notes, { target: { value: "Give it **every** claim." } });
    fireEvent.click(sheet.getByRole("radio", { name: "Preview" }));
    await waitFor(() => expect(document.querySelector("[data-agent-notes-preview]")).toHaveTextContent("Give it every claim."), { timeout: 15_000 });
    fireEvent.click(sheet.getByRole("radio", { name: "Markdown" }));
    save(sheet);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", description: "Give it **every** claim." }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    expect(rowOf("helper")).not.toHaveTextContent(/every/);
  });

  // Notes an agent wrote may carry a tracking picture (operator, 2026-11-07, for agent and email text): the preview
  // shows it as a chip naming it and never loads it.
  it("never load a picture from the web in the preview", async () => {
    state.team = { ...makeTeam(), description: "![pixel](https://tracker.example/open.gif?id=1)\n\nReads the sources." };
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Edit team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Edit team" }));
    fireEvent.click(sheet.getByRole("radio", { name: "Preview" }));
    const preview = await waitFor(() => {
      const box = document.querySelector<HTMLElement>("[data-agent-notes-preview]");
      expect(box).toHaveTextContent("Reads the sources.");
      return box!;
    }, { timeout: 15_000 });
    expect(preview.querySelector("img")).toBeNull();
    expect(within(preview).getByText(/Image: pixel/)).toBeInTheDocument();
  });

  it("say so when there is nothing to preview", async () => {
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Edit team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Edit team" }));
    fireEvent.click(sheet.getByRole("radio", { name: "Preview" }));
    expect(sheet.getByText("Nothing to preview yet.")).toBeInTheDocument();
  });
});

describe("removing a member", () => {
  it("asks first from the row's menu, and Keep in team removes nothing", async () => {
    renderAt();
    await waitFor(() => rowOf("helper"));
    const menu = await openRowMenu("Helper Agent");
    fireEvent.click(menu.getByRole("menuitem", { name: /Remove from team/ }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove Helper Agent from Research?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep in team" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(state.removeTeamMember).not.toHaveBeenCalled();
  });

  it("removes on confirmation and puts focus on the member now in its place", async () => {
    renderAt();
    await waitFor(() => rowOf("helper"));
    const menu = await openRowMenu("Helper Agent");
    fireEvent.click(menu.getByRole("menuitem", { name: /Remove from team/ }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from team" }));
    await waitFor(() => expect(state.removeTeamMember).toHaveBeenCalledWith(gateway, "t1", "helper"));
    await waitFor(() => expect(document.querySelector('[data-team-member-row="helper"]')).toBeNull());
    await waitFor(() => expect(openerOf("gone")).toHaveFocus());
  });

  it("puts focus on Add member after removing the last member", async () => {
    state.team = { ...makeTeam(), members: [member("lead", { role: "manager", inProject: true })] };
    renderAt();
    await waitFor(() => rowOf("lead"));
    const menu = await openRowMenu("Lead Agent");
    fireEvent.click(menu.getByRole("menuitem", { name: /Remove from team/ }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from team" }));
    await waitFor(() => expect(state.removeTeamMember).toHaveBeenCalledWith(gateway, "t1", "lead"));
    expect(await screen.findByText("No members yet")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add member" })).toHaveFocus());
  });

  it("removes from the sheet's foot after asking, closes the sheet and says nothing more", async () => {
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.click(sheet.getByRole("button", { name: "Remove from team" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from team" }));
    await waitFor(() => expect(state.removeTeamMember).toHaveBeenCalledWith(gateway, "t1", "helper"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit member" })).not.toBeInTheDocument());
    await waitFor(() => expect(document.querySelector('[data-team-member-row="helper"]')).toBeNull());
    expect(state.toastInfo).not.toHaveBeenCalled();
    expect(state.setTeamMember).not.toHaveBeenCalled();
  });
});

describe("members outside the selected project", () => {
  it("are named with the project: in the count, on their rows and in the one notice", async () => {
    renderAt();
    await waitFor(() => rowOf("helper"));
    expect(document.querySelector("[data-section-count]")).toHaveTextContent("2 of 3 in Alpha Project");
    expect(within(rowOf("helper")).getByText("Not in Alpha Project")).toBeInTheDocument();
    expect(within(rowOf("lead")).queryByText(/Not in/)).not.toBeInTheDocument();
    const notice = document.querySelector<HTMLElement>("[data-team-project-notice]")!;
    expect(notice).toHaveTextContent(
      "Helper Agent is not in Alpha Project, so Player One won't pick it for work handed off there. Adding an agent brings its main Memory Space and its own Workspace.",
    );
    expect(within(notice).getByRole("button", { name: "Add Helper Agent to Alpha Project" })).toBeInTheDocument();
  });

  it("are all added by the notice's one press, in one call with the exact request", async () => {
    state.team = { ...makeTeam(), members: [...makeTeam().members, member("beta", { position: 3, inProject: false })] };
    renderAt();
    const notice = await waitFor(() => projectNotice());
    expect(notice).toHaveTextContent("Helper Agent and Beta Agent are not in Alpha Project, so Player One won't pick them for work handed off there.");
    fireEvent.click(within(notice).getByRole("button", { name: "Add both to Alpha Project" }));
    await waitFor(() => expect(state.bulkUpdate).toHaveBeenCalledTimes(1));
    // Exactly what the Project page's Agents panel sends: the gateway refuses any `bulk_update`
    // that names `confirmPublicWrite`, so nothing else may ride along.
    expect(state.bulkUpdate).toHaveBeenCalledWith(gateway, { project: "project-a", agentIds: ["helper", "beta"], membershipAction: "ensure" });
    await waitFor(() => expect(state.toastSuccess).toHaveBeenCalledWith("Added Helper Agent and Beta Agent to Alpha Project"));
  });

  it("are counted, not named, past three", async () => {
    state.team = {
      ...makeTeam(),
      members: ["lead", "helper", "beta", "public-bot", "engram"].map((id, i) => member(id, { position: i, inProject: false })),
    };
    renderAt();
    const notice = await waitFor(() => projectNotice());
    expect(notice).toHaveTextContent("5 members are not in Alpha Project, so Player One won't pick them for work handed off there.");
    expect(within(notice).getByRole("button", { name: "Add 5 agents to Alpha Project" })).toBeInTheDocument();
  });

  it("go in one add at a time: every Add waits while one is on its way", async () => {
    let finish: () => void = () => undefined;
    state.bulkUpdate.mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ ok: true, projectIds: ["project-a"], results: [], summary: { total: 1, updated: 1, unchanged: 0, failed: 0 } });
    }));
    state.team = { ...makeTeam(), members: [...makeTeam().members, member("beta", { position: 3, inProject: false })] };
    renderAt();
    await waitFor(() => rowOf("beta"));
    fireEvent.click(within(rowOf("helper")).getByRole("button", { name: /^Add/ }));
    await waitFor(() => expect(within(rowOf("beta")).getByRole("button", { name: /^Add/ })).toBeDisabled());
    expect(within(projectNotice()).getByRole("button", { name: "Add both to Alpha Project" })).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(within(rowOf("beta")).getByRole("button", { name: /^Add/ })).toBeEnabled());
    expect(state.bulkUpdate).toHaveBeenCalledTimes(1);
  });

  it("says which went in when only some are added, and reads the team again", async () => {
    state.team = { ...makeTeam(), members: [...makeTeam().members, member("beta", { position: 3, inProject: false })] };
    state.bulkUpdate.mockResolvedValue({
      ok: false,
      projectIds: ["project-a"],
      results: [
        { type: "project_membership", entityType: "agent", entityId: "helper", status: "updated", projectIds: ["project-a"] },
        { type: "project_membership", entityType: "agent", entityId: "beta", status: "failed", projectIds: [], message: "Beta Agent cannot join this project." },
      ],
      summary: { total: 2, updated: 1, unchanged: 0, failed: 1 },
    });
    renderAt();
    fireEvent.click(within(await waitFor(() => projectNotice())).getByRole("button", { name: "Add both to Alpha Project" }));
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("Added Helper Agent to Alpha Project. Beta Agent cannot join this project."));
    expect(state.toastSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(state.getTeam.mock.calls.length).toBeGreaterThan(1));
  });

  it("is added one at a time by a row's Add", async () => {
    renderAt();
    await waitFor(() => rowOf("helper"));
    fireEvent.click(within(rowOf("helper")).getByRole("button", { name: /^Add\s*Helper Agent to Alpha Project$/ }));
    await waitFor(() => expect(state.bulkUpdate).toHaveBeenCalledWith(gateway, { project: "project-a", agentIds: ["helper"], membershipAction: "ensure" }));
    await waitFor(() => expect(state.toastSuccess).toHaveBeenCalledWith("Added Helper Agent to Alpha Project"));
  });

  it("is added from the row's menu too", async () => {
    renderAt();
    await waitFor(() => rowOf("helper"));
    const menu = await openRowMenu("Helper Agent");
    fireEvent.click(menu.getByRole("menuitem", { name: /Add to Alpha Project/ }));
    await waitFor(() => expect(state.bulkUpdate).toHaveBeenCalledWith(gateway, { project: "project-a", agentIds: ["helper"], membershipAction: "ensure" }));
  });

  it("clears the warning once the agent is in the project, on the read that follows", async () => {
    renderAt();
    await screen.findByText("Not in Alpha Project");
    state.team = { ...current(), members: current().members.map((m) => ({ ...m, inProject: true })) };
    fireEvent.click(within(rowOf("helper")).getByRole("button", { name: /^Add/ }));
    await waitFor(() => expect(screen.queryByText("Not in Alpha Project")).not.toBeInTheDocument());
    expect(document.querySelector("[data-team-project-notice]")).toBeNull();
  });

  it("keeps the warning, and says why, when adding fails", async () => {
    state.bulkUpdate.mockRejectedValue(new Error("This project cannot take more agents."));
    renderAt();
    await screen.findByText("Not in Alpha Project");
    fireEvent.click(within(rowOf("helper")).getByRole("button", { name: /^Add/ }));
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("This project cannot take more agents."));
    expect(screen.getByText("Not in Alpha Project")).toBeInTheDocument();
    expect(document.querySelector("[data-team-project-notice]")).not.toBeNull();
  });

  it("asks the project's confirmation for a sandboxed agent, then adds it confirmed", async () => {
    const { ContextConnectionsRequestError } = await vi.importActual<typeof import("@/gateway/contextConnectionsApi")>("@/gateway/contextConnectionsApi");
    state.bulkUpdate.mockRejectedValueOnce(new ContextConnectionsRequestError("Confirm first", [
      { code: "sandbox_target_confirmation_required", message: "Confirm connecting sandboxed agent helper." },
    ]));
    renderAt();
    await screen.findByText("Not in Alpha Project");
    fireEvent.click(within(rowOf("helper")).getByRole("button", { name: /^Add/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Confirm connecting sandboxed agent helper.")).toBeInTheDocument();
    expect(state.toastError).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm project change" }));
    await waitFor(() => expect(state.bulkUpdate).toHaveBeenCalledTimes(2));
    expect(state.bulkUpdate).toHaveBeenLastCalledWith(gateway, {
      project: "project-a",
      agentIds: ["helper"],
      membershipAction: "ensure",
      confirmSandboxTargets: true,
    });
  });

  it("says a refusal that asks no sandbox confirmation, and confirms nothing", async () => {
    const { ContextConnectionsRequestError } = await vi.importActual<typeof import("@/gateway/contextConnectionsApi")>("@/gateway/contextConnectionsApi");
    state.bulkUpdate.mockRejectedValueOnce(new ContextConnectionsRequestError("Project Alpha Project would have 41 standalone sources.", [
      { code: "source_limit_exceeded", message: "Project Alpha Project would have 41 standalone sources." },
    ]));
    renderAt();
    await screen.findByText("Not in Alpha Project");
    fireEvent.click(within(rowOf("helper")).getByRole("button", { name: /^Add/ }));
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("Project Alpha Project would have 41 standalone sources."));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(state.bulkUpdate).toHaveBeenCalledTimes(1);
  });

  it("keeps the warning after a write that answers without project facts", async () => {
    // The write's answer names no project, so it carries no `inProject`; the read after it never lands.
    state.setTeamMember.mockImplementation(async () => ({
      ...current(),
      members: current().members.map(({ inProject: _drop, ...m }) => (m.agentId === "helper" ? { ...m, title: "Editor" } : m)),
    }));
    state.getTeam.mockImplementation(() => new Promise(() => undefined));
    state.getTeam.mockImplementationOnce(async () => state.team);
    renderAt();
    const sheet = await openMember("helper");
    fireEvent.change(sheet.getByLabelText("Title"), { target: { value: "Editor" } });
    save(sheet);
    // The row is drawn from the cache, so this is the write's answer on the page.
    expect(await within(rowOf("helper")).findByText("Editor · Checks each claim")).toBeInTheDocument();
    expect(within(rowOf("helper")).getByText("Not in Alpha Project")).toBeInTheDocument();
  });
});

describe("the team sheet", () => {
  it("edits the team's words and writes only what changed, in one call", async () => {
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Edit team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Edit team" }));
    expect(sheet.getByLabelText("Name")).toHaveValue("Research");
    expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(sheet.getByLabelText("Summary"), { target: { value: "Finds and checks sources" } });
    save(sheet);
    await waitFor(() => expect(state.updateTeam).toHaveBeenCalledWith(gateway, "t1", { summary: "Finds and checks sources" }));
    expect(state.updateTeam).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit team" })).not.toBeInTheDocument());
    expect(await screen.findByText("Finds and checks sources")).toBeInTheDocument();
  });

  it("puts focus back on Edit team when the press that opened it focused nothing", async () => {
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Edit team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Edit team" }));
    fireEvent.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit team" })).toHaveFocus());
  });

  it("caps the name, the summary and the description at the contract's length, and needs a name", async () => {
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Edit team" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Edit team" }));
    expect(sheet.getByLabelText("Name")).toHaveAttribute("maxLength", "80");
    expect(sheet.getByLabelText("Summary")).toHaveAttribute("maxLength", "200");
    expect(sheet.getByLabelText("Notes for agents (markdown)")).toHaveAttribute("maxLength", "4000");
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "   " } });
    expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});

describe("the members heading", () => {
  // Operator, 2026-11-13, on "What each agent is for in this team. Work with no agent named is placed from this.":
  // the heading is the word and its count, with no line under it.
  it("has no line under it", async () => {
    renderAt();
    const section = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-team-members]");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(within(section).getByRole("heading", { name: /Members/ })).toBeInTheDocument();
    expect(section).not.toHaveTextContent(/What each agent|placed from/);
  });
});
