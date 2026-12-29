import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { usePanelsOpen } from "@/lib/panels-open-store";
import { headerSearchGroup, isHeaderFilterablePath } from "./header-search-pages";

/**
 * The shell's search rules (private-repo/1p/plans/ui-shell/, B6 and B7), mounted once in
 * AppShellLayout so the ones that span pages keep running whichever page is
 * up. Since B6 there is no one shell input any more; there are three
 * surfaces, each drawn where it belongs:
 *
 * - the launcher pill on the new-chat page only (ShellSearch), which opens
 *   /search;
 * - /search's own input in the page (SearchQueryInput), bound to `?q=` by
 *   useSearchQuery below;
 * - the live-filter pages' input in the page header row (PageFilterInput),
 *   bound to HeaderSearchContext, for every route in HEADER_SEARCH_PAGES.
 *
 * What stays here: the clear-on-leave for the filter context, Ctrl K, and the
 * `?q=` binding for the phone bar's inline /search input while that bar
 * lasts.
 */
export interface ShellSearchModel {
  /**
   * The launcher pill shows on the new-chat page only (B6), and not while tabs are open beside the chat, where the
   * column is narrow and the band is the tabs' (operator, 2026-10-27). Ctrl K still opens /search there.
   */
  showPill: boolean;
  /**
   * The pill has its room there (ShellSearch measures it). Where it hasn't, the corner's search button stands in: the
   * two read this one value, so a page never has both or neither.
   */
  pillFits: boolean;
  setPillFits: (fits: boolean) => void;
  /** `?q=` (see useSearchQuery); the phone bar's inline /search input renders it. */
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** The launcher rule: /search?scope=sessions from a chat route, /search elsewhere. */
  openSearch: () => void;
  isOnSearch: boolean;
}

/** The pill's words, the mock's: it opens the whole search, not one scope. */
export const SHELL_SEARCH_LAUNCHER_LABEL = "Search everything…";

/**
 * Marks the one control Ctrl K focuses: the launcher pill on the new-chat
 * page, /search's own input there. Wherever none is on screen the key opens
 * /search instead (B7).
 */
export const SHELL_SEARCH_TARGET_ATTR = "data-shell-search-target";

const SEARCH_SCOPE_PLACEHOLDERS: Record<string, string> = {
  agents: "Search agents...",
  jobs: "Search jobs...",
  sessions: "Search chats...",
  messages: "Search messages...",
  files: "Search files...",
};

export function isChatRoute(pathname: string): boolean {
  return pathname === "/" || pathname.startsWith("/chat/");
}

/** Where the sidebar's search icon (and Ctrl K with no target on screen) takes the operator. */
export function searchLauncherTarget(pathname: string): string {
  return isChatRoute(pathname) ? "/search?scope=sessions" : "/search";
}

/** /search's placeholder: the scope's own words, "Search everything..." without one. */
export function searchScopePlaceholder(scope: string): string {
  return SEARCH_SCOPE_PLACEHOLDERS[scope] ?? "Search everything...";
}

export function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}

/** The hint the pill shows: the platform's own modifier, as every command palette does. */
export function shellSearchShortcutLabel(): string {
  return isApplePlatform() ? "⌘K" : "Ctrl K";
}

/** Ctrl K (Cmd K on Apple platforms), with no other modifier held. */
export function isSearchShortcut(event: KeyboardEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false;
  if (event.metaKey && event.ctrlKey) return false;
  return event.key.toLowerCase() === "k";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * The pill is in the DOM below lg (its layer is display: none) and focus() on
 * a hidden control does nothing, so the shortcut falls back to opening /search
 * there. checkVisibility is missing in jsdom, where everything counts as shown.
 */
function isShown(element: HTMLElement): boolean {
  const probe = element as HTMLElement & { checkVisibility?: () => boolean };
  return typeof probe.checkVisibility === "function" ? probe.checkVisibility() : true;
}

function shownSearchTarget(): HTMLElement | null {
  for (const element of document.querySelectorAll<HTMLElement>(`[${SHELL_SEARCH_TARGET_ATTR}]`)) {
    if (isShown(element)) return element;
  }
  return null;
}

/** How long after the last keystroke the query reaches `?q=`, and with it the page's search. */
export const SEARCH_QUERY_SETTLE_MS = 250;

/**
 * The `?q=` binding /search's input wears. The box keeps its own copy, so
 * typing never waits on the page: the query reaches the URL with
 * `replace: true` (the key deleted when empty, so Back does not step through
 * keystrokes) only once typing has paused for SEARCH_QUERY_SETTLE_MS, or at
 * once on `commit` (Enter). The page reads its query from the URL, so it
 * re-renders and searches once per pause rather than once per key: written on
 * every key, the whole results page re-rendered under each one and the
 * operator could not type (Frank, 2026-11-15).
 *
 * The copy follows the URL when the URL changes under it (Back, a deep link,
 * the other copy of this hook), at render time rather than one painted frame
 * late in an effect, and that drops a write still waiting. The URL catching
 * up with this hook's own write leaves the copy alone, since the operator may
 * already have typed past it.
 */
export function useSearchQuery(): {
  value: string;
  onChange: (value: string) => void;
  commit: () => void;
  placeholder: string;
} {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlValue = searchParams.get("q") ?? "";
  const [value, setValue] = useState(urlValue);
  const [seen, setSeen] = useState({ url: urlValue, written: urlValue });
  if (seen.url !== urlValue) {
    setSeen({ url: urlValue, written: seen.written });
    if (urlValue !== seen.written) setValue(urlValue);
  }

  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; next: string } | null>(null);
  const write = useCallback((next: string) => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    setSeen((current) => ({ ...current, written: next }));
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next) params.set("q", next); else params.delete("q");
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  // The URL moved to something this hook did not write: a write still
  // waiting would undo it.
  useEffect(() => {
    if (urlValue !== seen.written && pending.current) {
      clearTimeout(pending.current.timer);
      pending.current = null;
    }
  }, [urlValue, seen.written]);
  useEffect(() => () => {
    if (pending.current) clearTimeout(pending.current.timer);
  }, []);

  const onChange = useCallback((next: string) => {
    setValue(next);
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = { next, timer: setTimeout(() => write(next), SEARCH_QUERY_SETTLE_MS) };
  }, [write]);

  const commit = useCallback(() => {
    if (pending.current) write(pending.current.next);
  }, [write]);

  return { value, onChange, commit, placeholder: searchScopePlaceholder(searchParams.get("scope") ?? "") };
}

export function useShellSearch(): ShellSearchModel {
  const location = useLocation();
  const navigate = useNavigate();
  const path = location.pathname;
  const isOnSearch = path === "/search";
  const setContextQuery = useHeaderSearch().setQuery;
  const query = useSearchQuery();
  const panelsOpen = usePanelsOpen();
  const [pillFits, setPillFits] = useState(true);

  // Clear the shared filter on leaving a filterable page for a page outside
  // its group. Switching tabs within one list is not leaving it, so the query
  // stays; arriving on a filterable page from elsewhere clears nothing.
  const prevPathRef = useRef(path);
  useEffect(() => {
    const prevPath = prevPathRef.current;
    prevPathRef.current = path;
    const wasFilterable = isHeaderFilterablePath(prevPath);
    if (wasFilterable && headerSearchGroup(prevPath) !== headerSearchGroup(path)) {
      setContextQuery("");
    }
  }, [path, setContextQuery]);

  const openSearch = useCallback(() => {
    navigate(searchLauncherTarget(path));
  }, [navigate, path]);

  // Ctrl K / Cmd K (B7): focus the search target when one is on screen (the
  // pill on the new-chat page, /search's input, selected so typing replaces
  // the query), otherwise open /search by the launcher rule. Another editable
  // element keeps the key for itself, and a handler that already claimed it
  // is left alone.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isSearchShortcut(event)) return;
      const target = shownSearchTarget();
      if (isEditableTarget(event.target) && event.target !== target) return;
      event.preventDefault();
      if (target) {
        target.focus();
        if (target instanceof HTMLInputElement) target.select();
        return;
      }
      // On /search with its input not on screen, a second navigation there
      // would only drop the query.
      if (!isOnSearch) openSearch();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOnSearch, openSearch]);

  return {
    showPill: path === "/" && !panelsOpen,
    pillFits,
    setPillFits,
    value: query.value,
    onChange: query.onChange,
    placeholder: query.placeholder,
    openSearch,
    isOnSearch,
  };
}
