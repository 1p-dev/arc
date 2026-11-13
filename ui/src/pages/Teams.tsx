import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Network, Plus } from "lucide-react";

import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { EMPTY_STATE_BUTTON_SIZE, ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";
import { teamsKind } from "@/components/projects/add-existing-kinds";
import { useAddExisting } from "@/components/projects/AddExistingSheet";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { useProject } from "@/contexts/ProjectContext";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { useAgentsMonitor } from "@/monitors/hooks";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { cn } from "@/lib/utils";
import { TeamRow } from "./teams/TeamRow";
import { TeamSheet } from "./teams/TeamSheet";
import { teamRoster } from "./teams/team-members";
import { teamsKeys, useTeams, useTeamsLiveRefresh } from "./teams/team-queries";
import { TEAMS_ASSIST_DEF } from "./teams/teams-assist";
import { useTeamDelete } from "./teams/useTeamDelete";
import { useTeamDuplicate } from "./teams/useTeamDuplicate";

const TEAMS_LEAD =
  "A team is a group of agents, each with a role in it: who leads, who does the work, who is called in for "
  + "what. Agents read it to decide who should take a piece of work; it is advice, not a rule.";

export default function Teams() {
  useAssistDefinition(TEAMS_ASSIST_DEF, "page");
  const { ready } = useProject();
  if (!ready) {
    return (
      <PageShell>
        <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          Loading project scope...
        </div>
      </PageShell>
    );
  }
  return <ResolvedTeams />;
}

/**
 * Every team as a row, in the style of the Project page's tables. The project
 * on screen narrows the list on the runtime (`teams.list` with `projectId`),
 * the one read that also says which members are in it, so a row can say how
 * many are not; All projects, or Projects off, reads every team, and in All
 * projects a row names the team's projects instead.
 */
function ResolvedTeams() {
  useTeamsLiveRefresh();
  const { enabled: projectsEnabled, allProjects, selectedProject, scopeProjectId, projects } = useProject();
  const createGuard = useProjectActionGuard("create");
  const [creating, setCreating] = useState(false);
  // Where a sheet's focus goes back to when the press that opened it focused nothing: the empty
  // state's button while it is there, else the header's New team (an added team takes the empty state away).
  const headerNewTeamRef = useRef<HTMLButtonElement>(null);
  const emptyNewTeamRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const addExisting = useAddExisting(teamsKind, {
    makeWith: "New team",
    onAdded: () => void queryClient.invalidateQueries({ queryKey: teamsKeys.all }),
    returnFocus: () => headerNewTeamRef.current,
  });
  const scoped = useTeams(scopeProjectId);
  const teams = useMemo(() => scoped.data ?? [], [scoped.data]);
  // Only asked when the project has none: are there teams elsewhere?
  const everywhere = useTeams(undefined, scopeProjectId !== undefined && scoped.isSuccess && teams.length === 0);
  const agentsSnapshot = useAgentsMonitor();
  const roster = useMemo(() => teamRoster(agentsSnapshot), [agentsSnapshot]);
  const teamDelete = useTeamDelete();
  const teamDuplicate = useTeamDuplicate();
  const projectNamesById = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const checkedIn = scopeProjectId !== undefined ? selectedProject?.name ?? "the selected project" : null;

  const description = !projectsEnabled
    ? TEAMS_LEAD
    : allProjects
      ? `${TEAMS_LEAD} Showing teams from every project.`
      : `${TEAMS_LEAD} Showing teams in ${selectedProject?.name ?? "the selected project"}.`;
  // A failed second read cannot say "none yet", so it falls back to "none in this project".
  const noneInProject = scopeProjectId !== undefined && (everywhere.isError || (everywhere.data?.length ?? 0) > 0);
  const emptySettled = scopeProjectId === undefined || !everywhere.isPending;
  // The empty state carries a New team of its own, unless the guard has taken it away (All projects, where the
  // header's disabled one is the only one left to say why): the header's goes while it does, at every width, so a
  // phone is not shown two.
  const emptyHasNewTeam = scoped.isSuccess && teams.length === 0 && emptySettled && (noneInProject || !createGuard.disabled);

  // The header's compact button, or the empty state's, in the size of the row it stands in.
  const newTeam = (place: "header" | "empty") => (
    <ProjectActionGuardTooltip reason={createGuard.reason}>
      <Button
        ref={place === "header" ? headerNewTeamRef : emptyNewTeamRef}
        type="button"
        size={place === "header" ? "sm" : EMPTY_STATE_BUTTON_SIZE}
        className={place === "header" ? "h-11 gap-1.5 px-3 text-xs sm:h-8" : undefined}
        onClick={() => setCreating(true)}
        disabled={createGuard.disabled}
      >
        <Plus aria-hidden className="h-3.5 w-3.5" strokeWidth={2.5} />
        New team
      </Button>
    </ProjectActionGuardTooltip>
  );

  return (
    <PageShell
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={Network}
          title="Teams"
          description={description}
          titleAction={(
            <AssistExplainButton
              prompt="Explain what teams are in Player One: what a member's role and title mean, how agents use a team to decide who takes a piece of work, and why a team is advice rather than a rule."
              title="Help with teams"
            />
          )}
          actions={emptyHasNewTeam ? undefined : newTeam("header")}
        />
      )}
    >
      <div data-assist-surface="Teams">
        {scoped.isPending || (scoped.isSuccess && teams.length === 0 && !emptySettled) ? (
          <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
            Loading teams...
          </div>
        ) : scoped.isError ? (
          <Notice tone="danger" accent>
            <NoticeText>
              Could not load teams{scoped.error instanceof Error ? `: ${scoped.error.message}` : "."}
            </NoticeText>
            <NoticeEnd>
              <Button type="button" size="sm" variant="secondary" className="h-8 text-xs" onClick={() => void scoped.refetch()}>
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : teams.length === 0 ? (
          noneInProject ? (
            <ProjectScopedEmptyState
              icon={Network}
              noun="teams"
              makes
              actions={<>{newTeam("empty")}{addExisting.button}</>}
            />
          ) : (
            <EmptyState
              icon={Network}
              title="No teams yet"
              description="Make a team, add its agents, and say what each one is for in it."
              action={createGuard.disabled ? undefined : newTeam("empty")}
            />
          )
        ) : (
          <ul aria-label="Teams" className={cn(SECTION_LIST_CLASS, "overflow-hidden")}>
            {teams.map((team) => (
              <TeamRow
                key={team.id}
                team={team}
                roster={roster}
                project={checkedIn}
                projectNames={projectsEnabled && allProjects ? team.projectIds.map((id) => projectNamesById.get(id) ?? id) : null}
                duplicate={teamDuplicate.action(team)}
                deleting={teamDelete.deletingId === team.id}
                onDelete={teamDelete.requestDelete}
              />
            ))}
          </ul>
        )}
      </div>
      <TeamSheet open={creating} onOpenChange={setCreating} returnFocus={() => emptyNewTeamRef.current ?? headerNewTeamRef.current} />
      {addExisting.sheet}
      {teamDuplicate.sheet}
      {teamDelete.dialog}
    </PageShell>
  );
}
