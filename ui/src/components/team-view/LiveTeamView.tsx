import type { ReactNode } from "react";

import { Skeleton } from "@/components/ui/skeleton";
import type { Team } from "@/gateway/teamsApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { TeamView } from "./TeamView";
import { useLiveTeam } from "./use-live-team";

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
      {entries.length === 0 ? <p className="text-sm text-muted-foreground">No members yet.</p> : null}
      {/* Mounted with no members too, drawing nothing, so the first member added grows in. */}
      <TeamView entries={entries} label={`${team.name}, managers and workers`} projectName={projectName} scrollClassName={scrollClassName} className={className} />
    </div>
  );
}
