import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";

import type { Team } from "@/gateway/teamsApi";
import { teamPageHref } from "@/pages/teams/team-routes";
import { LiveTeamView } from "./LiveTeamView";

/** The line over a team's tab: its summary, and the way to its page, where it is changed. */
function TeamTabHeader({ team }: { team: Team }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">{team.summary || "No summary yet."}</p>
      <Link
        to={teamPageHref(team.id)}
        className="relative inline-flex shrink-0 items-center gap-1 text-sm font-medium text-foreground underline underline-offset-4 hover:text-primary"
      >
        {/* About 44px under a finger, with no change to the line's height. */}
        <span aria-hidden className="absolute -inset-x-2 -inset-y-3" />
        Open the team's page
        <ArrowUpRight aria-hidden className="h-3.5 w-3.5" />
      </Link>
    </div>
  );
}

/**
 * A team tab beside the chat (panel kind `team`, private-repo/1p/plans/panels/): the live team view, read only,
 * filling the tab and scrolling inside it only when the team does not fit. It redraws on every change to the team,
 * so a team the agent is building grows in front of the person; the way to change it is the team's page, which a
 * link leads to.
 */
export function TeamTabBody({ teamId }: { teamId: string }) {
  return (
    <div data-team-tab={teamId} className="flex h-full min-h-0 flex-col bg-card px-5 py-6">
      <div className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col">
        <LiveTeamView teamId={teamId} header={(team) => <TeamTabHeader team={team} />} className="flex-1" scrollClassName="h-full" />
      </div>
    </div>
  );
}
