import { useMemo, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { Info, Loader2, MoreHorizontal, Network, Pencil, SearchX, Trash2 } from "lucide-react";

import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useProject } from "@/contexts/ProjectContext";
import { useGatewayStatus } from "@/gateway/hooks";
import { teamRefusalCode, type Team } from "@/gateway/teamsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";
import { TeamMembers } from "./TeamMembers";
import { TeamSheet } from "./TeamSheet";
import { teamRoster } from "./team-members";
import { useTeamsLiveRefresh } from "./team-queries";
import { TEAMS_ROUTE, teamPageHref, teamPageTab, type TeamPageTab } from "./team-routes";
import { TEAM_PAGE_ASSIST_DEFS, teamAssistId } from "./teams-assist";
import { useTeamDelete } from "./useTeamDelete";
import { useTeamDuplicate } from "./useTeamDuplicate";
import { useTeamOnScreen } from "./useTeamOnScreen";

/**
 * The muted line under the team's summary: how many projects the team is in, and Change, which opens the Projects
 * tab where they are changed. The names are the line's title, so a hover shows them; the tab lists them.
 */
function TeamProjectsLine({ team, onChange }: { team: Team; onChange: () => void }) {
  const { projects } = useProject();
  const names = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const count = team.projectIds.length;
  return (
    <span
      className="mt-1 block"
      data-team-projects
      title={count > 0 ? team.projectIds.map((id) => names.get(id) ?? id).join(", ") : undefined}
    >
      {count === 0 ? "Not in any project." : count === 1 ? "Member of 1 project." : `Member of ${count} projects.`}{" "}
      <Button
        type="button"
        variant="link"
        className="relative h-auto p-0 align-baseline text-sm text-foreground underline underline-offset-4"
        onClick={onChange}
      >
        {/* About 44px under a finger, with no change to the line's height. */}
        <ShellTouchReach className="-inset-3" />
        Change<span className="sr-only"> the team's projects</span>
      </Button>
    </span>
  );
}

/**
 * A team's own page, in the frame of every detail page (FlowDetail, the agent
 * page): the back button and the menu at the top, the team's name as its first
 * tab and Projects beside it. The first tab is the team: its name, summary and
 * Edit team, with the line of its projects under the summary, then its members
 * with the team view beside them. The team's description is not shown: it is
 * markdown written for agents, edited in the Edit team sheet. Once the team is
 * on screen it stays there: a failed refresh or a connection blip never swaps
 * it for an error or a loading state, which would unmount a sheet being typed
 * in.
 */
export default function TeamPage() {
  const params = useParams<{ teamId: string; tab?: string }>();
  const teamId = params.teamId ?? "";
  const tab = teamPageTab(params.tab);
  useAssistDefinitions(TEAM_PAGE_ASSIST_DEFS, tab ? teamAssistId(tab) : null, "tab");
  useTeamsLiveRefresh();
  const navigate = useNavigate();
  const { status } = useGatewayStatus();
  const { enabled: projectsEnabled, allProjects, selectedProject } = useProject();
  const { scopeReady, team, error, outsideProject } = useTeamOnScreen(teamId);
  const agentsSnapshot = useAgentsMonitor();
  const roster = useMemo(() => teamRoster(agentsSnapshot), [agentsSnapshot]);
  const teamDelete = useTeamDelete({ onDeleted: () => navigate(TEAMS_ROUTE, { replace: true }) });
  const teamDuplicate = useTeamDuplicate();
  const [editing, setEditing] = useState(false);
  const editRef = useRef<HTMLButtonElement>(null);

  // Projects off is read from the gateway's features, which a reconnect clears for a moment: only a
  // connected gateway's answer sends the page off its Projects tab.
  const projectsOff = !projectsEnabled && status === "connected";
  if (!tab || (tab === "projects" && projectsOff)) return <Navigate to={teamPageHref(teamId)} replace />;

  const tabs: TeamPageTab[] = projectsOff ? ["team"] : ["team", "projects"];
  const projectName = selectedProject?.name ?? "the selected project";
  // Checked against the selected project only (operator, 2026-11-12), and only when the team is in it.
  const checkedIn = projectsEnabled && !allProjects && !outsideProject ? projectName : null;
  const note = !projectsEnabled ? null : allProjects ? (
    <p className="text-sm text-muted-foreground">Select a project in the sidebar to see which members are in it.</p>
  ) : outsideProject ? (
    <Notice tone="info" accent compact className="w-full" data-team-outside-project>
      <Info aria-hidden />
      <NoticeText>This team is not in {projectName}, so its members are not checked against it.</NoticeText>
      <NoticeEnd>
        <Button type="button" size="sm" variant="secondary" className="h-11 text-xs sm:h-8" onClick={() => navigate(teamPageHref(teamId, "projects"))}>
          Projects
        </Button>
      </NoticeEnd>
    </Notice>
  ) : null;
  const menu: RowAction[] = team ? [teamDuplicate.action(team), {
    key: "delete",
    label: teamDelete.deletingId === team.id ? "Deleting…" : "Delete team",
    icon: Trash2,
    destructive: true,
    separatorBefore: true,
    disabled: teamDelete.deletingId === team.id,
    onSelect: () => { if (teamDelete.deletingId !== team.id) teamDelete.requestDelete(team); },
  }] : [];

  const stickyHeader = (
    <ResponsiveTabHeader
      role="navigation"
      aria-label="Team sections"
      leading={<PageBackButton to={TEAMS_ROUTE} label="Back to Teams" className="mr-2" />}
      persistentActions={team ? (
        <RowActionsDropdown
          items={menu}
          ariaLabel="Team actions"
          sheetTitle={team.name}
          contentClassName="w-56"
          trigger={(
            <Button type="button" variant="ghost" size="icon" className="relative h-8 w-8 text-muted-foreground" aria-label="Team actions">
              {/* 32px in the strip, about 44px under a finger. */}
              <ShellTouchReach />
              <MoreHorizontal aria-hidden className="h-4 w-4" />
            </Button>
          )}
        />
      ) : undefined}
    >
      {tabs.map((value) => (
        <ResponsiveTab key={value} active={tab === value} onClick={() => navigate(teamPageHref(teamId, value))}>
          {value === "team" ? team?.name ?? "Team" : "Projects"}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      fullBleedHeader
      stickyHeader={stickyHeader}
      pageHeader={tab === "team" && team ? (
        <PageHeader
          icon={Network}
          title={team.name}
          description={(
            <>
              {team.summary || "No summary yet."}
              {projectsEnabled ? <TeamProjectsLine team={team} onChange={() => navigate(teamPageHref(teamId, "projects"))} /> : null}
            </>
          )}
          actions={(
            <Button ref={editRef} type="button" size="sm" variant="secondary" className="h-11 gap-1.5 px-3 text-xs sm:h-8" onClick={() => setEditing(true)}>
              <Pencil aria-hidden className="h-3.5 w-3.5" />
              Edit team
            </Button>
          )}
        />
      ) : undefined}
    >
      <div data-assist-surface={tab === "team" ? "Team > Members" : "Team > Projects"} className="space-y-6">
        {team && teamRefusalCode(error) === "team_not_found" ? (
          <Notice tone="warning" accent compact className="w-full">
            <Info aria-hidden />
            <NoticeText>This team has been deleted. What is shown here is how it was.</NoticeText>
          </Notice>
        ) : null}
        {team ? (
          tab === "team" ? (
            <TeamMembers team={team} roster={roster} project={checkedIn} note={note} />
          ) : (
            <EntityProjectsTab entityType="team" entityId={team.id} entityLabel={`team '${team.name}'`} />
          )
        ) : error ? (
          <EmptyState
            icon={SearchX}
            title="Could not open this team"
            description={error instanceof Error ? error.message : "It may have been deleted."}
            action={<Button asChild size="sm" variant="secondary"><Link to={TEAMS_ROUTE}>Back to Teams</Link></Button>}
          />
        ) : (
          <div role="status" className="py-16 text-center text-sm text-muted-foreground">
            <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
            {scopeReady ? "Loading the team" : "Loading project scope..."}
          </div>
        )}
      </div>
      {team ? <TeamSheet open={editing} onOpenChange={setEditing} team={team} returnFocus={() => editRef.current} /> : null}
      {teamDuplicate.sheet}
      {teamDelete.dialog}
    </PageShell>
  );
}
