import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useMemo, useRef } from "react";
import type { GatewayClient } from "@/gateway/client";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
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
 * something in that team changes. The session-index events that say so are
 * SCOPED to this team and COALESCED into one refetch per window (operator,
 * 2026-09-15: no request and no repaint for every event on the bus), and the
 * answer is plain JSON, so react-query's structural sharing hands back the
 * same `team` object while nothing has changed and the strip's memos hold.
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

/**
 * Structural events inside this window collapse into ONE refetch per open
 * chat, made when the window closes (operator ruling 2026-09-15: structural
 * events only, three seconds).
 *
 * The browser learns of session-index changes from a tail polled every 2.5 s,
 * so a turn's events land as one batch; three seconds folds a batch and its
 * neighbour into one request. A helper that has just been spawned shows within
 * three seconds of its event, and so does a finish.
 */
export const TEAM_REFRESH_WINDOW_MS = 3_000;

/**
 * The actions that change a team's shape: a helper starting or ending, a chat
 * deleted, trashed, restored, adopted, archived or re-filed, and the bulk
 * rewrites. A `message` (every message of every member while it streams),
 * a compaction, a pin or a title change never move a face on the strip, so
 * they are never a request (operator ruling 2026-09-15).
 */
const STRUCTURAL_ACTIONS: ReadonlySet<string> = new Set([
  "session_start",
  "session_end",
  "delete",
  "adopt",
  "restore",
  "trash_bulk",
  "restore_bulk",
  "archive",
  "unarchive",
  "reindex",
  "reconcile",
  "kind",
]);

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

/**
 * One timer per chat per gateway, mirroring scheduleSessionGroupRefresh in
 * monitors/hooks.ts: the first event arms it, later events inside the window
 * are absorbed, and the refetch happens once when it fires. `cancelRefetch:
 * false` reuses a fetch already in flight rather than starting a second one.
 */
const teamRefreshTimers = new WeakMap<GatewayClient, Map<string, ReturnType<typeof setTimeout>>>();

function scheduleSessionTeamRefresh(gw: GatewayClient, queryClient: QueryClient, sessionKey: string): void {
  let timers = teamRefreshTimers.get(gw);
  if (!timers) {
    timers = new Map();
    teamRefreshTimers.set(gw, timers);
  }
  if (timers.has(sessionKey)) return;
  timers.set(
    sessionKey,
    setTimeout(() => {
      timers.delete(sessionKey);
      void queryClient.invalidateQueries(
        { queryKey: sessionTeamQueryKey(sessionKey), exact: true, refetchType: "active" },
        { cancelRefetch: false },
      );
    }, TEAM_REFRESH_WINDOW_MS),
  );
}

/** Every chat the cached team names: the lead chain, the chat, its active helpers. */
function teamMemberKeys(team: SessionTeam | null | undefined): ReadonlySet<string> {
  const keys = new Set<string>();
  if (!team) return keys;
  for (const row of team.leads) keys.add(row.key);
  if (team.current) keys.add(team.current.key);
  for (const row of team.helpers.active) keys.add(row.key);
  return keys;
}

/**
 * Whether a session-index event can change this chat's team.
 *
 * Only `session_index.updated` can: a team carries no read state, so the read
 * signals never count. Of those, one about the open chat or a member the
 * cached team holds (a rename, a trash, a helper's message moving it on the
 * strip); one whose payload names the open chat, or a member, as the lead or
 * root of the chat it is about -- a helper that has just been spawned, which
 * the cached team cannot know yet, so the runtime stamps the lineage onto the
 * `message` and `session_start` events for exactly this; and a bulk key ("*",
 * or none) from the operator actions that rewrite many rows. Everything else,
 * every message of every unrelated chat, is not a request.
 */
function concernsTeam(event: OrchestrationEvent, sessionKey: string, memberKeys: ReadonlySet<string>): boolean {
  if (event.type !== "session_index.updated") return false;
  const action = typeof event.payload?.action === "string" ? event.payload.action : "";
  if (!STRUCTURAL_ACTIONS.has(action)) return false;
  const id = event.entityId;
  if (!id || id === "*" || id === sessionKey || memberKeys.has(id)) return true;
  const payload = event.payload;
  if (!payload) return false;
  const leadKey = typeof payload.leadKey === "string" ? payload.leadKey : "";
  const rootKey = typeof payload.rootKey === "string" ? payload.rootKey : "";
  if (leadKey && (leadKey === sessionKey || memberKeys.has(leadKey))) return true;
  return rootKey !== "" && rootKey === sessionKey;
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

  // The keys the cached team names, read by the event handler through a ref
  // so the handler's identity, and with it the stream subscription, does not
  // change with every answer.
  const memberKeys = useMemo(() => teamMemberKeys(data), [data]);
  const memberKeysRef = useRef(memberKeys);
  memberKeysRef.current = memberKeys;

  const invalidate = useCallback(() => {
    if (!sessionKey) return;
    void queryClient.invalidateQueries(
      { queryKey: sessionTeamQueryKey(sessionKey), exact: true, refetchType: "active" },
      { cancelRefetch: false },
    );
  }, [queryClient, sessionKey]);

  // A team changes when a chat in it is spawned, renamed, trashed or restored,
  // and every one of those reaches the browser as a session-index event.
  // Refetching on them is what makes the cache safe to keep: without it a
  // second selection would show a team that no longer exists.
  useOrchestrationEvents(
    useCallback(
      (event: OrchestrationEvent) => {
        if (!sessionKey) return;
        if (!concernsTeam(event, sessionKey, memberKeysRef.current)) return;
        scheduleSessionTeamRefresh(gw, queryClient, sessionKey);
      },
      [gw, queryClient, sessionKey],
    ),
  );

  return { team: data ?? null, loading: isFetching, invalidate };
}
