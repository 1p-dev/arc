/**
 * The chat list's own reads (`sidebar.chats.list` and `sidebar.chats.get`): the pinned rows, the rows below a first page,
 * and one row. They answer rows as the runtime gives them; `rowToSidebarSession` maps them.
 */
import type { GatewayClient } from "@/gateway/client";
import { SIDEBAR_HIDDEN_AGENTS } from "@/lib/sidebarSessions";
import { PINNED_FETCH_LIMIT, PINNED_FETCH_MAX, SIDEBAR_PAGE, type SessionIndexListRow, type SidebarChatCursor, type SidebarChatPagePayload } from "./session-rows";

type Gateway = Pick<GatewayClient, "request">;

/** The most rows one `sidebar.chats.list` gives. It cuts a larger limit down without saying so. */
export const SIDEBAR_READ_MAX = 100;

export interface SidebarRowsRead {
  rows: SessionIndexListRow[];
  /** Where the list goes on after them; null at its end. */
  nextCursor: SidebarChatCursor | null;
}

/**
 * Rows from `start` (the top when absent) until there are as many as `wanted` says, or the list ends. It is asked again
 * before each page, since a list can grow meanwhile. Null when a page could not be read.
 */
export async function readRowsUpTo(
  gateway: Gateway,
  request: Record<string, unknown>,
  start: SidebarChatCursor | undefined,
  wanted: () => number,
): Promise<SidebarRowsRead | null> {
  const rows: SessionIndexListRow[] = [];
  let cursor: SidebarChatCursor | null = start ?? null;
  while (rows.length < wanted()) {
    const response = await gateway.request("sidebar.chats.list", {
      ...request,
      limit: Math.min(SIDEBAR_READ_MAX, Math.max(SIDEBAR_PAGE, wanted() - rows.length)),
      cursor: cursor ?? undefined,
    });
    if (!response.ok || !response.payload) return null;
    const page = response.payload as SidebarChatPagePayload;
    rows.push(...(page.sessions ?? []));
    cursor = page.nextCursor ?? null;
    if (!cursor || !page.sessions?.length) break;
  }
  return { rows, nextCursor: cursor };
}

/**
 * The pinned chats of a scope, newest first, or null when they could not be read. Every pinned chat counts, whatever its
 * key looks like: the chat list lifts its hiding by key under a kind filter, so a chat it showed vanished from the
 * sidebar the moment it was pinned (#766). Hidden agents stay out.
 *
 * It reads again on each poll, reconnect and change to the list, and in All projects it covers every project, so it
 * stops at a ceiling: expanded pins are a browsing aid, not an export.
 */
export async function readPinnedRows(
  gateway: Gateway,
  scope: { agentId?: string; projectId: string; allProjects: boolean },
  all: boolean,
): Promise<SessionIndexListRow[] | null> {
  const read = await readRowsUpTo(
    gateway,
    { ...scope, folder: null, pinnedOnly: true, excludeAgentIds: SIDEBAR_HIDDEN_AGENTS },
    undefined,
    () => (all ? PINNED_FETCH_MAX : PINNED_FETCH_LIMIT),
  );
  return read?.rows ?? null;
}

/**
 * One chat's row, or null for a chat the list would not give; throws when it could not be read. With `participated` it
 * is the row of My chats, which also says when the person last wrote there, and null for a chat they never wrote in.
 * `orAnyones` then takes the ordinary row: a pinned chat and a search result show chats of both kinds.
 */
export async function readSidebarRow(
  gateway: Gateway,
  sessionKey: string,
  { participated, orAnyones }: { participated: boolean; orAnyones: () => boolean },
): Promise<SessionIndexListRow | null> {
  const ask = async (params: Record<string, unknown>) => {
    const response = await gateway.request("sidebar.chats.get", { sessionKey, ...params });
    if (!response.ok) throw new Error("The chat's row could not be read.");
    return (response.payload as { session?: SessionIndexListRow | null } | undefined)?.session ?? null;
  };
  if (!participated) return ask({});
  return (await ask({ participated: true })) ?? (orAnyones() ? ask({}) : null);
}
