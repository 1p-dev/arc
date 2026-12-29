import { ARC_LIVE_APP_NAME } from "@/components/apps/useArcTarget";
import type { AppAddress } from "@/lib/app-routes";

/**
 * UI-side configurable page types mirroring the runtime seam (`runtime/src/apps/types.ts`).
 * The UI build type-checks `ui/` alone, so it keeps its own copy of the wire shapes here.
 */

export type PageItemScope = "project" | "site";

/** Real main-app pages that can sit inside a configurable page as a tab (never rebuilt in a frame). */
export type ArcPageId = "board" | "dashboard";

export type ArcPageTarget = { kind: "arc"; page: ArcPageId };
export type AppPageItemTarget = { kind: "app"; ref: AppAddress; view?: string };
export type PageItemWhat = ArcPageTarget | AppPageItemTarget;

export type PageItem = {
  id: string;
  title: string;
  scope: PageItemScope;
  what: PageItemWhat;
};

/** One configurable sidebar page: a named, ordered list of 0 or more items. */
export type AppPage = {
  id: string;
  title: string;
  icon?: string;
  onMenu: boolean;
  items: PageItem[];
};

export function pageAppRefKey(ref: AppAddress): string {
  return ref.source === "arc" ? `arc/${ref.name}` : `project/${ref.projectId}/${ref.name}`;
}

/**
 * Stable mount slot for an item on a page:
 * - Real main-app pages (`kind: "arc"`) each keep their own slot.
 * - Items pointing at the same app and scope share ONE frame slot, switching views via `{ t: "show", view }`.
 */
export function pageItemSlotKey(item: PageItem): string {
  if (item.what.kind === "arc") return `arc:${item.what.page}:${item.id}`;
  return `app:${pageAppRefKey(item.what.ref)}:${item.scope}`;
}

export const DEFAULT_DASHBOARD_PAGE_ID = "dashboard";
export const APP_PAGE_TITLE_MAX_CHARS = 24;
export const APP_PAGE_ITEMS_MAX = 12;
export const APP_PAGES_MAX = 20;

/** Live arc's declared views shown as tabs on the Dashboard page (`runtime/assets/apps/arc-live/app.json`). */
export const LIVE_ARC_DASHBOARD_VIEWS = ["activity", "organization", "tasks", "decisions"] as const;
export type LiveArcDashboardView = (typeof LIVE_ARC_DASHBOARD_VIEWS)[number];

/** Live arc views that hide when the selected project has no arc (matching Live arc's `arcOnly` tabs). */
const ARC_ONLY_VIEWS: ReadonlySet<string> = new Set(["organization", "tasks", "decisions"]);

const LIVE_ARC_REF: AppAddress = { source: "arc", name: ARC_LIVE_APP_NAME };

export const DEFAULT_DASHBOARD_ITEMS: readonly PageItem[] = [
  { id: "board", title: "Board", scope: "project", what: { kind: "arc", page: "board" } },
  { id: "running", title: "Running", scope: "project", what: { kind: "arc", page: "dashboard" } },
  { id: "activity", title: "Activity", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "activity" } },
  { id: "organization", title: "Organization", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "organization" } },
  { id: "tasks", title: "Tasks", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "tasks" } },
  { id: "decisions", title: "Decisions", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "decisions" } },
];

export function isLiveArcDashboardView(value: string | null | undefined): value is LiveArcDashboardView {
  return typeof value === "string" && (LIVE_ARC_DASHBOARD_VIEWS as readonly string[]).includes(value);
}

/**
 * Applies the Dashboard no-flash arc filter to any stored Dashboard page: Live arc's `organization`, `tasks`, and
 * `decisions` views hide while arc state is settling or when no arc runs, unless `keepItemId` pins a deep-linked tab.
 * All other items (Dashboard, Activity, custom apps) remain untouched.
 */
export function filterDashboardPageItems(
  page: AppPage,
  hasArc: boolean,
  keepItemId?: string | null,
): AppPage {
  if (hasArc) return page;
  return {
    ...page,
    items: page.items.filter((item) => {
      if (item.what.kind !== "app") return true;
      if (item.what.ref.source !== "arc" || item.what.ref.name !== ARC_LIVE_APP_NAME) return true;
      if (keepItemId && item.id === keepItemId) return true;
      return !item.what.view || !ARC_ONLY_VIEWS.has(item.what.view);
    }),
  };
}

/**
 * Filters Live arc's arc-only views (Organization, Tasks, Decisions) off the Dashboard page when the selected
 * project has no arc (or before arc presence settles). Leaves every other page and any custom Dashboard items intact.
 * `keepItemId` keeps a deep-linked arc tab in place while settling so it never flashes another tab.
 */
export function filterDashboardPageForArcPresence(
  page: AppPage,
  hasArc: boolean,
  keepItemId?: string | null,
): AppPage {
  if (page.id !== DEFAULT_DASHBOARD_PAGE_ID) return page;
  return filterDashboardPageItems(page, hasArc, keepItemId);
}

/**
 * The default Dashboard page for the current project scope: Dashboard and Activity always show, while
 * Organization, Tasks, and Decisions hide when the selected project has no arc (or before arc presence settles).
 * `keepItemId` keeps a deep-linked arc tab (such as `/dashboard/tasks`) in place while settling so it never redirects
 * or flashes DashboardHome before the runtime answers.
 */
export function buildDefaultDashboardPage(hasArc: boolean, keepItemId?: string | null): AppPage {
  return filterDashboardPageItems(
    {
      id: DEFAULT_DASHBOARD_PAGE_ID,
      title: "Dashboard",
      onMenu: true,
      items: [...DEFAULT_DASHBOARD_ITEMS],
    },
    hasArc,
    keepItemId,
  );
}

/** Route for a configurable page, optionally pointing at one of its tabs. */
export function pageHref(pageId: string, itemId?: string | null): string {
  const base = pageId === DEFAULT_DASHBOARD_PAGE_ID ? "/dashboard" : `/pages/${pageId}`;
  return itemId ? `${base}/${itemId}` : base;
}

// eslint-disable-next-line no-control-regex
const PAGE_TAB_PARAM_CONTROL = /[\u0000-\u001f\u007f]/;
const PAGE_TAB_PARAM_MAX_CHARS = 128;

/**
 * Reads a non-empty `?tab=<value>` query parameter from a configurable page route's search string
 * (such as `/pages/arc-live?tab=tasks`). Returns null when absent, blank, overlong, or containing control characters.
 */
export function readPageTabParam(search: string): string | null {
  if (!search) return null;
  const raw = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get("tab");
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed.length > PAGE_TAB_PARAM_MAX_CHARS || PAGE_TAB_PARAM_CONTROL.test(trimmed)) return null;
  return trimmed;
}

/**
 * Builds the initial query string for an app frame hosted inside `PageView`:
 * - When an item pins a declared `view` (`what.view`), opens that single view (`tab=<view>&single=1`).
 * - Otherwise, forwards a route-level `?tab=<tab>` (e.g. `/pages/arc-live?tab=tasks`) without `single=1` so the
 *   whole app opens on that tab while keeping its own tab strip.
 */
export function buildPageAppQuery(view: string | null, chat: string | null, tab: string | null = null): string {
  const params = new URLSearchParams();
  if (chat) params.set("chat", chat);
  if (view) {
    params.set("tab", view);
    params.set("single", "1");
  } else if (tab) {
    params.set("tab", tab);
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

/** Whether two page items point at the same Arc page or app (+ view). */
export function pageItemSameTarget(a: PageItemWhat, b: PageItemWhat): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "arc" && b.kind === "arc") return a.page === b.page;
  if (a.kind === "app" && b.kind === "app") {
    return pageAppRefKey(a.ref) === pageAppRefKey(b.ref) && (a.view ?? "") === (b.view ?? "");
  }
  return false;
}

/** Derives a valid lowercase slug id (`^[a-z][a-z0-9-]{0,39}$`) from a tab or page title. */
export function slugFromTitle(title: string, fallback = "tab"): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : cleaned.length > 0 ? `${fallback}-${cleaned}` : fallback;
  return prefixed.slice(0, 40).replace(/-+$/, "") || fallback;
}

/** Derives a unique slug id within `existingIds` (appending `-2`, `-3`, ... on collision). */
export function uniqueSlugId(base: string, existingIds: ReadonlySet<string>): string {
  if (!existingIds.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const maxPrefix = Math.max(1, 40 - suffix.length);
    const prefix = base.slice(0, maxPrefix).replace(/-+$/, "") || base[0] || "t";
    const candidate = `${prefix}${suffix}`;
    if (!existingIds.has(candidate)) return candidate;
  }
}

/**
 * Every own page shows in every project's sidebar, except a page holding only one project's own app (scoped to this
 * project), which shows in that project.
 */
export function pageVisibleInProject(
  page: AppPage,
  scope: { enabled: boolean; allProjects: boolean; scopeProjectId?: string },
): boolean {
  if (!scope.enabled || scope.allProjects || !scope.scopeProjectId) return true;
  if (page.items.length !== 1) return true;
  const only = page.items[0];
  if (only.what.kind !== "app" || only.what.ref.source !== "project") return true;
  if (only.scope === "site") return true;
  return only.what.ref.projectId === scope.scopeProjectId;
}

/** Slot keys for any Live arc items on a page (used to pre-mount the shared frame hidden on Dashboard load). */
export function liveArcSlotKeys(page: AppPage): string[] {
  const keys = new Set<string>();
  for (const item of page.items) {
    if (item.what.kind === "app" && item.what.ref.source === "arc" && item.what.ref.name === ARC_LIVE_APP_NAME) {
      keys.add(pageItemSlotKey(item));
    }
  }
  return [...keys];
}
