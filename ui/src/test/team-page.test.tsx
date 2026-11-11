/** @vitest-environment jsdom */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { defaultScheduler, notifyManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Team } from "@/gateway/teamsApi";
import { cardOf, editorOf, makeTeam, member, renderTeamRoutes } from "./helpers/team-page-fixtures";

const state = vi.hoisted(() => ({
  mobile: false,
  team: null as unknown,
  getTeam: vi.fn(),
  setTeamMember: vi.fn(),
  removeTeamMember: vi.fn(),
  updateTeam: vi.fn(),
  bulkUpdate: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "project-a",
    selectedProject: { id: "project-a", name: "Alpha Project" },
    requireProjectId: () => "project-a",
  }),
}));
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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: state.toastError } }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`, handleAvatarError: () => undefined }));

import TeamPage from "@/pages/teams/TeamPage";

const renderAt = (path: string) => renderTeamRoutes(path, <TeamPage />);
const current = () => state.team as Team;

beforeEach(() => {
  state.mobile = false;
  state.team = makeTeam();
  state.getTeam.mockReset().mockImplementation(async () => state.team);
  state.setTeamMember.mockReset().mockImplementation(async (_g: unknown, _id: string, raw: { agentId: string; role?: string }) => {
    // As the runtime stores it: an empty role is the default role (`runtime/src/teams/roster.ts`).
    const input = raw.role === "" ? { ...raw, role: "worker" } : raw;
    const existing = current().members.find((m) => m.agentId === input.agentId);
    const members = existing
      ? current().members.map((m) => (m.agentId === input.agentId ? { ...m, ...input } : m))
      : [...current().members, member(input.agentId, input)];
    state.team = { ...current(), members };
    return state.team;
  });
  state.removeTeamMember.mockReset().mockImplementation(async (_g: unknown, _id: string, agentId: string) => {
    state.team = { ...current(), members: current().members.filter((m) => m.agentId !== agentId) };
    return state.team;
  });
  state.updateTeam.mockReset();
  state.bulkUpdate.mockReset().mockResolvedValue({ ok: true, projectIds: ["project-a"], results: [], summary: { total: 1, updated: 1, unchanged: 0, failed: 0 } });
  state.toastError.mockReset();
});

afterEach(() => vi.clearAllMocks());

describe("the chart tab", () => {
  it("is labelled with the team's name and draws each member under whoever it reports to", async () => {
    renderAt("/manage/teams/t1");
    expect(await screen.findByRole("button", { name: "Research" })).toHaveAttribute("aria-current", "page");
    const chart = screen.getByRole("list", { name: "Research chart" });
    expect(within(chart).getByRole("list", { name: "Reports to Lead Agent" })).toBeInTheDocument();
    const reports = cardOf("lead").closest("li")!.querySelectorAll("[data-team-member]");
    expect([...reports].map((el) => el.getAttribute("data-team-member"))).toEqual(["lead", "helper", "gone"]);
    expect(within(chart).getByText("Head of research")).toBeInTheDocument();
    expect(state.getTeam).toHaveBeenCalledWith(gateway, "t1", "project-a");
  });

  it("warns on a member whose agent is not in the project, and adds it to the project in one call", async () => {
    renderAt("/manage/teams/t1");
    await screen.findByText("Helper Agent");
    expect(within(cardOf("helper")).getByText("Not in Alpha Project")).toBeInTheDocument();
    expect(within(cardOf("lead")).queryByText(/Not in/)).not.toBeInTheDocument();
    fireEvent.click(within(cardOf("helper")).getByRole("button", { name: /^Add to project\s*:\s*Helper Agent$/ }));
    await waitFor(() => expect(state.bulkUpdate).toHaveBeenCalledWith(gateway, { project: "project-a", agentIds: ["helper"], membershipAction: "ensure" }));
  });

  it("clears the warning once the agent is in the project, on the read that follows", async () => {
    renderAt("/manage/teams/t1");
    await screen.findByText("Not in Alpha Project");
    state.team = { ...current(), members: current().members.map((m) => ({ ...m, inProject: true })) };
    fireEvent.click(within(cardOf("helper")).getByRole("button", { name: /^Add to project/ }));
    await waitFor(() => expect(screen.queryByText("Not in Alpha Project")).not.toBeInTheDocument());
  });

  it("keeps the warning, and says why, when adding to the project fails", async () => {
    state.bulkUpdate.mockRejectedValue(new Error("This project cannot take more agents."));
    renderAt("/manage/teams/t1");
    await screen.findByText("Not in Alpha Project");
    fireEvent.click(within(cardOf("helper")).getByRole("button", { name: /^Add to project/ }));
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("This project cannot take more agents."));
    expect(screen.getByText("Not in Alpha Project")).toBeInTheDocument();
  });

  it("asks the project's confirmation for a sandboxed agent, then adds it confirmed", async () => {
    const { ContextConnectionsRequestError } = await vi.importActual<typeof import("@/gateway/contextConnectionsApi")>("@/gateway/contextConnectionsApi");
    state.bulkUpdate.mockRejectedValueOnce(new ContextConnectionsRequestError("Confirm first", [
      { code: "sandbox_target_confirmation_required", message: "Confirm connecting sandboxed agent helper." },
    ]));
    renderAt("/manage/teams/t1");
    await screen.findByText("Not in Alpha Project");
    fireEvent.click(within(cardOf("helper")).getByRole("button", { name: /^Add to project/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Confirm connecting sandboxed agent helper.")).toBeInTheDocument();
    expect(state.toastError).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm project change" }));
    // Exactly what the Project page's Agents panel sends confirmed: the gateway refuses any
    // `bulk_update` that names `confirmPublicWrite`, so nothing else may ride along.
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
    renderAt("/manage/teams/t1");
    await screen.findByText("Not in Alpha Project");
    fireEvent.click(within(cardOf("helper")).getByRole("button", { name: /^Add to project/ }));
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("Project Alpha Project would have 41 standalone sources."));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(state.bulkUpdate).toHaveBeenCalledTimes(1);
  });

  it("keeps the warning after a write that answers without project facts", async () => {
    // The write's answer names no project, so it carries no `inProject`; the read after it never lands.
    state.setTeamMember.mockImplementation(async () => ({
      ...current(),
      members: current().members.map(({ inProject: _drop, ...m }) => (m.agentId === "helper" ? { ...m, role: "reviewer" } : m)),
    }));
    state.getTeam.mockImplementation(() => new Promise(() => undefined));
    state.getTeam.mockImplementationOnce(async () => state.team);
    renderAt("/manage/teams/t1/members");
    await screen.findByText(/Helper Agent is not in Alpha Project/);
    const role = within(editorOf("helper")).getByLabelText("Role");
    act(() => role.focus());
    fireEvent.change(role, { target: { value: "reviewer" } });
    act(() => role.blur());
    // The member's line is drawn from the cache, so this is the write's answer on the page.
    expect(await within(editorOf("helper")).findByText("reviewer · Fact checker")).toBeInTheDocument();
    expect(screen.getByText(/Helper Agent is not in Alpha Project/)).toBeInTheDocument();
  });

  it("shows a member whose agent no longer exists as missing, not hidden", async () => {
    renderAt("/manage/teams/t1");
    await screen.findByText("gone");
    expect(within(cardOf("gone")).getByText("Missing")).toBeInTheDocument();
    expect(within(cardOf("gone")).getByText("This agent no longer exists.")).toBeInTheDocument();
    expect(within(cardOf("gone")).queryByRole("link")).not.toBeInTheDocument();
  });

  it("draws the chart as indented rows on a phone, each nested list named for whose reports it holds", async () => {
    state.mobile = true;
    renderAt("/manage/teams/t1");
    await screen.findByText("Helper Agent");
    const nested = screen.getByRole("list", { name: "Reports to Lead Agent" });
    expect([...nested.querySelectorAll("[data-team-member]")].map((el) => el.getAttribute("data-team-member"))).toEqual(["helper", "gone"]);
  });

  it("draws a team of one as one card on the top row", async () => {
    state.team = { ...makeTeam(), members: [member("lead", { inProject: true })] };
    renderAt("/manage/teams/t1");
    await screen.findByText("Lead Agent");
    expect(document.querySelectorAll("[data-team-member]")).toHaveLength(1);
  });
});

describe("the members tab applies every change at once", () => {
  it("adds a chosen agent as a worker at the end, and never offers a sandboxed or system agent", async () => {
    renderAt("/manage/teams/t1/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const picker = await screen.findByRole("dialog");
    for (const name of ["Public Bot", "Engram", "Passthrough", "Lead Agent"]) expect(within(picker).queryByText(name)).not.toBeInTheDocument();
    fireEvent.click(within(picker).getByText("Beta Agent"));
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "beta", role: "worker" }));
  });

  it("leaves a new member's place to the runtime, so a team whose last member is at the highest position still takes one", async () => {
    // The runtime refuses a position past 100,000 and puts a member sent without one last, within it.
    state.team = { ...makeTeam(), members: makeTeam().members.map((m) => (m.agentId === "gone" ? { ...m, position: 100_000 } : m)) };
    renderAt("/manage/teams/t1/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByText("Beta Agent"));
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledTimes(1));
    expect(state.setTeamMember.mock.calls[0][2]).not.toHaveProperty("position");
  });

  it("applies a role when the field is left, and the page has no Save button", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const role = within(editorOf("helper")).getByLabelText("Role");
    act(() => role.focus());
    fireEvent.change(role, { target: { value: "reviewer" } });
    act(() => role.blur());
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", role: "reviewer" }));
    expect(screen.queryByRole("button", { name: /save/i })).not.toBeInTheDocument();
  });

  it("applies a title on Enter alone, and offers the common roles as suggestions", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    expect([...document.querySelectorAll("datalist option")].map((o) => o.getAttribute("value"))).toEqual(["manager", "worker", "specialist"]);
    const title = within(editorOf("helper")).getByLabelText("Title");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Editor" } });
    fireEvent.keyDown(title, { key: "Enter" });
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", title: "Editor" }));
    expect(title).not.toHaveFocus();
  });

  it("writes nothing for a field focused and left untouched, even when the team changed meanwhile", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const title = within(editorOf("helper")).getByLabelText("Title");
    act(() => title.focus());
    state.team = { ...current(), members: current().members.map((m) => (m.agentId === "helper" ? { ...m, title: "Changed elsewhere" } : m)) };
    const changed = gateway.on.mock.calls.find(([event]) => event === "teams.changed")?.[1] as (payload: unknown) => void;
    act(() => changed({ teamIds: ["t1"] }));
    await waitFor(() => expect(title).toHaveValue("Changed elsewhere"));
    act(() => title.blur());
    expect(state.setTeamMember).not.toHaveBeenCalled();
  });

  it("puts back the runtime's value on Escape and applies nothing", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const title = within(editorOf("helper")).getByLabelText("Title");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Something else" } });
    fireEvent.keyDown(title, { key: "Escape" });
    await waitFor(() => expect(title).toHaveValue("Fact checker"));
    expect(state.setTeamMember).not.toHaveBeenCalled();
  });

  it("keeps what was typed on a refusal, marks the field and says why", async () => {
    state.setTeamMember.mockRejectedValue(new Error("The title is too long: it can be at most 80 characters."));
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const title = within(editorOf("helper")).getByLabelText("Title");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Senior editor" } });
    act(() => title.blur());
    await waitFor(() => expect(title).toHaveAttribute("aria-invalid", "true"));
    expect(title).toHaveValue("Senior editor");
    expect(title).toHaveAccessibleDescription("The title is too long: it can be at most 80 characters.");
  });

  it("caps each field at the contract's length", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const editor = within(editorOf("helper"));
    expect(editor.getByLabelText("Role")).toHaveAttribute("maxLength", "40");
    expect(editor.getByLabelText("Title")).toHaveAttribute("maxLength", "80");
    expect(editor.getByLabelText("Summary")).toHaveAttribute("maxLength", "200");
    expect(editor.getByLabelText("Description")).toHaveAttribute("maxLength", "4000");
  });

  it("keeps a just-saved value on screen until the runtime's answer reaches the field", async () => {
    let finish: (team: Team) => void = () => undefined;
    state.setTeamMember.mockImplementation(() => new Promise<Team>((resolve) => { finish = resolve; }));
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const title = within(editorOf("helper")).getByLabelText("Title");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Editor" } });
    act(() => title.blur());
    const saved = { ...current(), members: current().members.map((m) => (m.agentId === "helper" ? { ...m, title: "Editor" } : m)) };
    state.team = saved;
    // The cache tells its readers a task after the write resolves. Holding its notifications
    // keeps that moment open, so the field is seen in it whatever the timers do.
    const held: Array<() => void> = [];
    notifyManager.setScheduler((callback) => { held.push(callback); });
    try {
      await act(async () => finish(saved));
      expect(screen.getByText("Worker · Fact checker")).toBeInTheDocument();
      expect(title).toHaveValue("Editor");
    } finally {
      notifyManager.setScheduler(defaultScheduler);
    }
    await act(async () => held.splice(0).forEach((callback) => callback()));
    expect(await screen.findByText("Worker · Editor")).toBeInTheDocument();
    expect(title).toHaveValue("Editor");
  });

  it("keeps what is typed while a save is on its way, and writes it the next time the field is left", async () => {
    let finish: () => void = () => undefined;
    state.setTeamMember.mockImplementationOnce((_g: unknown, _id: string, input: { agentId: string; title: string }) => new Promise<Team>((resolve) => {
      finish = () => {
        state.team = { ...current(), members: current().members.map((m) => (m.agentId === input.agentId ? { ...m, title: input.title } : m)) };
        resolve(current());
      };
    }));
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const title = within(editorOf("helper")).getByLabelText("Title");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Editor" } });
    fireEvent.keyDown(title, { key: "Enter" });
    expect(state.setTeamMember).toHaveBeenCalledTimes(1);
    // Back in while it is on its way: leaving without typing sends the same text no second time.
    act(() => title.focus());
    act(() => title.blur());
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Editor in chief" } });
    await act(async () => finish());
    expect(await within(editorOf("helper")).findByText("Worker · Editor")).toBeInTheDocument();
    expect(title).toHaveValue("Editor in chief");
    expect(state.setTeamMember).toHaveBeenCalledTimes(1);
    act(() => title.blur());
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledTimes(2));
    expect(state.setTeamMember).toHaveBeenLastCalledWith(gateway, "t1", { agentId: "helper", title: "Editor in chief" });
  });

  it("shows what the runtime stored: a cleared role reads worker again once saved", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const role = within(editorOf("helper")).getByLabelText("Role");
    expect(role).toHaveValue("worker");
    act(() => role.focus());
    fireEvent.change(role, { target: { value: "" } });
    act(() => role.blur());
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", role: "" }));
    await waitFor(() => expect(role).toHaveValue("worker"));
    expect(role).not.toHaveAttribute("aria-invalid");
  });

  it("offers as reports-to only members that close no loop, and applies the choice at once", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    fireEvent.click(within(editorOf("lead")).getByRole("button", { name: "Reports to: No one" }));
    let picker = await screen.findByRole("dialog");
    expect(within(picker).queryByText("Helper Agent")).not.toBeInTheDocument();
    fireEvent.keyDown(picker, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(within(editorOf("helper")).getByRole("button", { name: "Reports to: Lead Agent" }));
    picker = await screen.findByRole("dialog");
    expect(within(picker).getByRole("button", { name: /gone/ })).toBeInTheDocument();
    fireEvent.click(within(picker).getByText("No one"));
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", reportsTo: null }));
  });

  it("asks before removing a member, and Keep in team removes nothing", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    fireEvent.click(screen.getByRole("button", { name: "Remove Helper Agent from the team" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove Helper Agent from Research?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep in team" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(state.removeTeamMember).not.toHaveBeenCalled();
  });

  it("removes on confirmation and puts focus on the member now in its place", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    fireEvent.click(screen.getByRole("button", { name: "Remove Helper Agent from the team" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from team" }));
    await waitFor(() => expect(state.removeTeamMember).toHaveBeenCalledWith(gateway, "t1", "helper"));
    await waitFor(() => expect(document.querySelector('[data-team-member-editor="helper"]')).toBeNull());
    await waitFor(() => expect(editorOf("gone").contains(document.activeElement)).toBe(true));
  });

  it("puts focus on Add member after removing the last member", async () => {
    state.team = { ...makeTeam(), members: [member("lead", { role: "manager", inProject: true })] };
    renderAt("/manage/teams/t1/members");
    fireEvent.click(await screen.findByRole("button", { name: "Remove Lead Agent from the team" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from team" }));
    await waitFor(() => expect(state.removeTeamMember).toHaveBeenCalledWith(gateway, "t1", "lead"));
    expect(await screen.findByText("No members yet")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add member" })).toHaveFocus());
  });

  it("removes only after a save still on its way, so the save cannot add the member back", async () => {
    let finishSave: (team: Team) => void = () => undefined;
    state.setTeamMember.mockImplementation(() => new Promise<Team>((resolve) => { finishSave = resolve; }));
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    const title = within(editorOf("helper")).getByLabelText("Title");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Editor" } });
    act(() => title.blur());
    fireEvent.click(screen.getByRole("button", { name: "Remove Helper Agent from the team" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove from team" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.removeTeamMember).not.toHaveBeenCalled();
    await act(async () => finishSave(current()));
    await waitFor(() => expect(state.removeTeamMember).toHaveBeenCalledWith(gateway, "t1", "helper"));
  });

  it("disables Add member at fifty members, and says so", async () => {
    state.team = { ...makeTeam(), members: Array.from({ length: 50 }, (_, i) => member(`m${i}`, { position: i })) };
    renderAt("/manage/teams/t1/members");
    const add = await screen.findByRole("button", { name: "Add member" });
    expect(add).toBeDisabled();
    expect(screen.getByText("A team holds at most 50 members.")).toBeInTheDocument();
    expect(add).toHaveAccessibleDescription("A team holds at most 50 members.");
  });

  it("says on the page, not only on hover, that every agent that can join is already in the team", async () => {
    state.team = { ...makeTeam(), members: ["lead", "helper", "beta"].map((id, i) => member(id, { position: i, inProject: true })) };
    renderAt("/manage/teams/t1/members");
    const add = await screen.findByRole("button", { name: "Add member" });
    expect(add).toBeDisabled();
    // Text on the page, which getByText finds and a title attribute is not.
    expect(screen.getByText("Every agent that can join is already in this team.")).toBeInTheDocument();
    expect(add).toHaveAccessibleDescription("Every agent that can join is already in this team.");
    expect(add).not.toHaveAttribute("title");
  });

  it("carries the project warning in the list too, and a missing agent's notice", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Worker · Fact checker");
    expect(within(editorOf("helper")).getByText(/Helper Agent is not in Alpha Project/)).toBeInTheDocument();
    expect(within(editorOf("gone")).getByText(/This agent no longer exists/)).toBeInTheDocument();
  });
});

describe("the team's own words", () => {
  it("applies the team's name when the field is left", async () => {
    state.updateTeam.mockResolvedValue({ ...makeTeam(), name: "Inquiry" });
    renderAt("/manage/teams/t1");
    const name = await screen.findByLabelText("Name");
    expect(name).toHaveAttribute("maxLength", "80");
    act(() => name.focus());
    fireEvent.change(name, { target: { value: "Inquiry" } });
    act(() => name.blur());
    await waitFor(() => expect(state.updateTeam).toHaveBeenCalledWith(gateway, "t1", { name: "Inquiry" }));
  });

  it("caps the team's summary and description at the contract's length", async () => {
    renderAt("/manage/teams/t1");
    expect(await screen.findByLabelText("Summary")).toHaveAttribute("maxLength", "200");
    expect(screen.getByLabelText("Description")).toHaveAttribute("maxLength", "4000");
  });
});
