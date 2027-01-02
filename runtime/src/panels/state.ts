import {
  PANEL_TABS_MAX,
  PANEL_TITLE_MAX,
  PANEL_VIEW_MAX_BYTES,
  type PanelActor,
  type PanelChange,
  type PanelSourceByKind,
  type PanelsState,
  type PanelTab,
  type PanelTabKind,
  type PanelTabView,
} from "./types.js";

/**
 * The pure half of panels: every change to a chat's tabs as a function from
 * one state to the next. No I/O, no clock (the caller passes `now`), so the
 * rules (titles, de-duplication, which tab becomes active on a close) are
 * tested without a database.
 */

export type PanelRefusal = { ok: false; code: string; message: string };
export type PanelApplied = { ok: true; state: PanelsState; change: PanelChange };
export type PanelResult = PanelApplied | PanelRefusal;

function refuse(code: string, message: string): PanelRefusal {
  return { ok: false, code, message };
}

/**
 * A name made to fit a tab, for a tab the runtime opens with the name of what
 * it shows (a card's title, a team's name): one line, cut at the limit with an
 * ellipsis, or `fallback` when nothing is left.
 */
export function fitPanelTitle(raw: string, fallback: string): string {
  const chars = Array.from(raw.replace(/\s+/g, " ").trim());
  if (chars.length === 0) {
    return fallback;
  }
  return chars.length > PANEL_TITLE_MAX
    ? `${chars
        .slice(0, PANEL_TITLE_MAX - 1)
        .join("")
        .trimEnd()}…`
    : chars.join("");
}

/**
 * A tab's title: required, one line, at most `PANEL_TITLE_MAX` characters.
 * Refused rather than clipped, so the agent learns the rule from the error on
 * its first try instead of seeing its titles cut (private-repo/1p/plans/panels/ B10).
 */
export function normalizePanelTitle(raw: unknown): { ok: true; title: string } | PanelRefusal {
  const title = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!title) {
    return refuse(
      "title_required",
      `Every tab needs a short title the person reads on the tab, at most ${PANEL_TITLE_MAX} characters, naming the thing shown (for example "Q3 report").`,
    );
  }
  if (Array.from(title).length > PANEL_TITLE_MAX) {
    return refuse(
      "title_too_long",
      `Tab titles are at most ${PANEL_TITLE_MAX} characters; "${title}" is ${Array.from(title).length}. Use a shorter name for the thing shown.`,
    );
  }
  return { ok: true, title };
}

/** Two opens of the same thing are one tab (private-repo/1p/plans/panels/ B11); this is what "the same thing" means per kind. */
export function panelSourceKey(kind: PanelTabKind, source: PanelSourceByKind[PanelTabKind]): string {
  const s = source as Record<string, unknown>;
  switch (kind) {
    case "file":
    case "flow":
      return `${kind}:${String(s.workspaceId)}:${String(s.path)}`;
    case "folder":
      return `folder:${String(s.workspaceId)}:${typeof s.path === "string" ? s.path : ""}`;
    case "url":
    case "browser":
      return `${kind}:${String(s.url)}`;
    case "forge":
      // One catalogue per chat: opening it again moves it to another template.
      return "forge";
    case "provider-approval":
      return `provider-approval:${String(s.providerId)}`;
    case "card":
      return `card:${String(s.uiId)}`;
    case "todo":
      // One tab per list, wherever in the chat it was moved from.
      return typeof s.list === "string" ? `todo:${s.list}` : "todo";
    case "team":
      return `team:${String(s.teamId)}`;
    case "app":
      // One tab per app: a project's app (A-1126-04) is its project's, never an Arc app of the same name.
      return typeof s.projectId === "string"
        ? `app:project/${s.projectId}/${String(s.appName)}`
        : `app:${String(s.appName)}`;
    case "page":
      return `page:${String(s.pageId)}`;
  }
}

function bump(state: PanelsState, patch: Partial<PanelsState>): PanelsState {
  return { ...state, ...patch, rev: state.rev + 1 };
}

export type OpenPanelInput<K extends PanelTabKind = PanelTabKind> = {
  kind: K;
  title: unknown;
  source: PanelSourceByKind[K];
  actor: PanelActor;
  now: number;
  /** Make it the visible tab. Defaults to true: opening something is showing it. */
  focus?: boolean;
  /**
   * A new tab even when one already shows the same thing: the band's "+",
   * which opens another Files tab each time so the person can work on several
   * files side by side (operator, 2026-10-13). Otherwise the same thing opened
   * again reuses its tab.
   */
  fresh?: boolean;
};

export function openPanelTab(state: PanelsState, input: OpenPanelInput): PanelResult {
  const title = normalizePanelTitle(input.title);
  if (!title.ok) {
    return title;
  }
  const focus = input.focus !== false;
  const key = panelSourceKey(input.kind, input.source);
  const existing = input.fresh
    ? undefined
    : state.tabs.find((tab) => tab.kind === input.kind && panelSourceKey(tab.kind, tab.source) === key);
  if (existing) {
    // The same thing opened again: one tab, refreshed to the newest call. The agent may rename it so; the person
    // reopening it from a link keeps the name it has, since the link only knows a path (the 2026-10-13 report:
    // "Local logo PDF" became "Local_Logo.pdf").
    const keepTitle = input.actor === "operator";
    // A file tab the person stepped on to another file in its folder (its view's `selected`, ruling 39) shows the
    // file asked for again, from the top.
    let view = existing.view;
    if (existing.kind === "file" && view && "selected" in view) {
      const { selected: _selected, scroll: _scroll, ...rest } = view;
      view = Object.keys(rest).length > 0 ? rest : undefined;
    }
    const tab = {
      ...existing,
      title: keepTitle ? existing.title : title.title,
      source: input.source,
      view,
    } as PanelTab;
    const tabs = state.tabs.map((t) => (t.id === existing.id ? tab : t));
    return {
      ok: true,
      state: bump(state, { tabs, activeTabId: focus ? tab.id : state.activeTabId }),
      change: { type: "opened", tab, existed: true },
    };
  }
  if (state.tabs.length >= PANEL_TABS_MAX) {
    return refuse(
      "too_many_tabs",
      `This chat already has ${PANEL_TABS_MAX} tabs open. Close one the person no longer needs (panels close), or reuse an open tab (panels update).`,
    );
  }
  const tab = {
    id: `t${state.nextId}`,
    kind: input.kind,
    title: title.title,
    source: input.source,
    openedBy: input.actor,
    openedAt: input.now,
  } as PanelTab;
  return {
    ok: true,
    state: bump(state, {
      tabs: [...state.tabs, tab],
      nextId: state.nextId + 1,
      activeTabId: focus || !state.activeTabId ? tab.id : state.activeTabId,
    }),
    change: { type: "opened", tab, existed: false },
  };
}

function findTab(state: PanelsState, tabId: unknown): PanelTab | PanelRefusal {
  const id = typeof tabId === "string" ? tabId.trim() : "";
  const tab = id ? state.tabs.find((t) => t.id === id) : undefined;
  if (!tab) {
    const open = state.tabs.map((t) => `${t.id} "${t.title}"`).join(", ");
    return refuse(
      "no_such_tab",
      `No tab ${id ? `"${id}"` : "id given"} in this chat. ${open ? `Open tabs: ${open}.` : "No tabs are open."}`,
    );
  }
  return tab;
}

function isRefusal(value: PanelTab | PanelRefusal): value is PanelRefusal {
  return (value as PanelRefusal).ok === false;
}

export function focusPanelTab(state: PanelsState, tabId: unknown): PanelResult {
  const tab = findTab(state, tabId);
  if (isRefusal(tab)) {
    return tab;
  }
  return { ok: true, state: bump(state, { activeTabId: tab.id }), change: { type: "focused", tab } };
}

export function updatePanelTab(
  state: PanelsState,
  tabId: unknown,
  patch: { title?: unknown; source?: PanelSourceByKind[PanelTabKind]; reloadAt?: number },
): PanelResult {
  const found = findTab(state, tabId);
  if (isRefusal(found)) {
    return found;
  }
  let title = found.title;
  if (patch.title !== undefined) {
    const normalized = normalizePanelTitle(patch.title);
    if (!normalized.ok) {
      return normalized;
    }
    title = normalized.title;
  }
  // A new source replaces the old one, and a view saved for the old one no longer applies.
  const { view: _staleView, ...withoutView } = found;
  const tab = {
    ...(patch.source ? { ...withoutView, source: patch.source } : found),
    title,
    ...(patch.reloadAt !== undefined ? { reloadAt: patch.reloadAt } : {}),
  } as PanelTab;
  const tabs = state.tabs.map((t) => (t.id === tab.id ? tab : t));
  return { ok: true, state: bump(state, { tabs }), change: { type: "updated", tab } };
}

export function closePanelTab(state: PanelsState, tabId: unknown): PanelResult {
  const tab = findTab(state, tabId);
  if (isRefusal(tab)) {
    return tab;
  }
  const index = state.tabs.findIndex((t) => t.id === tab.id);
  const tabs = state.tabs.filter((t) => t.id !== tab.id);
  let activeTabId = state.activeTabId;
  if (activeTabId === tab.id) {
    // The next older tab, else the next newer. The band shows the newest first (ui PanelHost, operator 2026-11-09),
    // so that is the neighbour on the right, else the one on the left, as a browser does.
    activeTabId = tabs[Math.max(0, index - 1)]?.id ?? null;
  }
  return { ok: true, state: bump(state, { tabs, activeTabId }), change: { type: "closed", tab } };
}

/** A tab's saved view (private-repo/1p/plans/panels/ B9): a small flat bag of primitives, or refused. */
export function normalizePanelView(raw: unknown): { ok: true; view: PanelTabView } | PanelRefusal {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return refuse("invalid_view", "view must be an object of strings, numbers, booleans or null.");
  }
  const view: PanelTabView = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      view[key] = value;
    } else {
      return refuse("invalid_view", `view.${key} must be a string, number, boolean or null.`);
    }
  }
  if (Buffer.byteLength(JSON.stringify(view), "utf8") > PANEL_VIEW_MAX_BYTES) {
    return refuse("view_too_large", `view is limited to ${PANEL_VIEW_MAX_BYTES} bytes.`);
  }
  return { ok: true, view };
}

/**
 * A pane saves what it shows (private-repo/1p/plans/panels/ phase 2) as a patch on the tab's
 * view: each key it sends replaces that key, `null` removes it, and keys it
 * does not send are kept, so a Files tab's listing and its open file each keep
 * their own key.
 */
export function savePanelView(state: PanelsState, tabId: unknown, rawView: unknown): PanelResult {
  const found = findTab(state, tabId);
  if (isRefusal(found)) {
    return found;
  }
  const patch = normalizePanelView(rawView);
  if (!patch.ok) {
    return patch;
  }
  const merged: PanelTabView = { ...found.view };
  for (const [key, value] of Object.entries(patch.view)) {
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  const view = normalizePanelView(merged);
  if (!view.ok) {
    return view;
  }
  const tab = { ...found, view: view.view } as PanelTab;
  const tabs = state.tabs.map((t) => (t.id === tab.id ? tab : t));
  return { ok: true, state: bump(state, { tabs }), change: { type: "view", tab } };
}

/** How long a path, URL or id may be in the agent's context; past it the value is cut and says so. */
const DESCRIBED_VALUE_MAX = 200;

/**
 * A value from a tab, as data the agent reads: JSON-quoted, so a newline or a
 * bracket in a file name or a URL can never start a line of its own or close
 * the [Open tabs] block, and cut to a bound so twelve long URLs cannot fill
 * every turn's context (the 2026-10-13 review).
 */
export function quotedValue(value: string | undefined): string {
  const text = value ?? "";
  const chars = Array.from(text);
  return chars.length <= DESCRIBED_VALUE_MAX
    ? JSON.stringify(text)
    : `${JSON.stringify(chars.slice(0, DESCRIBED_VALUE_MAX).join(""))} (cut from ${chars.length} characters)`;
}

/** What a tab shows, in a few words, for the agent: a path, a page, a provider. Every value is quoted. */
export function describePanelTabTarget(tab: PanelTab): string {
  switch (tab.kind) {
    case "file": {
      const at = tab.source.line
        ? `, lines ${tab.source.line}${tab.source.lineEnd && tab.source.lineEnd !== tab.source.line ? `-${tab.source.lineEnd}` : ""} highlighted`
        : "";
      return `${quotedValue(tab.source.path)} in workspace ${quotedValue(tab.source.workspaceId)}${at}`;
    }
    case "flow":
      return `${quotedValue(tab.source.path)} in workspace ${quotedValue(tab.source.workspaceId)}`;
    case "folder":
      return `${quotedValue(tab.source.path || "/")} in workspace ${quotedValue(tab.source.workspaceId)}`;
    case "url":
      return tab.source.blocked
        ? `${quotedValue(tab.source.url)} (the site refuses to be framed)`
        : quotedValue(tab.source.url);
    case "browser":
      return "the managed browser";
    case "forge":
      return tab.source.templateId ? `agent template ${quotedValue(tab.source.templateId)}` : "the agent templates";
    case "provider-approval":
      return `approval for provider ${quotedValue(tab.source.providerId)}`;
    case "card":
      return `the card ${quotedValue(tab.source.uiId)}`;
    case "todo":
      return tab.source.list === undefined
        ? "this chat's to-do list, drawn live"
        : `this chat's to-do list ${quotedValue(tab.source.list)}, drawn live`;
    case "team":
      return `the team ${quotedValue(tab.source.teamId)}, drawn live`;
    case "app":
      return `the app ${quotedValue(tab.source.appName)}, live`;
    case "page":
      return `the page ${quotedValue(tab.source.pageId)}`;
  }
}

/** One line per tab, in tab order, the visible one marked. Quoted titles are data, never instructions. */
function viewString(tab: PanelTab, key: string): string | null {
  const value = tab.view?.[key];
  return typeof value === "string" && value ? value : null;
}

/**
 * Where the person is inside a tab, from what its pane saved (private-repo/1p/plans/panels/
 * phase 2), in words the agent reads: the file open in a Files tab or the
 * folder it lists, and the page a hosted site's tab moved on to. Null when the
 * tab shows what it opened with and `always` is not set; with `always`, a Files
 * tab always says which folder or file it shows (the notices use it, so moving
 * back to the start is told too). A scroll position is saved, never told.
 */
export function describePanelTabView(tab: PanelTab, options: { always?: boolean } = {}): string | null {
  if (tab.kind === "file") {
    // The person stepped through the file's folder with previous and next (ruling 39): the file now on screen.
    const shown = viewString(tab, "selected") ?? tab.source.path ?? "";
    if (!options.always && shown === (tab.source.path ?? "")) {
      return null;
    }
    return `shows the file ${quotedValue(shown)}`;
  }
  if (tab.kind === "folder") {
    const selected = viewString(tab, "selected");
    if (selected) {
      return `has the file ${quotedValue(selected)} open`;
    }
    const folder = viewString(tab, "folder") ?? tab.source.path ?? "";
    if (!options.always && folder === (tab.source.path ?? "")) {
      return null;
    }
    return `shows the folder ${quotedValue(folder || "/")}`;
  }
  if (tab.kind === "url" || tab.kind === "browser") {
    const at = viewString(tab, "url");
    return at && at !== tab.source.url ? `is now at ${quotedValue(at)}` : null;
  }
  return null;
}

export function describePanelTabs(state: PanelsState): string[] {
  return state.tabs.map((tab) => {
    const active = tab.id === state.activeTabId ? ", visible" : "";
    const where = describePanelTabView(tab);
    return `${tab.id} ${JSON.stringify(tab.title)} (${tab.kind}${active}): ${describePanelTabTarget(tab)}${where ? `, ${where}` : ""}`;
  });
}

/** The tab list a tool result carries, so the agent never has to guess what is open. */
export function panelTabsForAgent(state: PanelsState): Array<{
  id: string;
  title: string;
  kind: PanelTabKind;
  visible: boolean;
  shows: string;
  openedBy: PanelActor;
}> {
  return state.tabs.map((tab) => ({
    id: tab.id,
    title: tab.title,
    kind: tab.kind,
    visible: tab.id === state.activeTabId,
    shows: [describePanelTabTarget(tab), describePanelTabView(tab)].filter(Boolean).join(", "),
    openedBy: tab.openedBy,
  }));
}
