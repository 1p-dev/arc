/**
 * The status corner's chosen widgets (private-repo/1p/plans/ui-shell/, rulings 10 and 11,
 * B17 to B19, B31): the `shell.corner` ui.prefs key, instance-wide like chat
 * folders and the model-news mark, read through uiPrefsCache the way
 * useChatFolders reads its keys.
 *
 * The value is `{ items: [...] }` of widget keys (B18), coerced on every read:
 * anything that is not an object holding an array means the defaults, keys
 * no registered widget owns and duplicates are dropped, and an empty array is
 * a real choice ("nothing but the chevron"). A deleted key (null) means the
 * defaults again. Coercion asks the live registry (listCornerWidgets), so a
 * widget an agent registered before the layout was read survives it; one
 * registered later is picked up on the next read.
 *
 * First paint comes from a localStorage mirror (`aa:shellCorner`, B19) so the
 * corner does not flash the defaults before the server answers; the mirror is
 * written on every change and on every server answer. Writes are optimistic
 * (patchCachedUiPrefs, then ui.prefs.set with this tab's sourceId) and the
 * tab ignores its own echo on ui.prefs.updated; another tab's or device's
 * change is adopted as it arrives. A reconnect forces a fresh read.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useUsageData } from "@/gateway/jobsApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { invalidateUiPrefsCache, loadUiPrefs, patchCachedUiPrefs } from "@/gateway/uiPrefsCache";
import {
  DEFAULT_ITEMS,
  isCornerWidgetKey,
  listCornerWidgets,
  subscribeCornerWidgets,
  type CornerWidget,
} from "./corner-items";

export const SHELL_CORNER_PREFS_KEY = "shell.corner";
export const SHELL_CORNER_STORAGE_KEY = "aa:shellCorner";

/**
 * Full status corner routes: the new-chat page, chat sessions, the Dashboard and its tabs, and the whole Inbox
 * (`/inbox`, History, Waiting on others, open entries). Other pages show no status figures and no search button.
 */
export function isFullCornerRoute(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/chat" ||
    pathname.startsWith("/chat/") ||
    pathname === "/dashboard" ||
    pathname.startsWith("/dashboard/") ||
    pathname === "/inbox" ||
    pathname.startsWith("/inbox/")
  );
}

/** Per-tab id sent with every write, so the tab can tell its own echo apart. */
const UI_PREFS_SOURCE_ID = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
})();

export interface ShellCornerModel {
  /** The chosen widget keys in their stored order. */
  items: string[];
  enabled: (key: string) => boolean;
  toggle: (key: string) => void;
  reset: () => void;
  /** True once the server has answered (or failed) at least once. */
  ready: boolean;
}

/** The registry as React state: re-renders the corner when a widget is registered or removed. */
export function useCornerWidgets(): readonly CornerWidget[] {
  return useSyncExternalStore(subscribeCornerWidgets, listCornerWidgets, listCornerWidgets);
}

export function defaultShellCornerItems(): string[] {
  return [...DEFAULT_ITEMS];
}

/** The stored value, never trusted: defaults for a bad shape, bad entries dropped. */
export function coerceShellCornerItems(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultShellCornerItems();
  const items = (value as { items?: unknown }).items;
  if (!Array.isArray(items)) return defaultShellCornerItems();
  const next: string[] = [];
  for (const item of items) {
    if (isCornerWidgetKey(item) && !next.includes(item)) next.push(item);
  }
  return next;
}

export function readShellCornerMirror(): string[] | null {
  try {
    const raw = localStorage.getItem(SHELL_CORNER_STORAGE_KEY);
    if (!raw) return null;
    return coerceShellCornerItems(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeShellCornerMirror(items: readonly string[]): void {
  try {
    localStorage.setItem(SHELL_CORNER_STORAGE_KEY, JSON.stringify({ items }));
  } catch {
    /* storage refused: the server copy still holds */
  }
}

/** Adds a key at its registry position among the items already chosen. */
function insertInRegistryOrder(items: readonly string[], key: string): string[] {
  const order = listCornerWidgets().map((widget) => widget.key);
  const rank = (item: string) => order.indexOf(item);
  const index = items.findIndex((item) => rank(item) > rank(key));
  return index === -1 ? [...items, key] : [...items.slice(0, index), key, ...items.slice(index)];
}

export function useShellCorner(): ShellCornerModel {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [items, setItems] = useState<string[]>(() => readShellCornerMirror() ?? defaultShellCornerItems());
  const [ready, setReady] = useState(false);
  // Bumped on every local edit and adopted remote change, so a load that
  // started earlier cannot overwrite a newer state when it answers.
  const generationRef = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const previousStatusRef = useRef<string | null>(null);

  // Another tab, device or agent wrote the key: adopt it. The tab's own write
  // comes back with its sourceId and is already applied.
  useEffect(() => gateway.on("ui.prefs.updated", (raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const event = raw as { prefs?: unknown; sourceId?: unknown };
    const prefs = event.prefs;
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return;
    patchCachedUiPrefs(gateway, prefs as Record<string, unknown>);
    if (event.sourceId === UI_PREFS_SOURCE_ID) return;
    if (!(SHELL_CORNER_PREFS_KEY in prefs)) return;
    const remote = (prefs as Record<string, unknown>)[SHELL_CORNER_PREFS_KEY];
    const next = remote === null || remote === undefined ? defaultShellCornerItems() : coerceShellCornerItems(remote);
    generationRef.current += 1;
    setItems(next);
    writeShellCornerMirror(next);
  }), [gateway]);

  // The authoritative copy once connected; forced again after a reconnect,
  // when a broadcast may have been missed.
  useEffect(() => {
    const previous = previousStatusRef.current;
    previousStatusRef.current = status;
    if (status !== "connected") return;
    const reconnected = previous !== null && previous !== "connected";
    if (reconnected) invalidateUiPrefsCache(gateway);
    const generation = generationRef.current;
    let cancelled = false;
    loadUiPrefs(gateway, { force: reconnected })
      .then((prefs) => {
        if (cancelled) return;
        setReady(true);
        if (generationRef.current !== generation) return;
        const remote = prefs[SHELL_CORNER_PREFS_KEY];
        const next = remote === undefined ? defaultShellCornerItems() : coerceShellCornerItems(remote);
        setItems(next);
        writeShellCornerMirror(next);
      })
      .catch(() => {
        if (!cancelled) setReady(true);
      });
    return () => { cancelled = true; };
  }, [gateway, status]);

  // The single write path: local state and mirror first, then the optimistic
  // cache patch and the request, which may fail without touching the UI.
  const persist = useCallback((next: string[]) => {
    generationRef.current += 1;
    setItems(next);
    writeShellCornerMirror(next);
    const value = { items: next };
    patchCachedUiPrefs(gateway, { [SHELL_CORNER_PREFS_KEY]: value });
    try {
      void gateway.request("ui.prefs.set", {
        prefs: { [SHELL_CORNER_PREFS_KEY]: value },
        sourceId: UI_PREFS_SOURCE_ID,
      }).catch(() => {});
    } catch { /* offline: local only until the next load */ }
  }, [gateway]);

  const enabled = useCallback((key: string) => items.includes(key), [items]);
  const toggle = useCallback((key: string) => {
    const current = itemsRef.current;
    persist(current.includes(key) ? current.filter((item) => item !== key) : insertInRegistryOrder(current, key));
  }, [persist]);
  const reset = useCallback(() => persist(defaultShellCornerItems()), [persist]);

  return { items, enabled, toggle, reset, ready };
}

/** The token figure is a day total from indexed rollups; a minute is plenty. */
const TOKENS_POLL_MS = 60_000;

/** YYYY-MM-DD in the operator's own clock, the form usage.summary takes. */
function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * Today's instance token total, the token widget's figure: usage.summary for today only, in the operator's own date,
 * through useUsageData (the hook Admin > Usage reads), fetched and polled only while `enabled`. Null until it answers.
 * The desktop corner and the phone's bell sheet read it alike.
 */
export function useTokensToday(enabled: boolean): number | null {
  const today = localDateKey(new Date());
  const { data, refetch } = useUsageData(today, today, enabled);
  useVisiblePolling(refetch, enabled, TOKENS_POLL_MS);
  return data?.totals.totalTokens ?? null;
}
