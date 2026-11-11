import { useMemo } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { Loader2, MoreHorizontal, Network, SearchX, Trash2 } from "lucide-react";

import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { Button } from "@/components/ui/button";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { useProject } from "@/contexts/ProjectContext";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";
import { TeamAbout } from "./TeamAbout";
import { TeamChart } from "./TeamChart";
import { TeamMembersTab } from "./TeamMembersTab";
import { agentsIndex } from "./team-members";
import { useTeam, useTeamsLiveRefresh } from "./team-queries";
import { TEAMS_ROUTE, teamPageHref, teamPageTab, type TeamPageTab } from "./team-routes";
import { TEAM_PAGE_ASSIST_DEFS, teamAssistId } from "./teams-assist";
import { useTeamDelete } from "./useTeamDelete";

const TAB_LABEL: Record<Exclude<TeamPageTab, "chart">, string> = { members: "Members", projects: "Projects" };

/**
 * A team's own page, in the frame of every detail page (FlowDetail, the agent
 * page): the back button and the menu at the top, the team's name as its first
 * tab, which holds the chart and the team's own words; Members and Projects
 * open straight under the menu.
 */
export default function TeamPage() {
  const params = useParams<{ teamId: string; tab?: string }>();
  const teamId = params.teamId ?? "";
  const tab = teamPageTab(params.tab);
  useAssistDefinitions(TEAM_PAGE_ASSIST_DEFS, tab ? teamAssistId(tab) : null, "tab");
  useTeamsLiveRefresh();
  const navigate = useNavigate();
  const { enabled: projectsEnabled, scopeProjectId } = useProject();
  const query = useTeam(teamId, scopeProjectId);
  const team = query.data;
  const { data: agentsData } = useAgentsMonitor();
  const agents = useMemo(() => agentsData?.agents ?? [], [agentsData?.agents]);
  const agentsById = useMemo(() => agentsIndex(agents), [agents]);
  const teamDelete = useTeamDelete({ onDeleted: () => navigate(TEAMS_ROUTE, { replace: true }) });

  if (!tab || (tab === "projects" && !projectsEnabled)) return <Navigate to={teamPageHref(teamId)} replace />;

  const tabs: TeamPageTab[] = projectsEnabled ? ["chart", "members", "projects"] : ["chart", "members"];
  const tabLabel = (value: TeamPageTab) => (value === "chart" ? team?.name ?? "Team" : TAB_LABEL[value]);
  const menu: RowAction[] = team ? [{
    key: "delete",
    label: teamDelete.deletingId === team.id ? "Deleting…" : "Delete team",
    icon: Trash2,
    destructive: true,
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
        <ResponsiveTab
          key={value}
          active={tab === value}
          count={value === "members" && team ? team.members.length : undefined}
          onClick={() => navigate(teamPageHref(teamId, value))}
        >
          {tabLabel(value)}
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  return (
    <PageShell
      fullBleedHeader
      stickyHeader={stickyHeader}
      pageHeader={tab === "chart" && team ? (
        <PageHeader icon={Network} title={team.name} description={team.summary || "No summary yet."} />
      ) : undefined}
    >
      <div data-assist-surface={`Team > ${tab === "chart" ? "Chart" : TAB_LABEL[tab]}`}>
        {query.isError ? (
          <EmptyState
            icon={SearchX}
            title="Could not open this team"
            description={query.error instanceof Error ? query.error.message : "It may have been deleted."}
            action={<Button asChild size="sm" variant="secondary"><Link to={TEAMS_ROUTE}>Back to Teams</Link></Button>}
          />
        ) : !team ? (
          <div role="status" className="py-16 text-center text-sm text-muted-foreground">
            <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
            Loading the team
          </div>
        ) : tab === "chart" ? (
          <div className="space-y-8">
            <TeamChart members={team.members} agentsById={agentsById} label={`${team.name} chart`} />
            <TeamAbout team={team} />
          </div>
        ) : tab === "members" ? (
          <TeamMembersTab team={team} agents={agents} agentsById={agentsById} />
        ) : (
          <EntityProjectsTab entityType="team" entityId={team.id} entityLabel={`team '${team.name}'`} />
        )}
      </div>
      {teamDelete.dialog}
    </PageShell>
  );
}
