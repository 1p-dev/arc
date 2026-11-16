/** The Teams page and a team's own page. Tab state is in the path, the team's members at the bare path. */
export const TEAMS_ROUTE = "/manage/teams";

export const TEAM_PAGE_TABS = ["team", "projects"] as const;
export type TeamPageTab = (typeof TEAM_PAGE_TABS)[number];

export function teamPageHref(teamId: string, tab: TeamPageTab = "team"): string {
  const base = `${TEAMS_ROUTE}/${encodeURIComponent(teamId)}`;
  return tab === "team" ? base : `${base}/${tab}`;
}

/**
 * The tab a path segment names: none is the team, and anything else is not a
 * tab, so the page sends it to the team. That includes `members`, the tab the
 * members had before they moved onto the team's first tab, so a link to it
 * still opens them.
 */
export function teamPageTab(segment: string | undefined): TeamPageTab | null {
  if (segment === undefined || segment === "") return "team";
  return segment === "projects" ? segment : null;
}
