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
 * can never send the page back and forth on their own.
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

  // Outside the project, the members carry no project facts, even in the
  // scoped answer that stands in while the plain read is on its way.
  const team = useMemo(
    () => (outsideProject && query.data ? withoutProjectFacts(query.data) : query.data),
    [outsideProject, query.data],
  );
  return { scopeReady: ready, team, error: query.error, outsideProject };
}

function withoutProjectFacts(team: Team): Team {
  return { ...team, members: team.members.map(({ inProject: _inProject, ...member }) => member) };
}
