import { defineAssist, type SiteAssistDefinition } from "@/site-assist/schema";
import type { TeamPageTab } from "./team-routes";

/**
 * Site assist for Teams (building-page-assistant). The `ui-teams` skill holds
 * how the page works, and the assistant acts on it end to end: `team_list`
 * reads teams, `team_admin` makes, changes, duplicates and deletes them and
 * their members, and `project_membership` (entity type team) moves a team
 * between projects. So every definition is `full`.
 */
const TEAMS_NOTE =
  "The assistant reads teams with `team_list` and makes, changes, duplicates and deletes them and their members " +
  "with `team_admin`; the page updates live. The main agent changes any team; another agent changes only a team in " +
  "which its role is manager. A team has no reporting lines: a member is a manager or a worker by its role. " +
  "Nothing about a team is enforced: a role guides the agent that holds it, and a team is advice, not a chain " +
  "of command. `team_list` with `show` draws a team for the operator, in the chat or in a tab beside it.";

const PROJECTS_NOTE =
  "The assistant adds a team to a project or takes it out with `project_membership` (entity type team), and the " +
  "tab updates live.";

const TEAMS_SKILLS = ["ui-teams"];

export const TEAMS_ASSIST_DEF = defineAssist({
  id: "teams",
  title: "Teams",
  coverage: { level: "full", notes: TEAMS_NOTE },
  skills: TEAMS_SKILLS,
  summary:
    "The Teams page: every team in the selected project (or in every project when All projects is on), one row " +
    "a team. A row shows the team's name and summary, up to five member faces and the member count, and a warning " +
    "such as \"2 not in Alpha Project\" when some members' agents are not in the selected project, or \"1 missing\" " +
    "when an agent no longer exists; in All projects it names the team's projects instead. Pressing a row opens " +
    "the team; its ... menu, or a right-click, holds Open, Duplicate team… and Delete team. New team opens a sheet " +
    "for the name, summary and notes for agents (markdown), and is unavailable in All projects. Duplicate team… " +
    "asks for the copy's name (\"Research copy\" to start with) and makes a team with the same agents in the same " +
    "roles and titles, in the same projects; it keeps no link to the original, so either can change alone.",
  panel: {
    title: "Teams",
    placeholder: "Ask about your teams…",
    greeting: "I can explain what teams are for and how to set one up here.",
  },
  prompts: [
    {
      id: "explain-teams",
      label: "What are teams for?",
      prompt: "Explain what a team is in Player One, what a member's role and title do, and why a team is only advice.",
    },
  ],
});

const TEAM_TAB_DEFS: Record<TeamPageTab, SiteAssistDefinition> = {
  team: defineAssist({
    id: "team-members",
    title: "Team: Members",
    coverage: { level: "full", notes: TEAMS_NOTE },
    skills: TEAMS_SKILLS,
    summary:
      "One team's own page, first tab, labelled with the team's name. Its Team actions menu (... at the top right) " +
      "holds Duplicate team…, which makes a copy with the same agents in the same roles and titles and no " +
      "link back, and Delete team. At the top: the name, the summary and Edit " +
      "team, which opens a sheet for the name, summary and notes for agents (the team's description: markdown, " +
      "with a preview, never shown on the page); under the summary one line, \"Member of 2 projects. Change\", " +
      "whose Change opens the Projects tab. Then Members: a count (\"4 of 6 in Alpha Project\" with " +
      "a project selected), Add member, and one row a member with its role, its title and summary. Beside the list " +
      "(under it on a narrow screen) the team view draws the team: its managers above a dividing line labelled " +
      "Workers, and its workers stacked in groups by role, Worker first, then Specialist, then any other role " +
      "alphabetically. A group shows overlapping faces with its role and count, and opens to its members when " +
      "pressed; a group of one shows the member itself. A member shows its face, name and title, with a popup of " +
      "the whole name, title and role, and a warning mark when its agent is not in the selected project. " +
      "Pressing a row, or a member in the team view, opens the member's sheet: Role (Manager, " +
      "Worker, Specialist or Other with any word), Title, " +
      "Summary and notes for agents in markdown, written on Save; " +
      "Cancel writes nothing, and Remove from team asks first. When members' agents are not in the selected " +
      "project, a notice names them with one button that adds them all, and each such row has Add. A team has no " +
      "reporting lines and needs no manager; the managers and workers split is by role alone.",
  }),
  projects: defineAssist({
    id: "team-projects",
    title: "Team: Projects",
    coverage: { level: "full", notes: PROJECTS_NOTE },
    skills: TEAMS_SKILLS,
    summary:
      "The team's Projects tab, headed \"Projects this team works in\": the projects it belongs to, as checkboxes, " +
      "since a team can be in several. Ticking or clearing one applies at once, and clearing its last project " +
      "moves it to the Default Project. Putting a team in a project does not add its members' agents to it; they " +
      "are added from the team's first tab.",
  }),
};

export const TEAM_PAGE_ASSIST_DEFS = Object.values(TEAM_TAB_DEFS);

export function teamAssistId(tab: TeamPageTab): string {
  return TEAM_TAB_DEFS[tab].id;
}
