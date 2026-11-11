import { defineAssist, type SiteAssistDefinition } from "@/site-assist/schema";
import type { TeamPageTab } from "./team-routes";

/**
 * Site assist for Teams (building-page-assistant). Nothing an agent can act
 * with backs the page yet (no teams tool and no `ui-teams` skill), so each
 * definition is `info`: the assistant can explain the page and the operator
 * acts on it. The lane that ships the tools and the skill raises the level
 * and names them.
 */
const INFO_NOTE =
  "The assistant can explain teams and this page; it cannot change a team yet, so the operator makes the " +
  "changes on the page. Nothing about a team is enforced: a role guides the agent that holds it, and the chart " +
  "is advice to the system, not a chain of command.";

export const TEAMS_ASSIST_DEF = defineAssist({
  id: "teams",
  title: "Teams",
  coverage: { level: "info", notes: INFO_NOTE },
  summary:
    "The Teams page: every team in the selected project (or in every project when All projects is on), each drawn " +
    "as an org chart of its agents' picture cards. A card shows the member's role (manager, worker, specialist or " +
    "any other word) and its title, under the member it reports to; members who report to no one sit on the top " +
    "row. A card warns when the agent is not in the project on screen and offers Add to project; a card for an " +
    "agent that no longer exists says Missing. Right-click a card for Open agent, Edit member and Add to project. " +
    "Each team has Open, Add member and a menu with Open and Delete team. New team makes a team in the selected " +
    "project and is unavailable in All projects.",
  panel: {
    title: "Teams",
    placeholder: "Ask about your teams…",
    greeting: "I can explain what teams are for and how to set one up here.",
  },
  prompts: [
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
    coverage: { level: "info", notes: INFO_NOTE },
    summary:
      "One team's own page, first tab, labelled with the team's name: its org chart, then About this team, where " +
      "the name, the one-line summary and the description are edited in place and apply as soon as a field is " +
      "left. When the team is not in the selected project, a note says so and the member warnings are left out. " +
      "The menu at the top right holds Delete team.",
  }),
  members: defineAssist({
    id: "team-members",
    title: "Team: Members",
    coverage: { level: "info", notes: INFO_NOTE },
    summary:
      "The team's Members tab. Add member opens the agent picker and adds the chosen agent at once, as a worker; a " +
      "team holds at most 50. For each member: Role (suggests manager, worker and specialist, takes any text), " +
      "Title, Reports to (No one, or another member; members below it are not offered, since that would make a " +
      "loop), Summary and Description, each applied as soon as it is left, with no Save button. A refused change " +
      "keeps what was typed and shows why under the field. The cross asks before removing a member. A member whose " +
      "agent is not in the project on screen carries a warning with Add to project.",
  }),
  projects: defineAssist({
    id: "team-projects",
    title: "Team: Projects",
    coverage: { level: "info", notes: INFO_NOTE },
    summary:
      "The team's Projects tab: the projects it belongs to, as checkboxes, since a team can be in several. Ticking " +
      "or clearing one applies at once. The team's members need not be in its projects; the chart warns where one " +
      "is not.",
  }),
};

export const TEAM_PAGE_ASSIST_DEFS = Object.values(TEAM_TAB_DEFS);

export function teamAssistId(tab: TeamPageTab): string {
  return TEAM_TAB_DEFS[tab].id;
}
