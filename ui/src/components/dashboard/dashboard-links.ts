// Links into the dashboard's work list. The list keeps its filters in the URL
// (`?status=` and `?kind=`, read by RunList), so the status cards and the
// retired Active page's old links can open it already filtered.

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
