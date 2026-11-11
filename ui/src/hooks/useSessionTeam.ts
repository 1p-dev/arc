import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import type { GatewayClient } from "@/gateway/client";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { GatewayContext } from "@/gateway/store";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import type { SessionGroupMemberRow } from "@/monitors/hooks";
import { rememberSessions } from "./useKnownSession";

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
 * The throttle on structural and lifecycle refetches, per open chat (operator
 * rulings 2026-09-15: throttle, not debounce; 1.5 seconds).
 *
 * The first event refetches at once, so a spawned helper or a run starting
 * shows on the next poll rather than a window later. Events inside the
 * following window are absorbed into one trailing refetch when it closes, so
 * a fan-out spawn or a batch of finishes costs at most two requests however
 * many events it produces. Idle chats and streaming helpers cost nothing.
 */
export const TEAM_REFRESH_WINDOW_MS = 1_500;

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

/**
 * The two shapes one chat's team is read in: the active window the strip and
 * the sidebar show by default, and everything under the lead once "More
 * helpers" is clicked. Same key prefix, so one invalidation refreshes both.
 */
export function sessionTeamQueryKey(
  sessionKey: string,
  allHelpers = false,
  minHelpers = 0,
  helperLimit = ALL_HELPERS_LIMIT,
): string[] {
  if (allHelpers) {
    return helperLimit === ALL_HELPERS_LIMIT
      ? ["session-team", sessionKey, "all"]
      : ["session-team", sessionKey, "all", String(helperLimit)];
  }
  return minHelpers > 0 ? ["session-team", sessionKey, "min", String(minHelpers)] : ["session-team", sessionKey];
}

/**
 * What "all helpers" asks the gateway for: a window no helper predates and the
 * largest page `session_team.get` serves. The default read keeps the runtime's
 * own window and limit, so the strip's request is unchanged.
 */
export const ALL_HELPERS_WINDOW_MS = 20 * 365 * 24 * 60 * 60 * 1000;
export const ALL_HELPERS_LIMIT = 500;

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
 * One throttle per chat per gateway (a leading and a trailing edge): the first
 * event refetches now and stamps the time; an event inside the window marks a
 * refetch owed and, if none is armed, arms one for the window's end; the timer
 * pays the owed refetch and stamps the time again. `cancelRefetch: false`
 * reuses a fetch already in flight rather than starting a second one.
 */
type TeamRefreshState = { lastRunAt: number; timer: ReturnType<typeof setTimeout> | null; owed: boolean };
const teamRefreshStates = new WeakMap<GatewayClient, Map<string, TeamRefreshState>>();

function refetchSessionTeam(queryClient: QueryClient, sessionKey: string): void {
  // The prefix, not the exact key: the expanded read of the same team shares
  // it and goes stale at the same moments.
  void queryClient.invalidateQueries(
    { queryKey: sessionTeamQueryKey(sessionKey), refetchType: "active" },
    { cancelRefetch: false },
  );
}

function scheduleSessionTeamRefresh(gw: GatewayClient, queryClient: QueryClient, sessionKey: string): void {
  let states = teamRefreshStates.get(gw);
  if (!states) {
    states = new Map();
    teamRefreshStates.set(gw, states);
  }
  const now = Date.now();
  let state = states.get(sessionKey);
  if (!state) {
    state = { lastRunAt: 0, timer: null, owed: false };
    states.set(sessionKey, state);
  }
  const sinceLast = now - state.lastRunAt;
  if (!state.timer && sinceLast >= TEAM_REFRESH_WINDOW_MS) {
    state.lastRunAt = now;
    refetchSessionTeam(queryClient, sessionKey);
    return;
  }
  state.owed = true;
  if (state.timer) return;
  const current = state;
  current.timer = setTimeout(
    () => {
      current.timer = null;
      if (!current.owed) return;
      current.owed = false;
      current.lastRunAt = Date.now();
      refetchSessionTeam(queryClient, sessionKey);
    },
    Math.max(0, TEAM_REFRESH_WINDOW_MS - sinceLast),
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

/**
 * A helper starting or stopping a run reaches the browser as a session
 * lifecycle event (`sessions.changed`, reason `subagent-status`, carrying the
 * helper's key and its parent), not as an index event: the registry stamps
 * the running or finished status the strip shows (operator ruling
 * 2026-09-15: activity events matter). One about the open chat, a member, or
 * a chat whose parent is one of those goes through the same throttle.
 */
function concernsTeamLifecycle(raw: unknown, sessionKey: string, memberKeys: ReadonlySet<string>): boolean {
  if (!raw || typeof raw !== "object") return false;
  const event = raw as { sessionKey?: unknown; parentSessionKey?: unknown };
  const key = typeof event.sessionKey === "string" ? event.sessionKey : "";
  const parent = typeof event.parentSessionKey === "string" ? event.parentSessionKey : "";
  if (key && (key === sessionKey || memberKeys.has(key))) return true;
  return parent !== "" && (parent === sessionKey || memberKeys.has(parent));
}

export function useSessionTeam(
  selectedSessionKey: string | null | undefined,
  options?: {
    /** Every helper under the chat, not only the active window (the sidebar's
     *  "More helpers" tail). Off by default, which is the strip's read. */
    allHelpers?: boolean;
    /** At least this many helpers, the active window first and then the most
     *  recent older ones (the sidebar's list). Absent is the window alone. */
    minHelpers?: number;
    /** With `allHelpers`: the most recent this many rather than the largest
     *  page (the strip's read, which retires day-old faces to its "+N" list
     *  and so must receive them, but has no use for hundreds). */
    helperLimit?: number;
  },
): {
  team: SessionTeam | null;
  loading: boolean;
  invalidate: () => void;
} {
  const gw = useContext(GatewayContext);
  const queryClient = useQueryClient();
  const sessionKey = selectedSessionKey?.trim() || "";
  const allHelpers = options?.allHelpers === true;
  const minHelpers = options?.minHelpers && options.minHelpers > 0 ? Math.floor(options.minHelpers) : 0;
  const helperLimit =
    allHelpers && options?.helperLimit && options.helperLimit > 0
      ? Math.min(Math.floor(options.helperLimit), ALL_HELPERS_LIMIT)
      : ALL_HELPERS_LIMIT;

  const { data, isFetching } = useQuery({
    queryKey: sessionTeamQueryKey(sessionKey, allHelpers, minHelpers, helperLimit),
    queryFn: async (): Promise<SessionTeam | null> => {
      // `gw.request` resolves to the RPC envelope, `{ ok, payload, error }`,
      // never to the payload itself. Reading `team` off the envelope answered
      // null for every chat on every install, which emptied the strip, the
      // sidebar's team view and the Show helpers icon at 0.3.238 while the
      // gateway's answer was right all along. Unwrap it the way every other
      // hook does.
      const response = await gw.request(
        "session_team.get",
        allHelpers
          ? { sessionKey, activeWithinMs: ALL_HELPERS_WINDOW_MS, helperLimit }
          : minHelpers > 0
            ? { sessionKey, minHelpers }
            : { sessionKey },
      );
      if (!response?.ok) return null;
      const payload = response.payload as { team?: SessionTeam } | null | undefined;
      const team = payload?.team ?? null;
      // Who these sessions are, for the team-chat cards that name them by key.
      if (team) rememberSessions(gw, [...team.leads, ...(team.current ? [team.current] : []), ...team.helpers.active]);
      return team;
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
    refetchSessionTeam(queryClient, sessionKey);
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

  // Starts and stops of a run come over the websocket as lifecycle events,
  // straight from the registry, without waiting for the polled tail.
  useEffect(() => {
    if (!sessionKey || typeof gw.on !== "function") return;
    return gw.on("sessions.changed", (event: unknown) => {
      if (!concernsTeamLifecycle(event, sessionKey, memberKeysRef.current)) return;
      scheduleSessionTeamRefresh(gw, queryClient, sessionKey);
    });
  }, [gw, queryClient, sessionKey]);

  return { team: data ?? null, loading: isFetching, invalidate };
}
