// Links into the dashboard's work list. The list keeps its filters in the URL
// (`?status=` and `?kind=`, read by RunList), so the status cards and the
// retired Active page's old links can open it already filtered.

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
const LIVE_ARC_KEYS = ["tab", "entry", "chat", "single"] as const;

/**
 * Where a `/dashboard` link meant for Live arc goes now. While `/dashboard` opened Live arc, its Inbox
 * (`?tab=inbox`) and inbox-entry links (`?entry=<id>`, from notifications and phone taps) pointed here; they move
 * to Live arc's own page with the same query. Null for the Dashboard's own links (`?status=`, `?kind=`, none).
 */
export function liveArcHrefForDashboardSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!LIVE_ARC_KEYS.some((key) => params.has(key))) return null;
  const query = params.toString();
  return `${LIVE_ARC_PAGE_ROUTE}${query ? `?${query}` : ""}`;
}
