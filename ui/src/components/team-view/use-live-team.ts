import { useMemo } from "react";

import { useProject } from "@/contexts/ProjectContext";
import { teamRefusalCode, type Team } from "@/gateway/teamsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import { memberOutsideProject, resolveMemberAgent, teamRoster } from "@/pages/teams/team-members";
import { useTeamLiveRefresh } from "@/pages/teams/team-queries";
import { useTeamOnScreen } from "@/pages/teams/useTeamOnScreen";
import type { TeamViewEntry } from "./types";

export type LiveTeam =
  | { status: "loading" }
  | { status: "gone" }
  | { status: "failed" }
  | { status: "ready"; team: Team; entries: TeamViewEntry[]; projectName: string | null };

/**
 * One team, kept up to date: read through the page's own queries (`teams.get`, with the project on screen so each
 * member says whether its agent is in it) and read again on every `teams.changed` for it, so a view of it redraws as
 * the team is written. A team that was deleted answers `gone`, and a read that failed with nothing to show `failed`.
 */
export function useLiveTeam(teamId: string): LiveTeam {
  useTeamLiveRefresh(teamId);
  const { team, error, outsideProject } = useTeamOnScreen(teamId);
  const agents = useAgentsMonitor();
  const roster = useMemo(() => teamRoster(agents), [agents]);
  const { enabled, allProjects, selectedProject } = useProject();
  // Checked against the selected project only, and only when the team is in it (the Teams page's rule).
  const projectName = enabled && !allProjects && !outsideProject ? (selectedProject?.name ?? "the selected project") : null;
  const gone = teamRefusalCode(error) === "team_not_found";
  const entries = useMemo<TeamViewEntry[]>(
    () =>
      (team?.members ?? []).map((member) => {
        const agent = resolveMemberAgent(member, roster);
        return { ...member, agent, outside: projectName !== null && memberOutsideProject(member, agent) };
      }),
    [projectName, roster, team],
  );
  if (gone) return { status: "gone" };
  if (team) return { status: "ready", team, entries, projectName };
  return error ? { status: "failed" } : { status: "loading" };
}
