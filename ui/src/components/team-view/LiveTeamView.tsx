import { useMemo, type ReactNode } from "react";

import { Skeleton } from "@/components/ui/skeleton";
import { useProject } from "@/contexts/ProjectContext";
import { teamRefusalCode, type Team } from "@/gateway/teamsApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { useAgentsMonitor } from "@/monitors/hooks";
import { memberOutsideProject, resolveMemberAgent, teamRoster } from "@/pages/teams/team-members";
import { useTeamLiveRefresh } from "@/pages/teams/team-queries";
import { useTeamOnScreen } from "@/pages/teams/useTeamOnScreen";
import { TeamView } from "./TeamView";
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

/**
 * The live view of a team: `TeamView` over `useLiveTeam`, with a one-line answer in its place when the team was
 * deleted, could not be read or has no members yet, and a skeleton (after the loader's delay, never at once) while
 * it loads. `header` draws above the view once there is a team. Read only: a press on a member shows its popup.
 */
export function LiveTeamView({
  teamId,
  header,
  scrollClassName,
  className,
}: {
  teamId: string;
  header?: (team: Team) => ReactNode;
  scrollClassName?: string;
  className?: string;
}) {
  const live = useLiveTeam(teamId);
  const slow = useDelayedTrue(live.status === "loading", LOADER_DELAY_MS);
  if (live.status === "gone") return <p className="text-sm text-muted-foreground" data-team-live="gone">This team no longer exists.</p>;
  if (live.status === "failed") return <p className="text-sm text-muted-foreground" data-team-live="failed">The team could not be read.</p>;
  if (live.status === "loading") {
    return slow ? (
      <div role="status" aria-label="Loading the team" data-team-live="loading" className="flex justify-center gap-3 py-2">
        {[0, 1, 2].map((n) => (
          <Skeleton key={n} className="h-14 w-[5.5rem]" />
        ))}
      </div>
    ) : (
      <div data-team-live="loading" className="min-h-16" />
    );
  }
  const { team, entries, projectName } = live;
  return (
    <div data-team-live="ready" className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      {header?.(team)}
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">No members yet.</p>
      ) : (
        <TeamView entries={entries} label={`${team.name} team`} projectName={projectName} scrollClassName={scrollClassName} className={className} />
      )}
    </div>
  );
}
