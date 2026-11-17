import type { TeamMember } from "@/gateway/teamsApi";
import type { MemberAgent } from "@/pages/teams/team-members";

/**
 * One member as the team view draws it: the member itself, the agent behind it (its face and name, or that it is
 * missing or not yet known), and whether to warn that the agent is outside the project the members are checked
 * against. The view takes this and nothing of any page.
 */
export type TeamViewEntry = TeamMember & {
  agent: MemberAgent;
  outside: boolean;
};
