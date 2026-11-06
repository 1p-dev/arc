import { sessionIndexGetPanelsColumns, sessionIndexSetPanels } from "../chat-catalog/session-index.js";
import { isPanelTabKind, parsePanelSource } from "./sources.js";
import { normalizePanelView } from "./state.js";
import {
  EMPTY_PANELS_STATE,
  PANEL_TABS_MAX,
  PANEL_TITLE_MAX,
  type PanelActor,
  type PanelsState,
  type PanelTab,
  type PanelTabKind,
} from "./types.js";

/**
 * A chat's tabs on its `session_index` row (the `panels` column), read and
 * written as whole JSON. The row travels with the chat (backup, export,
 * Trash), so the tabs do too.
 *
 * Reads are forgiving: a stored state is parsed tab by tab and a tab that is
 * not a valid tab is dropped, so an edited or imported row cannot put a shape
 * the browser does not expect on screen. A chat that never had tabs but still
 * carries the old pane's `currentPreview` reads as that preview, converted
 * into one tab (private-repo/1p/plans/panels/ B19); the next write stores it and clears the
 * old column.
 */

function clipTitle(raw: string): string {
  const one = raw.replace(/\s+/g, " ").trim() || "Preview";
  const chars = Array.from(one);
  return chars.length <= PANEL_TITLE_MAX ? one : `${chars.slice(0, PANEL_TITLE_MAX - 1).join("")}…`;
}

function parseTab(raw: unknown): PanelTab | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== "string" || !/^t\d{1,9}$/.test(t.id) || !isPanelTabKind(t.kind)) {
    return null;
  }
  if (typeof t.title !== "string" || !t.title.trim()) {
    return null;
  }
  const source = parsePanelSource(
    t.kind,
    t.source && typeof t.source === "object" ? (t.source as Record<string, unknown>) : {},
  );
  if (!source.ok) {
    return null;
  }
  // `url` tabs keep the probe's verdict, which the shape parser does not read back.
  let fullSource = source.source;
  if (t.kind === "url") {
    const blocked = (t.source as { blocked?: { reason?: unknown; header?: unknown } }).blocked;
    if (blocked && (blocked.reason === "x-frame-options" || blocked.reason === "csp-frame-ancestors")) {
      fullSource = {
        ...fullSource,
        blocked: {
          reason: blocked.reason,
          ...(typeof blocked.header === "string" ? { header: blocked.header.slice(0, 512) } : {}),
        },
      };
    }
  }
  const view = t.view === undefined ? null : normalizePanelView(t.view);
  const openedBy: PanelActor = t.openedBy === "operator" ? "operator" : "agent";
  return {
    id: t.id,
    kind: t.kind,
    title: clipTitle(t.title),
    source: fullSource,
    ...(view && view.ok ? { view: view.view } : {}),
    ...(typeof t.reloadAt === "number" && Number.isFinite(t.reloadAt) ? { reloadAt: t.reloadAt } : {}),
    openedBy,
    openedAt: typeof t.openedAt === "number" && Number.isFinite(t.openedAt) ? t.openedAt : 0,
  } as PanelTab;
}

export function parsePanelsState(json: string | null): PanelsState | null {
  if (!json) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const seen = new Set<string>();
  const tabs: PanelTab[] = [];
  for (const candidate of Array.isArray(r.tabs) ? r.tabs : []) {
    const tab = parseTab(candidate);
    if (tab && !seen.has(tab.id) && tabs.length < PANEL_TABS_MAX) {
      seen.add(tab.id);
      tabs.push(tab);
    }
  }
  const highest = tabs.reduce((max, tab) => Math.max(max, Number(tab.id.slice(1))), 0);
  const nextId =
    typeof r.nextId === "number" && Number.isInteger(r.nextId) && r.nextId > highest ? r.nextId : highest + 1;
  const activeTabId =
    typeof r.activeTabId === "string" && seen.has(r.activeTabId) ? r.activeTabId : (tabs[0]?.id ?? null);
  const rev = typeof r.rev === "number" && Number.isInteger(r.rev) && r.rev >= 0 ? r.rev : 0;
  return { v: 1, tabs, activeTabId, nextId, rev };
}

/** The old pane's saved preview as one tab, or null when it names nothing a tab can show. */
export function convertCurrentPreview(json: string | null, now: number): PanelsState | null {
  if (!json) {
    return null;
  }
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") {
    return null;
  }
  let kind: PanelTabKind;
  let title: string;
  let sourceInput: Record<string, unknown>;
  if (raw.kind === "forge") {
    kind = "forge";
    title = "Agent templates";
    sourceInput = typeof raw.templateId === "string" ? { templateId: raw.templateId } : {};
  } else if (typeof raw.path === "string" && raw.path) {
    kind = /(?:^|\/)FLOW\.md$|\.flow\.md$/.test(raw.path) ? "flow" : "file";
    title = raw.path.split("/").pop() ?? raw.path;
    sourceInput = { workspaceId: raw.workspaceId, path: raw.path };
  } else if (typeof raw.url === "string" && raw.url) {
    kind = "url";
    let host = raw.url;
    try {
      host = new URL(raw.url, "http://same-origin.invalid").host;
      host = host === "same-origin.invalid" ? "Preview" : host;
    } catch {
      host = "Preview";
    }
    title = host;
    sourceInput = { url: raw.url, ...(typeof raw.workspaceId === "string" ? { workspaceId: raw.workspaceId } : {}) };
  } else {
    return null;
  }
  const source = parsePanelSource(kind, sourceInput);
  if (!source.ok) {
    return null;
  }
  const tab = {
    id: "t1",
    kind,
    title: clipTitle(title),
    source: source.source,
    openedBy: "agent",
    openedAt: now,
  } as PanelTab;
  return { v: 1, tabs: [tab], activeTabId: "t1", nextId: 2, rev: 1 };
}

export type StoredPanels = { exists: boolean; state: PanelsState };

export function readPanels(sessionKey: string, now: number): StoredPanels {
  const columns = sessionIndexGetPanelsColumns(sessionKey);
  if (!columns.exists) {
    return { exists: false, state: EMPTY_PANELS_STATE };
  }
  const state =
    parsePanelsState(columns.panels) ??
    (columns.panels === null ? convertCurrentPreview(columns.currentPreview, now) : null) ??
    EMPTY_PANELS_STATE;
  return { exists: true, state };
}

export function writePanels(sessionKey: string, state: PanelsState): boolean {
  return sessionIndexSetPanels(sessionKey, JSON.stringify(state));
}
