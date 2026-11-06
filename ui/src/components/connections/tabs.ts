import type { A2aGrantRow, A2aPairingRequestRow } from "@/lib/a2a-connections";
import { tabRoutePath } from "@/lib/tab-routes";

/**
 * The Sharing page's tabs, and which tab a given row lives on.
 *
 * Everything an installation shares is a share now (private-repo/1p/plans/shared-documents/):
 * files with a roster, a public link (kind `agent`) and a chat invite (kind
 * `chat`). So the strip follows the two questions a person arrives with, "what
 * have I shared" and "what have I been given", for shares; Requests holds the
 * one thing that waits on a person and runs out (a join request, a pairing
 * code to enter); and Pairing holds the older, standing kind of sharing, an
 * agent paired between two installations for good, which has its own publish,
 * code and roster and is not a share.
 *
 * Here rather than in the page so the page, its tests and anything that has to
 * answer "where is this row" read one list.
 */
export type ConnectionsTab = "sharedByYou" | "requests" | "sharedWithYou" | "pairing" | "people";

export const CONNECTIONS_BASE_PATH = "/admin/agent-sharing";

/**
 * What the page is called wherever a person or an agent reads it: the Admin
 * sidebar, the page header, the assist panel, the chat card's button. "Sharing"
 * since the sharing round (private-repo/1p/plans/shared-documents/); it was "Agent Sharing"
 * from 2026-09-23 and "Connections" before that. The address stays. The code
 * keeps the old word. The runtime's pinned copy is `A2A_CONNECTIONS_PAGE_LABEL`
 * in `a2a/contract.ts`.
 */
export const CONNECTIONS_PAGE_LABEL = "Sharing";

/**
 * In strip order. Requests is second, straight after the tab whose shares the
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
  "pairing",
  "people",
];

/** The tab at the bare path. */
export const CONNECTIONS_DEFAULT_TAB: ConnectionsTab = "sharedByYou";

/** camelCase keys would make ugly URLs; the panels keep their keys. */
export const CONNECTIONS_TAB_SLUGS: Partial<Record<ConnectionsTab, string>> = {
  sharedByYou: "shared-by-you",
  sharedWithYou: "shared-with-you",
  pairing: "pairing",
  people: "people",
};

export const CONNECTIONS_TAB_LABELS: Record<ConnectionsTab, string> = {
  sharedByYou: "Shared by you",
  sharedWithYou: "Shared with you",
  requests: "Requests",
  pairing: "Pairing",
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
    return isIncomingRequest(row) ? "requests" : "pairing";
  }
  if (highlight.grant) {
    // Every grant is a pairing's, both directions, since the sharing round.
    return rows.grants.some((entry) => entry.grantId === highlight.grant) ? "pairing" : null;
  }
  return null;
}
