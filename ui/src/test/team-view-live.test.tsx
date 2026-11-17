/** @vitest-environment jsdom */

/**
 * The live team view (private-repo/1p/tasks/teams-without-reporting-lines.md): one team read through the page's own
 * queries and read again on `teams.changed`, so a team the agent is building grows in front of the person, in a tab
 * beside the chat and in the chat itself. A team that is gone says so in one line.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TeamRefusalError, type Team, type TeamMember } from "@/gateway/teamsApi";

const state = vi.hoisted(() => ({
  team: null as unknown,
  error: null as unknown,
  getTeam: vi.fn(),
  sessionKey: "agent:main:aa:test" as string | undefined,
  tabs: [] as Array<{ id: string; kind: string; source: { teamId?: string } }>,
  open: vi.fn(async () => ({ ok: true })),
  focus: vi.fn(),
  reveal: vi.fn(),
}));
const gateway = vi.hoisted(() => ({
  status: "connected",
  handlers: new Map<string, (payload: unknown) => void>(),
  on: vi.fn((event: string, handler: (payload: unknown) => void) => {
    gateway.handlers.set(event, handler);
    return () => gateway.handlers.delete(event);
  }),
  onStatus: vi.fn(() => () => undefined),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: "connected", error: null }) }));
vi.mock("@/gateway/teamsApi", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/gateway/teamsApi")>()), getTeam: state.getTeam }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "project-a",
    selectedProject: { id: "project-a", name: "Alpha Project" },
    projects: [],
  }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({
    data: { agents: ["lead", "helper", "beta"].map((id) => ({ id, name: `${id[0].toUpperCase()}${id.slice(1)} Agent`, isDefault: false, sessions: { count: 0 } })) },
    loading: false,
    error: null,
  }),
}));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`, handleAvatarError: () => undefined }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({ useChatComposer: () => ({ sessionKey: state.sessionKey }) }));
vi.mock("@/components/panels/usePanels", () => ({
  usePanels: () => ({ state: { tabs: state.tabs, activeTabId: null, rev: 1 }, open: state.open, focus: state.focus }),
}));
vi.mock("@/lib/panels-reveal", () => ({ requestPanelsReveal: state.reveal }));

import { LiveTeamView } from "@/components/team-view/LiveTeamView";
import { TeamChatSegment } from "@/components/team-view/TeamChatSegment";
import { TeamTabBody } from "@/components/team-view/TeamTabBody";

const member = (agentId: string, fields: Partial<TeamMember> = {}): TeamMember => ({
  agentId,
  role: "worker",
  title: "",
  summary: "",
  description: "",
  position: 0,
  inProject: true,
  ...fields,
});
const makeTeam = (members: TeamMember[]): Team => ({
  id: "t1",
  name: "Research",
  summary: "Finds things out",
  description: "",
  createdAt: "",
  updatedAt: "",
  members,
  projectIds: ["project-a"],
});
const tile = (agentId: string) => document.querySelector<HTMLElement>(`[data-team-view-member="${agentId}"]`);

function renderIn(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** What the runtime sends when a team is written. */
const teamsChanged = (teamIds: string[]) => act(() => gateway.handlers.get("teams.changed")?.({ teamIds }));

beforeEach(() => {
  gateway.handlers.clear();
  state.team = makeTeam([member("lead", { role: "manager", title: "Head" })]);
  state.error = null;
  state.sessionKey = "agent:main:aa:test";
  state.tabs = [];
  state.open.mockClear();
  state.focus.mockClear();
  state.reveal.mockClear();
  state.getTeam.mockReset().mockImplementation(async () => {
    if (state.error) throw state.error;
    return state.team;
  });
});

describe("the live view of one team", () => {
  it("draws the team it is given by id, read with the project on screen", async () => {
    renderIn(<LiveTeamView teamId="t1" />);
    expect(await screen.findByRole("group", { name: "Research, managers and workers" })).toBeInTheDocument();
    expect(tile("lead")).toHaveTextContent("Lead AgentHead");
    expect(state.getTeam).toHaveBeenCalledWith(gateway, "t1", "project-a");
  });

  it("grows a member in when a teams.changed for the team adds one, and not for another team's change", async () => {
    renderIn(<LiveTeamView teamId="t1" />);
    await screen.findByRole("group", { name: "Research, managers and workers" });
    state.team = makeTeam([member("lead", { role: "manager" }), member("beta", { role: "manager", position: 1 })]);
    const reads = state.getTeam.mock.calls.length;
    teamsChanged(["another-team"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.getTeam.mock.calls.length, "a change to another team reads nothing").toBe(reads);
    expect(tile("beta")).toBeNull();
    teamsChanged(["t1"]);
    await waitFor(() => expect(tile("beta")).not.toBeNull());
    expect(tile("beta")!.className, "it grew in, as one added while the view is open does").toMatch(/animate-in/);
    expect(tile("lead")!.className).not.toMatch(/animate-in/);
  });

  it("grows the first member in when the team had none, as the tab or the chat first drew it empty", async () => {
    state.team = makeTeam([]);
    renderIn(<LiveTeamView teamId="t1" />);
    expect(await screen.findByText("No members yet.")).toBeInTheDocument();
    state.team = makeTeam([member("lead", { role: "manager", title: "Head" })]);
    teamsChanged(["t1"]);
    await waitFor(() => expect(tile("lead")).not.toBeNull());
    expect(tile("lead")!.className).toMatch(/animate-in/);
    expect(screen.queryByText("No members yet.")).not.toBeInTheDocument();
  });

  it("redraws when a change names no team, which is every team", async () => {
    renderIn(<LiveTeamView teamId="t1" />);
    await screen.findByRole("group", { name: "Research, managers and workers" });
    state.team = makeTeam([member("lead", { role: "manager" }), member("beta", { role: "manager", position: 1 })]);
    teamsChanged([]);
    await waitFor(() => expect(tile("beta")).not.toBeNull());
  });

  it("says in one line that a team that no longer exists is gone", async () => {
    state.error = new TeamRefusalError("There is no team t1.", "team_not_found");
    renderIn(<LiveTeamView teamId="t1" />);
    expect(await screen.findByText("This team no longer exists.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /managers and workers$/ })).not.toBeInTheDocument();
  });

  it("drops a team it was drawing when a change finds it deleted", async () => {
    renderIn(<LiveTeamView teamId="t1" />);
    await screen.findByRole("group", { name: "Research, managers and workers" });
    state.error = new TeamRefusalError("There is no team t1.", "team_not_found");
    teamsChanged(["t1"]);
    expect(await screen.findByText("This team no longer exists.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Research, managers and workers" })).not.toBeInTheDocument();
  });

  it("says when the team has no members yet, so a team just made is not drawn as nothing", async () => {
    state.team = makeTeam([]);
    renderIn(<LiveTeamView teamId="t1" />);
    expect(await screen.findByText("No members yet.")).toBeInTheDocument();
  });

  it("warns on a member whose agent is outside the project on screen", async () => {
    state.team = makeTeam([member("lead", { role: "manager" }), member("helper", { role: "manager", position: 1, inProject: false })]);
    renderIn(<LiveTeamView teamId="t1" />);
    await screen.findByRole("group", { name: "Research, managers and workers" });
    expect(within(tile("helper")!).getByText("Not in Alpha Project")).toBeInTheDocument();
    expect(within(tile("lead")!).queryByText(/Not in/)).not.toBeInTheDocument();
  });
});

describe("a team in a tab beside the chat", () => {
  it("is read only, with the team's summary and a link to its page", async () => {
    renderIn(<TeamTabBody teamId="t1" />);
    const body = document.querySelector<HTMLElement>('[data-team-tab="t1"]')!;
    expect(await within(body).findByText("Finds things out")).toBeInTheDocument();
    expect(within(body).getByRole("link", { name: "Open the team's page" })).toHaveAttribute("href", "/manage/teams/t1");
    // A press shows the member's popup; there is no sheet, no menu and no Add member.
    fireEvent.click(tile("lead")!);
    await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent("Head · Manager"));
    expect(within(body).queryByRole("button", { name: /Add member|Edit/ })).not.toBeInTheDocument();
  });

  it("grows a member in as the team changes", async () => {
    renderIn(<TeamTabBody teamId="t1" />);
    await screen.findByRole("group", { name: "Research, managers and workers" });
    state.team = makeTeam([member("lead", { role: "manager" }), member("beta", { role: "manager", position: 1 })]);
    teamsChanged(["t1"]);
    await waitFor(() => expect(tile("beta")).not.toBeNull());
  });
});

describe("a team in the chat", () => {
  it("is the live view under a line with the team's name and size, and the two ways on", async () => {
    renderIn(<TeamChatSegment teamId="t1" />);
    const segment = document.querySelector<HTMLElement>('[data-team-chat="t1"]')!;
    expect(await within(segment).findByRole("group", { name: "Research, managers and workers" })).toBeInTheDocument();
    expect(within(segment).getByText("Research")).toBeInTheDocument();
    expect(within(segment).getByText("1 member")).toBeInTheDocument();
    expect(within(segment).getByRole("link", { name: /Team page/ })).toHaveAttribute("href", "/manage/teams/t1");
  });

  it("opens the team in a tab with the operator's own panels call, and brings the chat's tabs forward", async () => {
    renderIn(<TeamChatSegment teamId="t1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Open in a tab/ }));
    expect(state.open).toHaveBeenCalledWith({ kind: "team", title: "Research", source: { teamId: "t1" } });
    expect(state.reveal).toHaveBeenCalledWith("agent:main:aa:test");
  });

  it("brings the tab forward instead when the team is already open in one", async () => {
    state.tabs = [{ id: "tab-9", kind: "team", source: { teamId: "t1" } }];
    renderIn(<TeamChatSegment teamId="t1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Show tab/ }));
    expect(state.focus).toHaveBeenCalledWith("tab-9");
    expect(state.open).not.toHaveBeenCalled();
  });

  it("has no tab to open without a chat to open it in, and keeps the link", async () => {
    state.sessionKey = undefined;
    renderIn(<TeamChatSegment teamId="t1" />);
    await screen.findByRole("group", { name: "Research, managers and workers" });
    expect(screen.queryByRole("button", { name: /Open in a tab/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Team page/ })).toBeInTheDocument();
  });

  it("cuts a long team name to a tab title the band fits, as the runtime does", async () => {
    state.team = { ...makeTeam([member("lead")]), name: "The extremely long research team" };
    renderIn(<TeamChatSegment teamId="t1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Open in a tab/ }));
    expect(state.open).toHaveBeenCalledWith(expect.objectContaining({ title: "The extremely long rese…" }));
  });
});

describe("a team's tab title", () => {
  it("is the name on one line, cut at 24 characters with an ellipsis, or Team when nothing is left", async () => {
    const { teamTabTitle } = await import("@/components/team-view/team-tab-title");
    expect(teamTabTitle("Research")).toBe("Research");
    expect(teamTabTitle("  Two   words \n here ")).toBe("Two words here");
    expect(teamTabTitle("a".repeat(24))).toBe("a".repeat(24));
    expect(teamTabTitle("a".repeat(25))).toBe(`${"a".repeat(23)}…`);
    expect(teamTabTitle("   ")).toBe("Team");
  });
});
