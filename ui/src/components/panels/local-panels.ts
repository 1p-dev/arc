import { useCallback, useMemo, useSyncExternalStore } from "react";
import { EMPTY_PANELS, readPanelsState, type PanelsState, type PanelTab, type PanelTabView } from "./types";
import type { PanelOpenInput, PanelsApi } from "./usePanels";

/**
 * Tabs beside a page that has no chat (planning/panels ruling 35): the
 * Workspaces page, an agent's workspace, a memory space's files, a job's
 * workspace. They are the chat's tabs in every way the person sees (the same
 * host, band and file tab), but no agent is watching, so they live in this
 * browser only, one set per page (`scope`), under `easy:page-tabs:<scope>`.
 *
 * One copy per scope is shared by every mount, as `panels-store.ts` does for a
 * chat, so the explorer that opens a tab and the host that draws it agree.
 */

const STORAGE_PREFIX = "easy:page-tabs:";
/** A page keeps its last tabs; past this many the oldest goes, so a forgotten page never grows without end. */
const MAX_TABS = 12;

type Stored = PanelsState & { nextId: number };

type Entry = { state: Stored; listeners: Set<() => void> };

const entries = new Map<string, Entry>();

function storageKey(scope: string): string {
  return `${STORAGE_PREFIX}${scope}`;
}

function readStored(scope: string): Stored {
  try {
    const raw = window.localStorage.getItem(storageKey(scope));
    if (!raw) return { ...EMPTY_PANELS, nextId: 1 };
    const parsed = JSON.parse(raw) as { nextId?: unknown };
    const state = readPanelsState(parsed);
    if (!state) return { ...EMPTY_PANELS, nextId: 1 };
    const nextId = typeof parsed.nextId === "number" && parsed.nextId > 0 ? parsed.nextId : state.tabs.length + 1;
    return { ...state, nextId };
  } catch {
    return { ...EMPTY_PANELS, nextId: 1 };
  }
}

function entryFor(scope: string): Entry {
  let entry = entries.get(scope);
  if (!entry) {
    entry = { state: readStored(scope), listeners: new Set() };
    entries.set(scope, entry);
  }
  return entry;
}

function commit(scope: string, change: (state: Stored) => Stored): void {
  const entry = entryFor(scope);
  const next = change(entry.state);
  if (next === entry.state) return;
  entry.state = { ...next, rev: entry.state.rev + 1 };
  try {
    if (entry.state.tabs.length === 0) window.localStorage.removeItem(storageKey(scope));
    else window.localStorage.setItem(storageKey(scope), JSON.stringify(entry.state));
  } catch {
    // Storage unavailable (a private window): the tabs last until the page is left.
  }
  for (const listener of entry.listeners) listener();
}

export function resetLocalPanelsForTest(): void {
  entries.clear();
}

/** Two sources show the same thing: the same file, folder or page. Lines and other hints do not count. */
function sameSource(a: PanelTab["source"], b: PanelTab["source"]): boolean {
  return (a.workspaceId ?? null) === (b.workspaceId ?? null) && (a.path ?? null) === (b.path ?? null) && (a.url ?? null) === (b.url ?? null);
}

export function openLocalTab(scope: string, input: PanelOpenInput): void {
  commit(scope, (state) => {
    const existing = input.fresh ? undefined : state.tabs.find((t) => t.kind === input.kind && sameSource(t.source, input.source));
    if (existing) {
      // The same file again, perhaps at other lines (a search hit): the tab comes forward and takes the new source.
      const tabs = state.tabs.map((t) => (t.id === existing.id ? { ...t, source: input.source } : t));
      return { ...state, tabs, activeTabId: existing.id };
    }
    const tab: PanelTab = {
      id: `p${state.nextId}`,
      kind: input.kind,
      title: input.title,
      source: input.source,
      openedBy: "operator",
      openedAt: Date.now(),
    };
    const tabs = [...state.tabs, tab].slice(-MAX_TABS);
    return { ...state, tabs, activeTabId: tab.id, nextId: state.nextId + 1 };
  });
}

function focusLocalTab(scope: string, tabId: string): void {
  commit(scope, (state) => (state.activeTabId === tabId || !state.tabs.some((t) => t.id === tabId) ? state : { ...state, activeTabId: tabId }));
}

function closeLocalTab(scope: string, tabId: string): void {
  commit(scope, (state) => {
    const index = state.tabs.findIndex((t) => t.id === tabId);
    if (index < 0) return state;
    const tabs = state.tabs.filter((t) => t.id !== tabId);
    // The neighbour a chat's tabs pick too (runtime/src/panels/state.ts closePanelTab).
    const activeTabId = state.activeTabId === tabId ? (tabs[Math.max(0, index - 1)]?.id ?? null) : state.activeTabId;
    return { ...state, tabs, activeTabId };
  });
}

function retargetLocalTab(scope: string, tabId: string, input: { title: string; source: PanelTab["source"] }): void {
  commit(scope, (state) => {
    if (!state.tabs.some((t) => t.id === tabId)) return state;
    // Another file in the same place: what the last one showed (its reading position) does not carry over.
    const tabs = state.tabs.map((t) => (t.id === tabId ? { ...t, title: input.title, source: input.source, view: undefined } : t));
    return { ...state, tabs };
  });
}

function saveLocalView(scope: string, tabId: string, patch: PanelTabView): void {
  commit(scope, (state) => {
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab) return state;
    const view: PanelTabView = { ...(tab.view ?? {}) };
    let changed = false;
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        if (key in view) {
          delete view[key];
          changed = true;
        }
      } else if (view[key] !== value) {
        view[key] = value;
        changed = true;
      }
    }
    if (!changed) return state;
    return { ...state, tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, view } : t)) };
  });
}

/**
 * A page's tabs, as the same `PanelsApi` a chat's tabs give the host. A null
 * scope (a page still finding out what it shows) has no tabs and actions that
 * do nothing. `onFileSaved` hears a save made in a tab, for whoever wants to
 * know (the side chat about that file).
 */
export function useLocalPanels(scope: string | null, onFileSaved?: (tabId: string, path: string) => void): PanelsApi {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!scope) return () => undefined;
      const entry = entryFor(scope);
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
    [scope],
  );
  const getSnapshot = useCallback((): PanelsState => (scope ? entryFor(scope).state : EMPTY_PANELS), [scope]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const open = useCallback(
    async (input: PanelOpenInput) => {
      if (!scope) return { ok: false, message: "Nothing to open the tab beside." };
      openLocalTab(scope, input);
      return { ok: true };
    },
    [scope],
  );
  const focus = useCallback(
    (tabId: string) => {
      if (scope) focusLocalTab(scope, tabId);
    },
    [scope],
  );
  const close = useCallback(
    (tabId: string) => {
      if (scope) closeLocalTab(scope, tabId);
    },
    [scope],
  );
  const saveView = useCallback(
    (tabId: string, view: PanelTabView) => {
      if (scope) saveLocalView(scope, tabId, view);
    },
    [scope],
  );
  const retarget = useCallback(
    (tabId: string, input: { title: string; source: PanelTab["source"] }) => {
      if (scope) retargetLocalTab(scope, tabId, input);
    },
    [scope],
  );
  const fileSaved = useCallback((tabId: string, path: string) => onFileSaved?.(tabId, path), [onFileSaved]);
  const activeTab = useMemo(() => state.tabs.find((t) => t.id === state.activeTabId) ?? null, [state]);

  return useMemo(
    () => ({ state, loaded: true, activeTab, open, focus, close, saveView, fileSaved, retarget }),
    [state, activeTab, open, focus, close, saveView, fileSaved, retarget],
  );
}
