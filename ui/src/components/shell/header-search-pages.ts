/**
 * Pages whose own list the shell's search input filters, rather than running a
 * global search. ONE table, because the same list is asked three things: is
 * this page filterable, is the page we just left part of the same list, and
 * what should the box say. Kept apart, a page added to one and missed in
 * another either cannot be searched, keeps a stale query after you leave it,
 * or sits under a box still offering to search the previous page.
 *
 * `group` ties the tabs of one list together so moving between them keeps the
 * query; anything with its own group clears, because a query typed for agents
 * means nothing on contacts.
 *
 * The placeholder names the page in the words the menu uses, so the box says
 * what it will actually search. Detail routes are deliberately absent: they
 * show one item, there is nothing on them to filter, and the box is inactive
 * there anyway.
 *
 * Moved from Layout.tsx on 2026-10-12 (private-repo/1p/plans/ui-shell/, Phase 1). Since B6
 * the input is the shared PageFilterInput, which PageHeader renders in the
 * header row of every route here (pageFilterFor); useShellSearch keeps the
 * clear-on-leave. header-search-pages.test.ts pins the table.
 *
 * `ownsInput` marks a route whose page draws its own box (the workspace file
 * explorer's, bound to this same context; the flow providers' and configs'
 * local ones), so the shell adds no second one there.
 */
export interface HeaderSearchPage {
  match: (path: string) => boolean;
  group: string;
  placeholder: string;
  ownsInput?: true;
}

/** The list views of /workspaces; any other /workspaces/<id> is one workspace's files. */
const WORKSPACE_LIST_ROUTES = [
  "/workspaces",
  "/workspaces/all",
  "/workspaces/manual",
  "/workspaces/agent",
  "/workspaces/job",
];

export const HEADER_SEARCH_PAGES: ReadonlyArray<HeaderSearchPage> = [
  {
    match: (p) => p === "/jobs" || p.startsWith("/jobs/view"),
    group: "jobs",
    placeholder: "Search Jobs...",
  },
  {
    match: (p) => ["/manage/flows", "/manage/flows/library", "/manage/flows/runs"].includes(p),
    group: "flows",
    placeholder: "Search Flows...",
  },
  {
    // Same group, so the query survives a trip through these tabs; each has
    // its own search box over its own table.
    match: (p) => ["/manage/flows/providers", "/manage/flows/configs"].includes(p),
    group: "flows",
    placeholder: "Search Flows...",
    ownsInput: true,
  },
  { match: (p) => p === "/agents", group: "agents", placeholder: "Search Agents..." },
  { match: (p) => p === "/admin/skills", group: "skills", placeholder: "Search Skills..." },
  { match: (p) => p === "/admin/fold", group: "fold", placeholder: "Search Fold Community..." },
  { match: (p) => p === "/admin/webhooks", group: "webhooks", placeholder: "Search Webhooks..." },
  // Both tabs, one group: a key's name means the same on either.
  { match: (p) => p === "/admin/api-keys" || p === "/admin/api-keys/mcp", group: "api-keys", placeholder: "Search API keys..." },
  // The vault's Items tab; the search runs on the gateway over names, descriptions, tags and aliases.
  { match: (p) => p === "/admin/vault" || p === "/admin/vault/items", group: "vault", placeholder: "Search Vault..." },
  { match: (p) => p === "/activity", group: "activity", placeholder: "Search Messages..." },
  {
    match: (p) => p.startsWith("/workspaces/") && !WORKSPACE_LIST_ROUTES.includes(p),
    group: "workspace-files",
    placeholder: "Search Files... (* and ? wildcards)",
    ownsInput: true,
  },
  // The list filters workspaces by name and description, not files.
  { match: (p) => WORKSPACE_LIST_ROUTES.includes(p), group: "workspaces", placeholder: "Search Workspaces..." },
  { match: (p) => p === "/manage/memories", group: "memories", placeholder: "Search Memories..." },
  { match: (p) => p === "/manage/contacts", group: "contacts", placeholder: "Search Contacts..." },
  {
    match: (p) => p === "/admin/agent-sharing/people",
    group: "connections-people",
    placeholder: "Search People & Agents...",
  },
  { match: (p) => p === "/cron", group: "cron", placeholder: "Search Scheduled..." },
];

export function headerSearchPage(path: string) {
  return HEADER_SEARCH_PAGES.find((page) => page.match(path));
}

/**
 * The row whose filter input the shell draws in the page header (B6): a
 * filterable route whose page has no box of its own.
 */
export function pageFilterFor(path: string): HeaderSearchPage | undefined {
  const page = headerSearchPage(path);
  return page && !page.ownsInput ? page : undefined;
}

export function isHeaderFilterablePath(path: string): boolean {
  return headerSearchPage(path) !== undefined;
}

/** Tabs of one list share a group, so moving between them keeps the query. */
export function headerSearchGroup(path: string): string {
  return headerSearchPage(path)?.group ?? path;
}
