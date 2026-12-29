import type { AppListRow } from "@/components/apps/apps-list-api";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import {
  pageAppRefKey,
  pageItemSameTarget,
  type PageItem,
  type PageItemScope,
  type PageItemWhat,
} from "./page-types";

export type TabPickerEntryKind = "arc-page" | "app-view" | "app";

export type TabPickerEntry = {
  /** Stable unique key for React lists and CommandItem values. */
  key: string;
  kind: TabPickerEntryKind;
  /** Default title for the tab when added. */
  title: string;
  /** Group heading under which this entry appears. */
  groupHeading: string;
  /** Plain-word origin label shown on the entry row and in the add-tab step. */
  origin: string;
  /** Longer origin description for the add-tab confirmation header. */
  description: string;
  /** Whether an item with this target is already present on the page being edited. */
  onPage: boolean;
  /** Target payload written into `PageItem.what`. */
  what: PageItemWhat;
  /** Preferred slug base when creating the tab's `item.id`. */
  slugBase: string;
};

export type TabPickerGroups = {
  arcPages: TabPickerEntry[];
  /** One group per app that declares `views` in its manifest (e.g. Live arc). */
  viewGroups: Array<{ key: string; heading: string; entries: TabPickerEntry[] }>;
  /** Apps listing the `page` place across Arc and every project. */
  apps: TabPickerEntry[];
};

export function resolveAppOrigin(
  ref: AppListRow["ref"],
  projectNames: ReadonlyMap<string, string>,
): { short: string; sentence: string } {
  if (ref.source === "arc") {
    return { short: "Arc's own", sentence: "One of Arc's own apps" };
  }
  const projectName =
    projectNames.get(ref.projectId) ?? (ref.projectId === DEFAULT_PROJECT_ID ? "Default Project" : "Project");
  return { short: projectName, sentence: `An app from ${projectName}` };
}

/**
 * Builds the three groups for the Add-a-tab / First-tab Command picker:
 * 1. Arc's pages (Dashboard)
 * 2. Each app's declared views (e.g. Live arc: Activity, Organization, Tasks, Decisions)
 * 3. Apps listing the `page` place (Arc's own and every project's, from `apps.list`)
 */
export function buildTabPickerGroups(params: {
  apps: readonly AppListRow[];
  projects: ReadonlyArray<{ id: string; name: string }>;
  existingItems?: readonly PageItem[];
}): TabPickerGroups {
  const existing = params.existingItems ?? [];
  const projectNames = new Map(params.projects.map((project) => [project.id, project.name]));
  const isAlreadyOnPage = (what: PageItemWhat) => existing.some((item) => pageItemSameTarget(item.what, what));

  const boardWhat: PageItemWhat = { kind: "arc", page: "board" };
  const dashboardWhat: PageItemWhat = { kind: "arc", page: "dashboard" };
  const arcPages: TabPickerEntry[] = [
    {
      key: "arc:board",
      kind: "arc-page",
      title: "Board",
      groupHeading: "Arc's pages",
      origin: "Arc's page",
      description: "Arc's Kanban work board",
      onPage: isAlreadyOnPage(boardWhat),
      what: boardWhat,
      slugBase: "board",
    },
    {
      key: "arc:dashboard",
      kind: "arc-page",
      title: "Running",
      groupHeading: "Arc's pages",
      origin: "Arc's page",
      description: "Arc's live Running overview",
      onPage: isAlreadyOnPage(dashboardWhat),
      what: dashboardWhat,
      slugBase: "running",
    },
  ];

  const viewGroups: TabPickerGroups["viewGroups"] = [];
  const pageApps: TabPickerEntry[] = [];

  for (const app of params.apps) {
    if (!app.ok) continue;
    const origin = resolveAppOrigin(app.ref, projectNames);

    if (app.views.length > 0) {
      const viewOrigin = app.ref.source === "arc" ? app.title : `${app.title} · ${origin.short}`;
      const entries: TabPickerEntry[] = app.views.map((view) => {
        const what: PageItemWhat = { kind: "app", ref: app.ref, view: view.id };
        return {
          key: `view:${app.key}:${view.id}`,
          kind: "app-view",
          title: view.title,
          groupHeading: app.title,
          origin: viewOrigin,
          description: `${app.title} · ${origin.short}`,
          onPage: isAlreadyOnPage(what),
          what,
          slugBase: view.id,
        };
      });
      viewGroups.push({
        key: `views:${app.key}`,
        heading: app.title,
        entries,
      });
      // Apps that declare views are offered only via their views group so their internal tab row is never embedded whole.
      continue;
    }

    if (app.places.includes("page")) {
      const what: PageItemWhat = { kind: "app", ref: app.ref };
      pageApps.push({
        key: `app:${app.key}`,
        kind: "app",
        title: app.title,
        groupHeading: "Apps",
        origin: origin.short,
        description: origin.sentence,
        onPage: isAlreadyOnPage(what),
        what,
        slugBase: app.ref.name,
      });
    }
  }

  return { arcPages, viewGroups, apps: pageApps };
}

export function pageItemScopeLabel(scope: PageItemScope): string {
  return scope === "site" ? "Whole site" : "This project";
}

/** Human-readable detail line for a tab row inside Edit page, e.g. "Live arc · This project" or "Live arc · Whole site". */
export function describePageItemOrigin(
  item: PageItem,
  appsByKey: ReadonlyMap<string, AppListRow>,
  projectNames: ReadonlyMap<string, string>,
): string {
  const scope = pageItemScopeLabel(item.scope);
  if (item.what.kind === "arc") return `Arc's page · ${scope}`;
  const key = pageAppRefKey(item.what.ref);
  const app = appsByKey.get(key);
  if (item.what.ref.source === "arc") {
    return `${app ? app.title : item.what.ref.name} · ${scope}`;
  }
  const origin = resolveAppOrigin(item.what.ref, projectNames);
  if (item.what.view) {
    return `${app ? app.title : item.what.ref.name} · ${origin.short} · ${scope}`;
  }
  return app ? `${app.title} · ${origin.short} · ${scope}` : `${origin.short} · ${scope}`;
}
