import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext } from "react";
import { GatewayContext } from "@/gateway/store";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

/**
 * A chat's team: its lead chain above it and its helper chats below it.
 *
 * ONE hook for all three surfaces that show a team -- the chat-input avatar
 * strip, the sidebar's slide-open and the tree modal -- so they cannot disagree
 * about who is in a team.
 *
 * Fetched on SELECTION, not on click (operator ruling): a chat becomes the
 * selected one by a row click, by keyboard navigation, by a deep link landing
 * on it, or by a new-chat flow, and binding to the click handler would miss
 * three of those. Nothing is fetched per row on a list load.
 *
 * Cached per session key, so a second selection of the same chat is free until
 * something in that team changes; the sidebar's existing session-index change
 * events invalidate it.
 */

/**
 * A member of a team.
 *
 * The SAME row `session_group.get` returns, plus the team facts. One shape, so
 * the strip's member logic (arrangeStrip, summarise, memberTimeline) reads a
 * team row exactly as it read a group row, and the strip, the sidebar and the
 * modal cannot disagree about a member.
 */
export type SessionTeamRow = SessionGroupMemberRow & {
  rootKey: string | null;
  lastActiveAt: string | null;
  messageCount: number;
};

export type SessionTeam = {
  rootKey: string;
  depthMax: number;
  /** Root first, immediate lead last. Empty when the chat is itself a root. */
  leads: SessionTeamRow[];
  current: SessionTeamRow | null;
  helpers: { active: SessionTeamRow[]; moreCount: number };
  totalHelpers: number;
};

/** How long a fetched team stays fresh without a change event. */
const TEAM_STALE_MS = 30_000;

export function sessionTeamQueryKey(sessionKey: string): string[] {
  return ["session-team", sessionKey];
}

/**
 * True when this chat has a team worth showing.
 *
 * The icon and the slide-open both hang off this: a chat with no helpers that
 * is not itself a helper has nothing to show, and an icon that opens an empty
 * modal is worse than no icon.
 */
export function hasTeam(team: SessionTeam | null | undefined): boolean {
  if (!team) return false;
  return team.leads.length > 0 || team.totalHelpers > 0;
}

export function useSessionTeam(selectedSessionKey: string | null | undefined): {
  team: SessionTeam | null;
  loading: boolean;
  invalidate: () => void;
} {
  const gw = useContext(GatewayContext);
  const queryClient = useQueryClient();
  const sessionKey = selectedSessionKey?.trim() || "";

  const { data, isFetching } = useQuery({
    queryKey: sessionTeamQueryKey(sessionKey),
    queryFn: async (): Promise<SessionTeam | null> => {
      // `gw.request` resolves to the RPC envelope, `{ ok, payload, error }`,
      // never to the payload itself. Reading `team` off the envelope answered
      // null for every chat on every install, which emptied the strip, the
      // sidebar's team view and the Show helpers icon at 0.3.238 while the
      // gateway's answer was right all along. Unwrap it the way every other
      // hook does.
      const response = await gw.request("session_team.get", { sessionKey });
      if (!response?.ok) return null;
      const payload = response.payload as { team?: SessionTeam } | null | undefined;
      return payload?.team ?? null;
    },
    enabled: Boolean(sessionKey) && gw.status === "connected",
    staleTime: TEAM_STALE_MS,
    gcTime: 5 * 60_000,
    // A team that cannot be read is not worth retrying into: the surfaces that
    // use it degrade to "no team", which is the same as a chat with no helpers.
    retry: false,
  });

  const invalidate = useCallback(() => {
    if (!sessionKey) return;
    void queryClient.invalidateQueries({
      queryKey: sessionTeamQueryKey(sessionKey),
      exact: true,
      refetchType: "active",
    });
  }, [queryClient, sessionKey]);

  // A team changes when a chat in it is spawned, renamed, trashed or restored,
  // and every one of those already reaches the browser as a session-index
  // event. Invalidating on them is what makes the cache safe to keep: without
  // it a second selection would show a team that no longer exists.
  useOrchestrationEvents(
    useCallback(
      (event: unknown) => {
        if (!sessionKey) return;
        const type = typeof (event as { type?: unknown } | null)?.type === "string" ? (event as { type: string }).type : "";
        if (!type.startsWith("session_index")) return;
        // Not scoped to this chat's keys on purpose: a helper that has just
        // been spawned is not in the cached team yet, so the event that
        // announces it names a key this hook has never seen.
        invalidate();
      },
      [invalidate, sessionKey],
    ),
  );

  return { team: data ?? null, loading: isFetching, invalidate };
}
