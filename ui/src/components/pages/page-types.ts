import { ARC_LIVE_APP_NAME } from "@/components/apps/useArcTarget";
import type { AppAddress } from "@/lib/app-routes";

/**
 * UI-side configurable page types mirroring the runtime seam (`runtime/src/apps/types.ts`).
 * The UI build type-checks `ui/` alone, so it keeps its own copy of the wire shapes here.
 */

export type PageItemScope = "project" | "site";

/** Real main-app pages that can sit inside a configurable page as a tab (never rebuilt in a frame). */
export type ArcPageId = "dashboard";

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

/** Live arc's declared views shown as tabs on the Dashboard page (`runtime/assets/apps/arc-live/app.json`). */
export const LIVE_ARC_DASHBOARD_VIEWS = ["activity", "organization", "tasks", "decisions"] as const;
export type LiveArcDashboardView = (typeof LIVE_ARC_DASHBOARD_VIEWS)[number];

/** Live arc views that hide when the selected project has no arc (matching Live arc's `arcOnly` tabs). */
const ARC_ONLY_VIEWS: ReadonlySet<string> = new Set(["organization", "tasks", "decisions"]);

const LIVE_ARC_REF: AppAddress = { source: "arc", name: ARC_LIVE_APP_NAME };

export const DEFAULT_DASHBOARD_ITEMS: readonly PageItem[] = [
  { id: "dashboard", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
  { id: "activity", title: "Activity", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "activity" } },
  { id: "organization", title: "Organization", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "organization" } },
  { id: "tasks", title: "Tasks", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "tasks" } },
  { id: "decisions", title: "Decisions", scope: "project", what: { kind: "app", ref: LIVE_ARC_REF, view: "decisions" } },
];

export function isLiveArcDashboardView(value: string | null | undefined): value is LiveArcDashboardView {
  return typeof value === "string" && (LIVE_ARC_DASHBOARD_VIEWS as readonly string[]).includes(value);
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
  if (page.id !== DEFAULT_DASHBOARD_PAGE_ID || hasArc) return page;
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
 * The default Dashboard page for the current project scope: Dashboard and Activity always show, while
 * Organization, Tasks, and Decisions hide when the selected project has no arc (or before arc presence settles).
 * `keepItemId` keeps a deep-linked arc tab (such as `/dashboard/tasks`) in place while settling so it never redirects
 * or flashes DashboardHome before the runtime answers.
 */
export function buildDefaultDashboardPage(hasArc: boolean, keepItemId?: string | null): AppPage {
  return filterDashboardPageForArcPresence(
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
