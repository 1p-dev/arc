/**
 * The teams galleries' fixtures and their stand-in answers: the agents, the teams and what the stand-in gateway says to
 * `teams.*`, `agents.list` and `project.*`, shared by `gallery-teams.tsx` (the real Teams pages) and
 * `gallery-team-view.tsx` (the team view in a tab and in the chat). Nothing here ships.
 *
 * Two teams, Research (led by Lead, with a description in markdown: the notes agents read) and Writers, both in the
 * Default Project; `seedTeams` adds one more of the team view's sizes. `teams.duplicate` copies a team with copies of
 * its members and refuses a name a team in its projects has, as the runtime does, `teams.member.set` changes a member
 * of one team, and `project.link` puts a team in another project, and the reads follow. The agents that may join are
 * named on their contact cards, as a live instance's are, so a name need not hold the id: `general` is called Atlas.
 * Each has a model, which is the line its picker row shows under the name.
 */
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";

export const AGENTS = [
  { id: "lead", name: "Lead", model: "claude-opus-4-1" },
  { id: "general", name: "Atlas", model: "claude-sonnet-4-5" },
  { id: "counsel", name: "General Counsel", model: "gpt-5" },
  { id: "scout", name: "Scout", model: "gpt-5-mini" },
];

export function team(
  id: string,
  name: string,
  summary: string,
  members: Array<{ agentId: string; role: string; title: string; summary?: string; inProject?: boolean }>,
  description = "",
) {
  return {
    id,
    name,
    summary,
    description,
    createdAt: "2026-11-12T09:00:00.000Z",
    updatedAt: "2026-11-12T09:00:00.000Z",
    members: members.map((m, position) => ({ summary: "", description: "", ...m, position })),
    projectIds: [DEFAULT_PROJECT_ID],
  };
}

export const TEAMS = [
  team(
    "research",
    "Research",
    "Finds things out",
    [{ agentId: "lead", role: "manager", title: "Lead" }],
    "## The work it takes on\n\n- Briefs that need sources found and read\n- **Fact checks** before anything is published\n\nLead places each brief; ask Lead first.",
  ),
  team("writers", "Writers", "Drafts and edits", []),
];

/**
 * `team=platform`: sixteen people, a manager and fifteen workers, for a team that fills its panel. `solo`, `six` and
 * `fifty` are the team view's three sizes (one member; six with two managers; fifty, two managers over forty-eight
 * workers in four roles). A team's agents join the roster only when it is the one asked for, so the other pages'
 * pickers keep the four agents they were built on.
 */
export function seedTeams(which: string | null): void {
  const people = (prefix: string, count: number, role: string, from = 0): Array<[string, string, string]> =>
    Array.from({ length: count }, (_, i) => [`${prefix}${i + 1}`, `${prefix[0].toUpperCase()}${prefix.slice(1)} ${i + 1}`, role]);
  const add = (id: string, name: string, summary: string, rows: Array<[string, string, string, string?]>) => {
    AGENTS.push(...rows.map(([agentId, label]) => ({ id: agentId, name: label, model: "claude-sonnet-4-5" })));
    TEAMS.push(team(id, name, summary, rows.map(([agentId, , role, title]) => ({ agentId, role, title: title ?? "", inProject: true }))));
  };
  if (which === "platform") {
    add("platform", "Platform", "Runs the platform", [
      ["morgan", "Morgan", "manager", "Head of platform"],
      ...(["Avery", "Blake", "Casey", "Ash", "Alder", "Aspen", "Birch", "Briar", "Cedar", "Cypress", "Clover", "Rowan", "Wren", "Sage"] as const).map(
        (name): [string, string, string, string] => [name.toLowerCase(), name, "worker", "Engineer"],
      ),
      ["bramble", "Bramble", "specialist", "Reviewer"],
    ]);
  }
  if (which === "solo") add("solo", "Solo", "One agent", [["ada", "Ada", "manager", "Lead"]]);
  if (which === "six") {
    add("six", "Six", "Two managers and four workers", [
      ["ada", "Ada", "manager", "Head of research"],
      ["bo", "Bo", "manager", "Head of legal"],
      ["cy", "Cy", "worker", "Fact checker"],
      ["di", "Di", "worker", "Editor"],
      ["ed", "Ed", "specialist", "Sourcing"],
      ["fay", "Fay", "Reviewer", "Compliance"],
    ]);
  }
  if (which === "fifty") {
    add("fifty", "Fifty", "A team at its limit", [
      ["ada", "Ada", "manager", "Head of operations"],
      ["bo", "Bo", "manager", "Head of delivery"],
      ...people("worker", 28, "worker"),
      ...people("specialist", 12, "specialist"),
      ...people("reviewer", 6, "Reviewer"),
      ...people("analyst", 2, "Analyst"),
    ]);
  }
}

/** A team as a read naming `projectId` answers it: each member says whether its agent is in that project. */
export function scoped(row: (typeof TEAMS)[number], projectId: unknown) {
  return typeof projectId === "string" ? { ...row, members: row.members.map((m) => ({ ...m, inProject: true })) } : row;
}

/** What this gallery answers itself; undefined leaves the read to the shell's stand-in. */
export function answer(method: string, p: Record<string, unknown>): unknown {
  switch (method) {
    case "agents.list":
      return { agents: AGENTS, defaultId: "lead" };
    case "project.members.list":
      return { entityIds: AGENTS.map((a) => a.id), linkedEntityIds: AGENTS.map((a) => a.id) };
    case "teams.get": {
      const row = TEAMS.find((t) => t.id === p.id);
      return row ? { team: scoped(row, p.projectId) } : { ok: false, code: "team_not_found", message: `There is no team ${String(p.id)}.` };
    }
    case "teams.list":
      return {
        teams: TEAMS.filter((t) => typeof p.projectId !== "string" || t.projectIds.includes(p.projectId)).map((t) => scoped(t, p.projectId)),
      };
    case "teams.duplicate": {
      const source = TEAMS.find((t) => t.id === p.teamId);
      if (!source) return { ok: false, code: "team_not_found", message: `There is no team ${String(p.teamId)}.` };
      const made = TEAMS.find((t) => t.id === p.id);
      if (made) return { team: made };
      const name = String(p.name ?? "").trim();
      const folded = (text: string) => text.trim().toLowerCase();
      const rival = TEAMS.find((t) => folded(t.name) === folded(name) && t.projectIds.some((id) => source.projectIds.includes(id)));
      if (rival) {
        return { ok: false, code: "team_name_taken", field: "name", message: `Default Project already has a team named ${rival.name}. Give the copy another name.` };
      }
      const copy = {
        ...source,
        id: typeof p.id === "string" ? p.id : `copy-${TEAMS.length}`,
        name,
        members: source.members.map((m) => ({ ...m })),
        projectIds: [...source.projectIds],
      };
      TEAMS.push(copy);
      return { team: copy };
    }
    case "teams.member.set": {
      const row = TEAMS.find((t) => t.id === p.teamId);
      if (!row) return { ok: false, code: "team_not_found", message: `There is no team ${String(p.teamId)}.` };
      const { teamId: _teamId, ...fields } = p;
      const known = row.members.some((m) => m.agentId === fields.agentId);
      row.members = known
        ? row.members.map((m) => (m.agentId === fields.agentId ? { ...m, ...fields } : m))
        : [...row.members, { agentId: String(fields.agentId), role: "worker", title: "", summary: "", description: "", position: row.members.length, ...fields }];
      return { team: row };
    }
    case "project.link": {
      const row = p.entityType === "team" ? TEAMS.find((t) => t.id === p.entityId) : undefined;
      if (row && typeof p.projectId === "string" && !row.projectIds.includes(p.projectId)) row.projectIds.push(p.projectId);
      return { ok: true };
    }
    default:
      return undefined;
  }
}


type Subscribable = { on: (event: string, handler: (payload: unknown) => void) => () => void };

/**
 * Makes the stand-in gateway announce changes as the runtime does, for a page to watch a team grow:
 * `window.__teamsGallery.addMember(teamId, agentId, role, title?)` and `.removeMember(teamId, agentId)` write the
 * stand-in team and send `teams.changed { teamIds }`, as a write by an agent would. A member added is an agent the
 * roster may not know yet, so it is added to the roster as well.
 */
export function installGrowthHook(gateway: Subscribable): void {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const on = gateway.on.bind(gateway);
  gateway.on = (event, handler) => {
    const set = handlers.get(event) ?? new Set();
    set.add(handler);
    handlers.set(event, set);
    const off = on(event, handler);
    return () => {
      set.delete(handler);
      off();
    };
  };
  const announce = (teamId: string) => handlers.get("teams.changed")?.forEach((handler) => handler({ teamIds: [teamId] }));
  const row = (teamId: string) => {
    const found = TEAMS.find((t) => t.id === teamId);
    if (!found) throw new Error(`no team ${teamId}`);
    return found;
  };
  (window as unknown as { __teamsGallery: unknown }).__teamsGallery = {
    addMember(teamId: string, agentId: string, role = "worker", title = "") {
      const team = row(teamId);
      if (!AGENTS.some((agent) => agent.id === agentId)) AGENTS.push({ id: agentId, name: agentId[0].toUpperCase() + agentId.slice(1), model: "claude-sonnet-4-5" });
      team.members = [...team.members, { agentId, role, title, summary: "", description: "", position: team.members.length, inProject: true }];
      announce(teamId);
    },
    removeMember(teamId: string, agentId: string) {
      const team = row(teamId);
      team.members = team.members.filter((member) => member.agentId !== agentId);
      announce(teamId);
    },
  };
}
