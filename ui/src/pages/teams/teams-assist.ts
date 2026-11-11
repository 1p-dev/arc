import { defineAssist, type SiteAssistDefinition } from "@/site-assist/schema";
import type { TeamPageTab } from "./team-routes";

/**
 * Site assist for Teams (building-page-assistant). The `ui-teams` skill these
 * name is written by the skills lane; until it ships, the summaries below are
 * what the assistant gets.
 */
const TOOLS_NOTE =
  "Teams are read with the `team_list` tool and changed with the `team_admin` tool (create, update, delete, " +
  "set_member, remove_member), which the main agent holds and a team's manager holds for its own team. Adding a " +
  "team or an agent to a project uses the `project_admin` tool. Nothing about a team is enforced: a role guides " +
  "the agent that holds it, and the chart is advice to the system, not a chain of command.";

export const TEAMS_ASSIST_DEF = defineAssist({
  id: "teams",
  title: "Teams",
  coverage: { level: "partial", notes: TOOLS_NOTE },
  summary:
    "The Teams page: every team in the selected project (or in every project when All projects is on), each drawn " +
    "as an org chart of its agents' picture cards. A card shows the member's role (manager, worker, specialist or " +
    "any other word) and its title, under the member it reports to; members who report to no one sit on the top " +
    "row. A card warns when the agent is not in the project on screen and offers Add to project; a card for an " +
    "agent that no longer exists says Missing. Each team has Open, Add member and a menu with Delete team. New team " +
    "makes a team in the selected project and is unavailable in All projects.",
  skills: ["ui-teams"],
  panel: {
    title: "Teams",
    placeholder: "Ask about your teams…",
    greeting: "I can set up a team for a job, or explain who does what in the teams you have.",
  },
  prompts: [
    {
      id: "build-team",
      label: "Help me build a team",
      mode: "draft",
      prompt:
        "Help me build a team. Ask me what the team is for, suggest which of my agents should be in it and as " +
        "what, then set it up.",
    },
    {
      id: "explain-teams",
      label: "What are teams for?",
      prompt: "Explain what a team is in Player One, what a member's role and title do, and why the chart is only advice.",
    },
  ],
});

const TEAM_TAB_DEFS: Record<TeamPageTab, SiteAssistDefinition> = {
  chart: defineAssist({
    id: "team-chart",
    title: "Team: Chart",
    coverage: { level: "partial", notes: TOOLS_NOTE },
    summary:
      "One team's own page, first tab, labelled with the team's name: its org chart, then About this team, where " +
      "the name, the one-line summary and the description are edited in place and apply as soon as a field is " +
      "left. The menu at the top right holds Delete team.",
    skills: ["ui-teams"],
    prompts: [
      {
        id: "review-team",
        label: "Review this team",
        prompt: "Review this team: is each member's role and title clear, and is anyone missing or not in this project?",
      },
    ],
  }),
  members: defineAssist({
    id: "team-members",
    title: "Team: Members",
    coverage: { level: "partial", notes: TOOLS_NOTE },
    summary:
      "The team's Members tab. Add member opens the agent picker and adds the chosen agent at once, as a worker. " +
      "For each member: Role (suggests manager, worker and specialist, takes any text), Title, Reports to (No one, " +
      "or another member; members below it are not offered, since that would make a loop), Summary and " +
      "Description, each applied as soon as it is left, with no Save button; the cross removes the member at once. " +
      "A member whose agent is not in the project on screen carries a warning with Add to project.",
    skills: ["ui-teams"],
    prompts: [
      {
        id: "write-roles",
        label: "Write the members' roles",
        mode: "draft",
        prompt: "Help me write each member's role, title and summary in this team so it is clear who should take which work.",
      },
    ],
  }),
  projects: defineAssist({
    id: "team-projects",
    title: "Team: Projects",
    coverage: { level: "partial", notes: TOOLS_NOTE },
    summary:
      "The team's Projects tab: the projects it belongs to, as checkboxes, since a team can be in several. Ticking " +
      "or clearing one applies at once. The team's members need not be in its projects; the chart warns where one " +
      "is not.",
    skills: ["ui-teams"],
  }),
};

export const TEAM_PAGE_ASSIST_DEFS = Object.values(TEAM_TAB_DEFS);

export function teamAssistId(tab: TeamPageTab): string {
  return TEAM_TAB_DEFS[tab].id;
}
