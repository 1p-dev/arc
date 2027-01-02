/**
 * A chat's tabs, as the runtime sends them (`panels.get`, private-repo/1p/plans/panels/).
 * The runtime owns the shape (runtime/src/panels/types.ts); this is the page's
 * read of it. A kind the page does not know is drawn as "not supported" rather
 * than dropped, so a newer runtime never makes a tab vanish.
 */

export const PANEL_TAB_KINDS = ["file", "folder", "url", "browser", "flow", "forge", "provider-approval", "card", "todo", "team", "app", "page"] as const;
export type PanelTabKind = (typeof PANEL_TAB_KINDS)[number];

export type PanelTabView = Record<string, string | number | boolean | null>;

export type PanelTab = {
  id: string;
  kind: PanelTabKind | (string & {});
  title: string;
  source: {
    workspaceId?: string;
    path?: string;
    url?: string;
    /** A hosted site's folder in its workspace ("" for the root); absent when the runtime doesn't say. */
    folder?: string;
    templateId?: string;
    providerId?: string;
    blocked?: { reason: string; header?: string };
    /** A card tab's card: the id `ui_show` returned (phase 3). */
    uiId?: string;
    /** A to-do list's tab: the list's name, absent for the chat's unnamed list. */
    list?: string;
    /** The `todo` call the list was moved from, where the transcript keeps its line. */
    from?: string;
    /** A team tab's team, drawn live as its managers and workers. */
    teamId?: string;
    /** An app tab's app: one of Arc's own by name, or a project's by name and `projectId` (AppTabBody). */
    appName?: string;
    /** A project's app's project (A-1126-04): the project whose app it is, and the one it is held to. */
    projectId?: string;
    /** An app tab's view to open at: one of its tabs alone (`tab=decisions&single=1`), when the person chose that. */
    query?: string;
    /** A configurable page tab's page id (`apps.pages.list`, such as `"dashboard"`). */
    pageId?: string;
    /** A file tab's highlighted lines, 1-based: what the agent pointed the person at. */
    line?: number;
    lineEnd?: number;
  };
  view?: PanelTabView;
  reloadAt?: number;
  openedBy: "agent" | "operator";
  openedAt: number;
};

export type PanelsState = {
  tabs: PanelTab[];
  activeTabId: string | null;
  rev: number;
};

export const EMPTY_PANELS: PanelsState = { tabs: [], activeTabId: null, rev: 0 };

/** The event the runtime sends to a chat's subscribers when its tabs change (runtime/src/gateway/server/panels-events.ts). */
export const PANELS_CHANGED_EVENT = "panels.changed";

export function readPanelsState(payload: unknown): PanelsState | null {
  const wrapped = payload as { state?: unknown } | null;
  const raw = (wrapped && typeof wrapped === "object" && "state" in wrapped ? wrapped.state : payload) as Partial<PanelsState> | null;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.tabs)) return null;
  const tabs = raw.tabs.filter(
    (tab): tab is PanelTab =>
      !!tab && typeof tab === "object" && typeof tab.id === "string" && typeof tab.kind === "string" && typeof tab.title === "string" && !!tab.source,
  );
  const activeTabId = typeof raw.activeTabId === "string" && tabs.some((t) => t.id === raw.activeTabId) ? raw.activeTabId : (tabs[0]?.id ?? null);
  return { tabs, activeTabId, rev: typeof raw.rev === "number" ? raw.rev : 0 };
}
