import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { useProject } from "@/contexts/ProjectContext";
import { teamRefusalCode, type Team } from "@/gateway/teamsApi";
import { teamsKeys, useTeam } from "./team-queries";

export type TeamOnScreen = {
  /** Whether the project scope has resolved; nothing is read before it has. */
  scopeReady: boolean;
  team: Team | undefined;
  error: unknown;
  /** The team is not in the project on screen, so it was read without it and its members carry no warnings. */
  outsideProject: boolean;
};

/** Read without the project since this scope's refusal; `firstAnswerAt` is that read's first answer. */
type Outside = { key: string; firstAnswerAt: number | null };

/**
 * The team a page shows, read with the project on screen so its members say
 * whether they are in it. The runtime refuses that read (`team_not_in_project`)
 * for a team not linked to the project: a deep link to another project's team,
 * or the project just unticked on the Projects tab. The team is then read
 * without the project, and read with it again once a later answer says it is
 * back in the project. Only a later answer counts, so answers that disagree
 * can never send the page back and forth on their own. When the read without
 * the project fails, the team the scoped read last answered stays on screen.
 */
export function useTeamOnScreen(teamId: string): TeamOnScreen {
  const queryClient = useQueryClient();
  const { ready, scopeProjectId } = useProject();
  const scopeKey = `${teamId}\u0000${scopeProjectId ?? ""}`;
  const [outside, setOutside] = useState<Outside | null>(null);
  const outsideProject = scopeProjectId !== undefined && outside?.key === scopeKey;
  const query = useTeam(teamId, outsideProject ? undefined : scopeProjectId, ready);
  const answered = query.data !== undefined && !query.isPlaceholderData;

  // At render, so the refusal never paints as "could not open this team".
  if (!outsideProject && scopeProjectId !== undefined && teamRefusalCode(query.error) === "team_not_in_project") {
    setOutside({ key: scopeKey, firstAnswerAt: null });
  }
  const firstAnswerAt = outsideProject ? outside?.firstAnswerAt ?? null : null;
  if (outsideProject && firstAnswerAt === null && answered) {
    setOutside({ key: scopeKey, firstAnswerAt: query.dataUpdatedAt });
  }

  const backInProject = outsideProject
    && answered
    && scopeProjectId !== undefined
    && firstAnswerAt !== null
    && query.dataUpdatedAt > firstAnswerAt
    && query.data?.projectIds.includes(scopeProjectId) === true;
  useEffect(() => {
    if (!backInProject || scopeProjectId === undefined) return;
    // The scoped read still holds its refusal; drop it so the next read is fresh.
    queryClient.removeQueries({ queryKey: teamsKeys.team(teamId, scopeProjectId), exact: true });
    setOutside(null);
  }, [backInProject, queryClient, scopeProjectId, teamId]);

  // React Query's placeholder stands in only while the plain read is pending:
  // once that read has failed (a failed frame, after its retry) it has no team.
  // The team already on screen came from the scoped read, whose cache still
  // holds it, so that stands in and the page is never swapped for an error.
  const scopedTeam = outsideProject && scopeProjectId !== undefined
    ? queryClient.getQueryData<Team>(teamsKeys.team(teamId, scopeProjectId))
    : undefined;
  // Outside the project, the members carry no project facts, even in a scoped answer standing in.
  const team = useMemo(() => {
    if (!outsideProject) return query.data;
    const shown = query.data ?? scopedTeam;
    return shown ? withoutProjectFacts(shown) : undefined;
  }, [outsideProject, query.data, scopedTeam]);
  return { scopeReady: ready, team, error: query.error, outsideProject };
}

function withoutProjectFacts(team: Team): Team {
  return { ...team, members: team.members.map(({ inProject: _inProject, ...member }) => member) };
}
