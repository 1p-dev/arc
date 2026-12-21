// Links into the dashboard's work list. The list keeps its filters in the URL
// (`?status=` and `?kind=`, read by RunList), so the status cards and the
// retired Active page's old links can open it already filtered.

import { parseEntryIdParam } from "@/components/apps/app-frame-protocol";
import { INBOX_PATH, INBOX_TAB_SEGMENTS, inboxPathFor } from "@/components/inbox-unified/inbox-entry-seam";
import { isLiveArcDashboardView } from "@/components/pages/page-types";

/** Live arc's own page. */
export const LIVE_ARC_PAGE_ROUTE = "/apps/arc/arc-live";

export type DashboardWorkStatus = "active" | "completed" | "failed";

export function dashboardWorkHref(status?: DashboardWorkStatus): string {
  return status ? `/dashboard?status=${status}` : "/dashboard";
}

/**
 * Where an old Active page link lands. The page (`/automations`, with views at
 * `/automations/<view>`) was retired on 2026-10-13 when the dashboard's list
 * took over; its views map onto the list's status filter, and anything else
 * lands on the unfiltered list.
 */
export function dashboardHrefForAutomationsView(view: string | undefined): string {
  return view === "active" || view === "completed" || view === "failed"
    ? dashboardWorkHref(view)
    : dashboardWorkHref();
}

/** Query keys only Live arc reads; a Dashboard link carrying any of them was meant for Live arc. */
const LIVE_ARC_KEYS = ["tab", "chat", "single"] as const;

/**
 * Where an old link to Live arc's Inbox goes now: the Inbox page. Live arc's Inbox tab (`?tab=inbox`) and its entries
 * (`?entry=<id>`, from notifications, phone taps and the old bell), on `/dashboard` or on Live arc's own page, open
 * `/inbox` or `/inbox/<id>`. An entry id the Inbox would not read as one (bad shape, or a tab's name) opens the list.
 * Null for every other link.
 */
export function inboxHrefForOldLink(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.has("entry")) {
    const entryId = parseEntryIdParam(search);
    const reserved = entryId !== null && (Object.values(INBOX_TAB_SEGMENTS) as string[]).includes(entryId.toLowerCase());
    return entryId && !reserved ? inboxPathFor({ entryId }) : INBOX_PATH;
  }
  return params.get("tab") === "inbox" ? INBOX_PATH : null;
}

/**
 * Where a Live arc tab link (`?tab=activity|organization|tasks|decisions`, on `/apps/arc/arc-live` or `/dashboard`)
 * goes now: the matching tab on the Dashboard page (`/dashboard/<view>`). Links naming a specific `?chat=` stay on
 * Live arc's own page so that chat's arc opens.
 */
export function dashboardHrefForLiveArcTab(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.has("chat")) return null;
  const tab = params.get("tab");
  return isLiveArcDashboardView(tab) ? `/dashboard/${tab}` : null;
}

/**
 * Where a `/dashboard` link meant for Live arc goes now: Live arc's own page, with the same query. Its old Inbox links
 * are read first (`inboxHrefForOldLink`). Null for the Dashboard's own links (`?status=`, `?kind=`, none).
 */
export function liveArcHrefForDashboardSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!LIVE_ARC_KEYS.some((key) => params.has(key))) return null;
  const query = params.toString();
  return `${LIVE_ARC_PAGE_ROUTE}${query ? `?${query}` : ""}`;
}
