import { useCallback, useEffect, useMemo } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  createTeam,
  deleteTeam,
  duplicateTeam,
  getTeam,
  listTeams,
  onTeamsChanged,
  removeTeamMember,
  setTeamMember,
  TeamRefusalError,
  updateTeam,
  type MemberInput,
  type Team,
  type TeamCreateInput,
  type TeamDuplicateInput,
  type TeamUpdateInput,
} from "@/gateway/teamsApi";

/**
 * The page's server state, in React Query (ui/AGENTS.md). Keys carry the
 * project the read named, because only a read that names one says which
 * members are in it (`inProject`).
 */
const ALL = "*";
export const teamsKeys = {
  all: ["teams"] as const,
  list: (projectId?: string) => ["teams", "list", projectId ?? ALL] as const,
  team: (id: string, projectId?: string) => ["teams", "team", id, projectId ?? ALL] as const,
};

/** One retry for a frame that failed; a refusal is the runtime's answer and asking again changes nothing. */
function retryOnce(failures: number, error: unknown): boolean {
  return failures < 1 && !(error instanceof TeamRefusalError && error.refused);
}

const READ_OPTIONS = { staleTime: 5_000, retry: retryOnce } as const;

/**
 * A connection blip clears the gateway's features, which takes the project
 * scope away until they return (`gateway/client.ts` on close, `enabled` in
 * `ProjectContext.tsx`), so the key changes under the page. While the gateway
 * is not connected the previous answer stays; on a real change of project it
 * does not, so another project's teams never show under this one's heading.
 */
export function useTeams(projectId: string | undefined, enabled = true) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  return useQuery({
    queryKey: teamsKeys.list(projectId),
    queryFn: () => listTeams(gateway, projectId),
    enabled: enabled && status === "connected",
    placeholderData: (previous: Team[] | undefined) => (status === "connected" ? undefined : previous),
    ...READ_OPTIONS,
  });
}

/**
 * One team's previous answer stays while only the project in the key changes
 * (the blip above, or the page reading the team without its project), so the
 * page and its fields, with what is being typed, stay mounted. Another team's
 * answer never stands in.
 */
export function useTeam(id: string, projectId: string | undefined, enabled = true) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  return useQuery({
    queryKey: teamsKeys.team(id, projectId),
    queryFn: () => getTeam(gateway, id, projectId),
    enabled: enabled && Boolean(id) && status === "connected",
    placeholderData: (previous: Team | undefined, previousQuery) =>
      previousQuery?.queryKey[2] === id ? previous : undefined,
    ...READ_OPTIONS,
  });
}

/**
 * Reads again on `teams.changed`, on `projects.updated` (a team or an agent
 * added to a project or taken out of one) and on reconnect. Mount once per page.
 */
export function useTeamsLiveRefresh(): void {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: teamsKeys.all });
    const unsubs = [
      onTeamsChanged(gateway, refresh),
      gateway.on("projects.updated", refresh),
      gateway.onStatus((status) => {
        if (status === "connected") refresh();
      }),
    ];
    return () => unsubs.forEach((unsub) => unsub());
  }, [gateway, queryClient]);
}

/**
 * What a live view of one team (a tab beside the chat, the chat's own view) reads again on: `teams.changed` naming
 * the team (or naming none), `projects.updated` and a reconnect. The page's `useTeamsLiveRefresh` reads every team
 * again; a view that draws one team only reads that one, so several in a chat cost no more than one.
 */
export function useTeamLiveRefresh(teamId: string): void {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!teamId) return;
    const refresh = () => void queryClient.invalidateQueries({ queryKey: ["teams", "team", teamId] });
    const unsubs = [
      onTeamsChanged(gateway, (ids) => {
        if (ids.length === 0 || ids.includes(teamId)) refresh();
      }),
      gateway.on("projects.updated", refresh),
      gateway.onStatus((status) => {
        if (status === "connected") refresh();
      }),
    ];
    return () => unsubs.forEach((unsub) => unsub());
  }, [gateway, queryClient, teamId]);
}

/**
 * A write answers the team without `inProject` (it names no project), so the
 * fresh team keeps what the cached read said about each agent until the
 * authoritative read lands. A member just added has no answer yet.
 */
export function mergeTeamKeepingProjectFacts(cached: Team | undefined, fresh: Team): Team {
  if (!cached) return fresh;
  const known = new Map(cached.members.map((m) => [m.agentId, m.inProject]));
  return {
    ...fresh,
    members: fresh.members.map((member) => {
      const inProject = member.inProject ?? known.get(member.agentId);
      return inProject === undefined ? member : { ...member, inProject };
    }),
  };
}

function applyWrittenTeam(queryClient: QueryClient, team: Team): void {
  queryClient.setQueriesData<Team>({ queryKey: ["teams", "team", team.id] }, (cached) =>
    mergeTeamKeepingProjectFacts(cached, team),
  );
  queryClient.setQueriesData<Team[]>({ queryKey: ["teams", "list"] }, (cached) =>
    cached?.map((row) => (row.id === team.id ? mergeTeamKeepingProjectFacts(row, team) : row)),
  );
}

function dropTeam(queryClient: QueryClient, id: string): void {
  queryClient.setQueriesData<Team[]>({ queryKey: ["teams", "list"] }, (cached) => cached?.filter((row) => row.id !== id));
  queryClient.removeQueries({ queryKey: ["teams", "team", id] });
}

export type TeamActions = {
  create: (input: TeamCreateInput) => Promise<Team>;
  duplicate: (teamId: string, input: TeamDuplicateInput) => Promise<Team>;
  update: (id: string, input: TeamUpdateInput) => Promise<Team>;
  remove: (id: string) => Promise<void>;
  setMember: (teamId: string, member: MemberInput) => Promise<Team>;
  removeMember: (teamId: string, agentId: string) => Promise<Team>;
};

/**
 * Every write the page makes. Each applies the answer to the cache at once,
 * so a field shows what the runtime now holds, then reads again. A refusal
 * rejects with the runtime's sentence for the caller to show.
 */
export function useTeamActions(): TeamActions {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  const settle = useCallback(
    (team: Team) => {
      applyWrittenTeam(queryClient, team);
      void queryClient.invalidateQueries({ queryKey: teamsKeys.all });
      return team;
    },
    [queryClient],
  );
  return useMemo<TeamActions>(
    () => ({
      create: async (input) => settle(await createTeam(gateway, input)),
      duplicate: async (teamId, input) => settle(await duplicateTeam(gateway, teamId, input)),
      update: async (id, input) => settle(await updateTeam(gateway, id, input)),
      remove: async (id) => {
        await deleteTeam(gateway, id);
        dropTeam(queryClient, id);
        void queryClient.invalidateQueries({ queryKey: teamsKeys.all });
      },
      setMember: async (teamId, member) => settle(await setTeamMember(gateway, teamId, member)),
      removeMember: async (teamId, agentId) => settle(await removeTeamMember(gateway, teamId, agentId)),
    }),
    [gateway, queryClient, settle],
  );
}
