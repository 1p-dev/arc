/** The Teams page and a team's own page. Tab state is in the path, the chart at the bare path. */
export const TEAMS_ROUTE = "/manage/teams";

export const TEAM_PAGE_TABS = ["chart", "members", "projects"] as const;
export type TeamPageTab = (typeof TEAM_PAGE_TABS)[number];

export function teamPageHref(teamId: string, tab: TeamPageTab = "chart"): string {
  const base = `${TEAMS_ROUTE}/${encodeURIComponent(teamId)}`;
  return tab === "chart" ? base : `${base}/${tab}`;
}

/** The tab a path segment names; none is the chart, and anything else is not a tab. */
export function teamPageTab(segment: string | undefined): TeamPageTab | null {
  if (segment === undefined || segment === "") return "chart";
  return segment === "members" || segment === "projects" ? segment : null;
}
