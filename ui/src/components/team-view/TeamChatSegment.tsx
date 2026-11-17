import { Network, PanelRight } from "lucide-react";
import { memo } from "react";
import { Link } from "react-router-dom";

import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { usePanels } from "@/components/panels/usePanels";
import { Button } from "@/components/ui/button";
import type { Team } from "@/gateway/teamsApi";
import { requestPanelsReveal } from "@/lib/panels-reveal";
import { teamPageHref } from "@/pages/teams/team-routes";
import { LiveTeamView } from "./LiveTeamView";
import { teamTabTitle } from "./team-tab-title";

/** The line over the team in the chat: its name and size, and the two ways on, which are the operator's. */
function TeamChatHeader({ team, sessionKey }: { team: Team; sessionKey: string | undefined }) {
  const panels = usePanels(sessionKey);
  const tab = panels.state.tabs.find((t) => t.kind === "team" && t.source.teamId === team.id);
  const openInTab = () => {
    if (!sessionKey) return;
    if (tab) panels.focus(tab.id);
    else void panels.open({ kind: "team", title: teamTabTitle(team.name), source: { teamId: team.id } });
    requestPanelsReveal(sessionKey);
  };
  const count = team.members.length;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Network aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
        <p className="min-w-0 truncate text-sm font-medium text-foreground">{team.name}</p>
        <span className="shrink-0 text-xs text-muted-foreground">{count === 1 ? "1 member" : `${count} members`}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {sessionKey ? (
          <Button type="button" size="sm" variant="secondary" className="h-11 gap-1.5 px-3 text-xs sm:h-8" onClick={openInTab}>
            <PanelRight aria-hidden className="h-3.5 w-3.5" />
            {tab ? "Show tab" : "Open in a tab"}
            <span className="sr-only"> for {team.name}</span>
          </Button>
        ) : null}
        <Button asChild type="button" size="sm" variant="ghost" className="h-11 px-3 text-xs sm:h-8">
          <Link to={teamPageHref(team.id)}>
            Team page<span className="sr-only"> for {team.name}</span>
          </Link>
        </Button>
      </div>
    </div>
  );
}

/**
 * The team's card in the chat: the live team view, compact, on the surface tier as the chat's cards are, over a line
 * with Open in a tab (the operator's own `panels.open`, a team tab, in the chat `sessionKey` names) and a link to the
 * team's page. It redraws as the team changes, so a team being built grows in front of the person.
 */
export function TeamChatCard({ teamId, sessionKey }: { teamId: string; sessionKey: string | undefined }) {
  return (
    <div data-team-chat={teamId} className="my-2 flex max-w-full flex-col rounded-xl bg-card p-3 shadow-surface">
      <LiveTeamView teamId={teamId} header={(team) => <TeamChatHeader team={team} sessionKey={sessionKey} />} scrollClassName="max-h-[22rem]" />
    </div>
  );
}

/**
 * A team the agent showed with `team_list` (`show: "chat"`), drawn under the call in the chat it was shown in. The agent
 * has its own tool for the same views (`team_list`'s `show`), so nothing here is the UI's alone.
 */
export const TeamChatSegment = memo(function TeamChatSegment({ teamId }: { teamId: string }) {
  const { sessionKey } = useChatComposer();
  return <TeamChatCard teamId={teamId} sessionKey={sessionKey || undefined} />;
});
