/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Team, TeamMember } from "@/gateway/teamsApi";

const state = vi.hoisted(() => ({
  allProjects: false,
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
    allProjects: state.allProjects,
    scopeProjectId: state.allProjects ? undefined : "project-a",
    selectedProject: state.allProjects ? null : { id: "project-a", name: "Alpha Project" },
    requireProjectId: () => (state.allProjects ? null : "project-a"),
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

const gateway = vi.hoisted(() => ({
  status: "connected",
  request: vi.fn(),
  on: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({
    data: {
      agents: [
        { id: "lead", name: "Lead Agent", isDefault: false, sessions: { count: 0 } },
        { id: "helper", name: "Helper Agent", isDefault: false, sessions: { count: 0 } },
        { id: "beta", name: "Beta Agent", isDefault: false, sessions: { count: 0 } },
        { id: "public-bot", name: "Public Bot", isDefault: false, sandbox: true, sessions: { count: 0 } },
        { id: "engram", name: "Engram", isDefault: false, sessions: { count: 0 } },
      ],
    },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: state.toastError } }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));
vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: () => undefined,
}));
vi.mock("@/components/projects/EntityProjectsTab", () => ({
  EntityProjectsTab: (props: { entityType: string; entityId: string }) => (
    <p data-testid="entity-projects">{props.entityType}:{props.entityId}</p>
  ),
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import TeamPage from "@/pages/teams/TeamPage";

function member(agentId: string, fields: Partial<TeamMember> = {}): TeamMember {
  return { agentId, role: "worker", title: "", summary: "", description: "", reportsTo: null, position: 0, ...fields };
}

function makeTeam(withProjectFacts = true): Team {
  const fact = (inProject: boolean) => (withProjectFacts ? { inProject } : {});
  return {
    id: "t1",
    name: "Research",
    summary: "Finds things out",
    description: "",
    createdAt: "",
    updatedAt: "",
    members: [
      member("lead", { role: "manager", title: "Head of research", position: 0, ...fact(true) }),
      member("helper", { title: "Fact checker", reportsTo: "lead", position: 1, ...fact(false) }),
      member("gone", { role: "specialist", reportsTo: "lead", position: 2, ...fact(true) }),
    ],
    projectIds: ["project-a"],
  };
}

function Where() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={0}>
        <MemoryRouter initialEntries={[path]}>
          <Where />
          <Routes>
            <Route path="/manage/teams/:teamId" element={<TeamPage />} />
            <Route path="/manage/teams/:teamId/:tab" element={<TeamPage />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function editorOf(agentId: string): HTMLElement {
  const editor = document.querySelector<HTMLElement>(`[data-team-member-editor="${agentId}"]`);
  if (!editor) throw new Error(`no editor for ${agentId}`);
  return editor;
}

beforeEach(() => {
  state.allProjects = false;
  state.mobile = false;
  state.team = makeTeam();
  state.getTeam.mockReset().mockImplementation(async () => state.team);
  state.setTeamMember.mockReset().mockImplementation(async (_g: unknown, _id: string, input: { agentId: string }) => {
    const current = state.team as Team;
    const existing = current.members.find((m) => m.agentId === input.agentId);
    const next = existing
      ? current.members.map((m) => (m.agentId === input.agentId ? { ...m, ...input } : m))
      : [...current.members, member(input.agentId, input)];
    state.team = { ...current, members: next };
    return state.team;
  });
  state.removeTeamMember.mockReset().mockImplementation(async () => state.team);
  state.updateTeam.mockReset();
  state.bulkUpdate.mockReset().mockResolvedValue({ ok: true, projectIds: ["project-a"], results: [], summary: { total: 1, updated: 1, unchanged: 0, failed: 0 } });
  state.toastError.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("the chart tab", () => {
  it("is labelled with the team's name and draws each member under whoever it reports to", async () => {
    renderAt("/manage/teams/t1");
    expect(await screen.findByRole("button", { name: "Research" })).toHaveAttribute("aria-current", "page");
    const chart = screen.getByRole("list", { name: "Research chart" });
    const lead = chart.querySelector('[data-team-member="lead"]')!;
    const reports = lead.closest("li")!.querySelectorAll('[data-team-member]');
    expect([...reports].map((el) => el.getAttribute("data-team-member"))).toEqual(["lead", "helper", "gone"]);
    expect(within(chart).getByText("Head of research")).toBeInTheDocument();
    expect(within(chart).getByText("Manager")).toBeInTheDocument();
    expect(state.getTeam).toHaveBeenCalledWith(gateway, "t1", "project-a");
  });

  it("warns on a member whose agent is not in the project, and adds it to the project in one call", async () => {
    renderAt("/manage/teams/t1");
    const card = (await screen.findByText("Helper Agent")).closest<HTMLElement>("[data-team-member]")!;
    expect(within(card).getByText("Not in Alpha Project")).toBeInTheDocument();
    const lead = document.querySelector<HTMLElement>('[data-team-member="lead"]')!;
    expect(within(lead).queryByText(/Not in/)).not.toBeInTheDocument();
    // The visible words lead the accessible name, and the agent follows them.
    const add = within(card).getByRole("button", { name: /^Add to project\s*:\s*Helper Agent$/ });
    fireEvent.click(add);
    await waitFor(() => expect(state.bulkUpdate).toHaveBeenCalledWith(gateway, {
      project: "project-a",
      agentIds: ["helper"],
      membershipAction: "ensure",
    }));
  });

  it("shows a member whose agent no longer exists as missing, not hidden", async () => {
    renderAt("/manage/teams/t1");
    const card = (await screen.findByText("gone")).closest<HTMLElement>("[data-team-member]")!;
    expect(within(card).getByText("Missing")).toBeInTheDocument();
    expect(within(card).getByText("This agent no longer exists.")).toBeInTheDocument();
    expect(within(card).queryByRole("link")).not.toBeInTheDocument();
  });

  it("warns about no project in All projects, where no project is on screen", async () => {
    state.allProjects = true;
    state.team = makeTeam(false);
    renderAt("/manage/teams/t1");
    await screen.findByText("Helper Agent");
    expect(screen.queryByText(/Not in/)).not.toBeInTheDocument();
    expect(state.getTeam).toHaveBeenCalledWith(gateway, "t1", undefined);
  });

  it("draws the chart as indented rows on a phone", async () => {
    state.mobile = true;
    renderAt("/manage/teams/t1");
    await screen.findByText("Helper Agent");
    const rows = document.querySelector('[data-team-chart="rows"]')!;
    const nested = rows.querySelector("ul ul")!;
    expect([...nested.querySelectorAll("[data-team-member]")].map((el) => el.getAttribute("data-team-member"))).toEqual(["helper", "gone"]);
  });

  it("draws a team of one as one card on the top row", async () => {
    state.team = { ...makeTeam(), members: [member("lead", { inProject: true })] };
    renderAt("/manage/teams/t1");
    await screen.findByText("Lead Agent");
    expect(document.querySelectorAll("[data-team-member]")).toHaveLength(1);
  });

  it("applies the team's name when the field is left", async () => {
    state.updateTeam.mockResolvedValue({ ...makeTeam(), name: "Inquiry" });
    renderAt("/manage/teams/t1");
    const name = await screen.findByLabelText("Name");
    fireEvent.focus(name);
    fireEvent.change(name, { target: { value: "Inquiry" } });
    fireEvent.blur(name);
    await waitFor(() => expect(state.updateTeam).toHaveBeenCalledWith(gateway, "t1", { name: "Inquiry" }));
  });
});

describe("the members tab applies every change at once", () => {
  it("adds a chosen agent as a worker at the end, and never offers a sandboxed or system agent", async () => {
    renderAt("/manage/teams/t1/members");
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const picker = await screen.findByRole("dialog");
    expect(within(picker).queryByText("Public Bot")).not.toBeInTheDocument();
    expect(within(picker).queryByText("Engram")).not.toBeInTheDocument();
    expect(within(picker).queryByText("Lead Agent")).not.toBeInTheDocument();
    fireEvent.click(within(picker).getByText("Beta Agent"));
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", {
      agentId: "beta",
      role: "worker",
      position: 3,
    }));
  });

  it("applies a role when the field is left, and the page has no Save button", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Fact checker", { exact: false });
    const role = within(editorOf("helper")).getByLabelText("Role");
    fireEvent.focus(role);
    fireEvent.change(role, { target: { value: "reviewer" } });
    fireEvent.blur(role);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", role: "reviewer" }));
    expect(screen.queryByRole("button", { name: /save/i })).not.toBeInTheDocument();
  });

  it("applies a title on Enter and offers the common roles as suggestions", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Fact checker", { exact: false });
    const options = [...document.querySelectorAll("datalist option")].map((o) => o.getAttribute("value"));
    expect(options).toEqual(["manager", "worker", "specialist"]);
    const title = within(editorOf("helper")).getByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Editor" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", title: "Editor" }));
  });

  it("puts back the runtime's value on Escape and applies nothing", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Fact checker", { exact: false });
    const title = within(editorOf("helper")).getByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Something else" } });
    fireEvent.keyDown(title, { key: "Escape" });
    fireEvent.blur(title);
    await waitFor(() => expect(title).toHaveValue("Fact checker"));
    expect(state.setTeamMember).not.toHaveBeenCalled();
  });

  it("shows a refusal in the runtime's words and puts the field back", async () => {
    state.setTeamMember.mockRejectedValue(new Error("A title is at most 80 characters."));
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Fact checker", { exact: false });
    const title = within(editorOf("helper")).getByLabelText("Title");
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "x".repeat(200) } });
    fireEvent.blur(title);
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("A title is at most 80 characters."));
    await waitFor(() => expect(title).toHaveValue("Fact checker"));
  });

  it("offers as reports-to only members that close no loop, and applies the choice at once", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Fact checker", { exact: false });
    fireEvent.click(within(editorOf("lead")).getByRole("button", { name: "Reports to: No one" }));
    let picker = await screen.findByRole("dialog");
    // Everyone else reports to the lead, so choosing any of them would close a loop.
    expect(within(picker).queryByText("Helper Agent")).not.toBeInTheDocument();
    expect(within(picker).queryByText("gone")).not.toBeInTheDocument();
    fireEvent.keyDown(picker, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(within(editorOf("helper")).getByRole("button", { name: "Reports to: Lead Agent" }));
    picker = await screen.findByRole("dialog");
    expect(within(picker).getByRole("button", { name: /gone/ })).toBeInTheDocument();
    expect(within(picker).queryByText("Helper Agent")).not.toBeInTheDocument();
    fireEvent.click(within(picker).getByText("No one"));
    await waitFor(() => expect(state.setTeamMember).toHaveBeenCalledWith(gateway, "t1", { agentId: "helper", reportsTo: null }));
  });

  it("removes a member at once with its cross", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Fact checker", { exact: false });
    fireEvent.click(screen.getByRole("button", { name: "Remove Helper Agent from the team" }));
    await waitFor(() => expect(state.removeTeamMember).toHaveBeenCalledWith(gateway, "t1", "helper"));
  });

  it("carries the project warning in the list too, and a missing agent's notice", async () => {
    renderAt("/manage/teams/t1/members");
    await screen.findByText("Fact checker", { exact: false });
    expect(within(editorOf("helper")).getByText(/Helper Agent is not in Alpha Project/)).toBeInTheDocument();
    expect(within(editorOf("gone")).getByText(/This agent no longer exists/)).toBeInTheDocument();
  });
});

describe("the projects tab and the tab paths", () => {
  it("is the shared projects tab for a team", async () => {
    renderAt("/manage/teams/t1/projects");
    expect(await screen.findByTestId("entity-projects")).toHaveTextContent("team:t1");
  });

  it("sends an unknown tab to the chart at the bare path", async () => {
    renderAt("/manage/teams/t1/nope");
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent(/^\/manage\/teams\/t1$/));
  });

  it("says the team could not be opened, in the runtime's words, when it is not there", async () => {
    state.getTeam.mockRejectedValue(new Error("No team called t9."));
    renderAt("/manage/teams/t9");
    expect(await screen.findByText("Could not open this team")).toBeInTheDocument();
    expect(screen.getByText("No team called t9.")).toBeInTheDocument();
  });
});
