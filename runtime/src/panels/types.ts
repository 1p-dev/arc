/**
 * Panels: the tabs beside a chat (private-repo/1p/plans/panels/).
 *
 * One state per chat session, owned by the runtime and stored on the chat's
 * `session_index` row (`store.ts`). The agent changes it through the `panels`
 * tool, the browser through the `panels.*` RPCs; both go through the service
 * (`service.ts`), so there is one writer and one shape.
 */

export const PANEL_TAB_KINDS = [
  "file",
  "folder",
  "url",
  "browser",
  "flow",
  "forge",
  "provider-approval",
  "card",
  "todo",
  "team",
  "app",
  "page",
] as const;
export type PanelTabKind = (typeof PANEL_TAB_KINDS)[number];

/** A tab's name as the person reads it on the band: short, one line (private-repo/1p/plans/panels/ B10). */
export const PANEL_TITLE_MAX = 24;
/** More than this is clutter, and the band's strip cannot show it. */
export const PANEL_TABS_MAX = 12;
/** A tab's saved view is a small bag of primitives; anything larger is refused. */
export const PANEL_VIEW_MAX_BYTES = 2048;

export type PanelFileSource = {
  workspaceId: string;
  path: string;
  /** Lines to highlight and scroll to, 1-based (a text file): what the agent wants the person to look at. */
  line?: number;
  lineEnd?: number;
};
export type PanelFolderSource = { workspaceId: string; path?: string };
export type PanelUrlSource = {
  url: string;
  /** The workspace behind a hosted site, so the tab live-reloads when its files change. */
  workspaceId?: string;
  /**
   * The hosted site's folder in that workspace ("" for its root), so the page can tell which files the tab shows.
   * Never stored: `panels.get` adds it for the owner's own page (`hosted-folders.ts`).
   */
  folder?: string;
  /** Set when the site refuses to be framed; the tab shows an "open in a new tab" card instead. */
  blocked?: { reason: "x-frame-options" | "csp-frame-ancestors"; header?: string };
};
export type PanelBrowserSource = { url: string };
export type PanelFlowSource = { workspaceId: string; path: string };
export type PanelForgeSource = { templateId?: string };
export type PanelProviderApprovalSource = { providerId: string };
/** A card this chat showed with `ui_show` (phase 3): it draws, updates and answers in the tab as it would in the chat. */
export type PanelCardSource = { uiId: string };
/**
 * One of this chat's to-do lists, which the person moved out of the transcript: the unnamed one, or the one `list`
 * names. `from` is the `todo` call it was drawn at when it was moved, where the transcript keeps its line. Only the
 * person opens one (`todo-source.ts`).
 */
export type PanelTodoSource = { list?: string; from?: string };
/** A team from Teams, drawn live as its managers and workers: it redraws on each change to the team, so the person watches it grow. */
export type PanelTeamSource = { teamId: string };
/** One of Arc's own apps, live in its sandboxed frame; the page opens it on its own connection (`app-source.ts`). */
/** An app tab: the app by name, and optionally the view it opens at (its query, such as `tab=decisions&single=1`). */
/**
 * An app tab's app: one of Arc's own (`appName` alone), or a project's (`projectId` too, the project whose app it is,
 * A-1126-04), and the view it opens at.
 */
export type PanelAppSource = { appName: string; projectId?: string; query?: string; workspaceId?: string };
/** A configurable page (Dashboard or an operator-created page), rendered in the panel with PageView. */
export type PanelPageSource = { pageId: string };

export type PanelSourceByKind = {
  file: PanelFileSource;
  folder: PanelFolderSource;
  url: PanelUrlSource;
  browser: PanelBrowserSource;
  flow: PanelFlowSource;
  forge: PanelForgeSource;
  "provider-approval": PanelProviderApprovalSource;
  card: PanelCardSource;
  todo: PanelTodoSource;
  team: PanelTeamSource;
  app: PanelAppSource;
  page: PanelPageSource;
};

export type PanelTabView = Record<string, string | number | boolean | null>;

export type PanelTab<K extends PanelTabKind = PanelTabKind> = {
  [P in K]: {
    id: string;
    kind: P;
    title: string;
    source: PanelSourceByKind[P];
    view?: PanelTabView;
    /** Set when the agent asks for a reload; the page reloads the tab when it changes. */
    reloadAt?: number;
    openedBy: PanelActor;
    openedAt: number;
  };
}[K];

export type PanelActor = "agent" | "operator";

export type PanelsState = {
  v: 1;
  tabs: PanelTab[];
  activeTabId: string | null;
  /** The next tab id's number: ids are `t1`, `t2`, ... and never reused within a chat. */
  nextId: number;
  /** Bumped by every change; the browser compares it with its copy. */
  rev: number;
};

export const EMPTY_PANELS_STATE: PanelsState = { v: 1, tabs: [], activeTabId: null, nextId: 1, rev: 0 };

/** What a change did, for the notices and the tool result. */
export type PanelChange =
  | { type: "opened"; tab: PanelTab; existed: boolean }
  | { type: "focused"; tab: PanelTab }
  | { type: "updated"; tab: PanelTab }
  | { type: "closed"; tab: PanelTab }
  | { type: "view"; tab: PanelTab };
