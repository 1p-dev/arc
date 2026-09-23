import type { A2aGrantRow, A2aPairingRequestRow } from "@/lib/a2a-connections";
import { tabRoutePath } from "@/lib/tab-routes";

/**
 * The Connections page's tabs, and which tab a given row lives on.
 *
 * The split follows the two questions a person arrives with: "what have I let
 * out" and "what have I been given". Requests get a tab of their own because
 * they are the one thing on the page that waits on a person and runs out, so
 * the strip can say there is one from wherever the person is. Public links are
 * apart because they are the other kind of sharing: no pairing, no code, and a
 * different list of controls.
 *
 * Here rather than in the page so the page, its tests and anything that has to
 * answer "where is this row" read one list.
 */
export type ConnectionsTab = "sharedByYou" | "sharedWithYou" | "requests" | "publicLinks" | "people";

export const CONNECTIONS_BASE_PATH = "/admin/agent-sharing";

/**
 * What the page is called wherever a person or an agent reads it: the Admin
 * sidebar, the page header, the assist panel, the chat card's button. Renamed
 * from "Connections", with its address, on 2026-09-23 (operator; nothing had
 * shipped, so no redirect). The code keeps the old word. The runtime's pinned
 * copy is `A2A_CONNECTIONS_PAGE_LABEL` in `a2a/contract.ts`.
 */
export const CONNECTIONS_PAGE_LABEL = "Agent Sharing";

/**
 * In strip order. Requests is second, straight after the tab whose agents the
 * requests are for, and not last: the shared strip folds whatever does not fit
 * into a "more" popover from the right, and this page is narrow in the ordinary
 * case because it opens the assist panel by itself. At 1280 pixels that leaves
 * room for two or three tabs, and the one tab that carries a count must not be
 * the one that gets folded away. People & agents is last: it is who has come in
 * over the other four, and the first to fold is the one nobody is waiting on.
 */
export const CONNECTIONS_TABS: readonly ConnectionsTab[] = [
  "sharedByYou",
  "requests",
  "sharedWithYou",
  "publicLinks",
  "people",
];

/** The tab at the bare path. */
export const CONNECTIONS_DEFAULT_TAB: ConnectionsTab = "sharedByYou";

/** camelCase keys would make ugly URLs; the panels keep their keys. */
export const CONNECTIONS_TAB_SLUGS: Partial<Record<ConnectionsTab, string>> = {
  sharedByYou: "shared-by-you",
  sharedWithYou: "shared-with-you",
  publicLinks: "public-links",
  people: "people",
};

export const CONNECTIONS_TAB_LABELS: Record<ConnectionsTab, string> = {
  sharedByYou: "Shared by you",
  sharedWithYou: "Shared with you",
  requests: "Requests",
  publicLinks: "Public links",
  people: "People & agents",
};

/**
 * Where a pairing code is entered, as a path. Built from the list above and
 * never a literal, for the two places that hand it to a person as TEXT: the
 * other person is on another installation, so it is a path and not a link.
 */
export const CONNECTIONS_REQUESTS_PATH = tabRoutePath(
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  "requests",
  CONNECTIONS_TAB_SLUGS,
);

/** A request somebody here has to answer, as opposed to one this side started. */
export function isIncomingRequest(row: A2aPairingRequestRow): boolean {
  return !row.holdsCode;
}

/**
 * The tab a highlighted row is on, or `null` when the id matches nothing loaded.
 *
 * A pairing card in chat links to the page with `?request=` or `?grant=` and no
 * tab, because the card cannot know how the page is laid out and should not
 * have to. The page asks here once the lists are in and moves to the tab that
 * holds the row. `null` means "stay where you are": an id that has expired or
 * been cleared is not a reason to bounce the person around.
 */
export function tabForHighlight(
  rows: { requests: readonly A2aPairingRequestRow[]; grants: readonly A2aGrantRow[] },
  highlight: { request?: string | null; grant?: string | null },
): ConnectionsTab | null {
  if (highlight.request) {
    const row = rows.requests.find((entry) => entry.requestId === highlight.request);
    if (!row) return null;
    return isIncomingRequest(row) ? "requests" : "sharedWithYou";
  }
  if (highlight.grant) {
    const row = rows.grants.find((entry) => entry.grantId === highlight.grant);
    if (!row) return null;
    return row.direction === "export" ? "sharedByYou" : "sharedWithYou";
  }
  return null;
}
