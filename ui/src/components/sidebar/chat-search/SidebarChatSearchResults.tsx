import { Search, TriangleAlert } from "lucide-react";
import { useMemo, type KeyboardEvent, type RefObject } from "react";
import { Link } from "react-router-dom";
import { SEARCH_QUERY_SETTLE_MS } from "@/components/shell/useShellSearch";
import { chatRowButtonClassName, chatRowClassName } from "@/components/sidebar/recent-chats/ChatRow";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useSearch } from "@/gateway/jobsApi";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import {
  SIDEBAR_SEARCH_HIT_LIMIT,
  sidebarChatSearchFilter,
  sidebarChatSearchPageHref,
  sidebarChatSearchRows,
  type SidebarChatSearchScope,
} from "./chat-search-results";


export interface SidebarChatSearchResultsProps {
  /** The field's text as typed; the search runs SEARCH_QUERY_SETTLE_MS after the last key. */
  query: string;
  scope: SidebarChatSearchScope;
  /** False until the sidebar's project and agent scope have resolved: nothing is asked meanwhile. */
  scopeReady: boolean;
  /** The open chat's key, lower-cased, as the chat list compares it. */
  activeKey: string | null | undefined;
  /** The title the chat list already shows for a chat it has loaded, which is fresher than the index's. */
  knownTitle?: (sessionKey: string) => string | undefined;
  /** Opens a chat as a press on its row in the list does. */
  onOpen: (sessionKey: string, target: HTMLElement) => void;
  /** "Open in search" was followed: the phone's drawer closes, as it does for a chat. */
  onNavigate?: () => void;
  /** The results, for the field's ArrowDown to step into them. */
  sectionRef?: RefObject<HTMLElement>;
  /** ArrowUp from the first item goes back to the field. */
  onLeaveTop?: () => void;
}

/** The items the arrow keys step through: each result, then "Open in search". */
export const SIDEBAR_SEARCH_STEP_ITEMS = "[data-sidebar-chat-search-row] button, [data-sidebar-chat-search-open]";

/** The quiet secondary row the chat list's "Search all chats" is, at its foot. */
const OPEN_IN_SEARCH_ROW = "flex min-h-[30px] w-full items-center gap-2 rounded-[9px] px-[9px] py-1.5 text-[12px] text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground [@media(pointer:coarse)]:min-h-[44px]";

/**
 * The chat search's results, in the chat list's place under the field (Frank, 2026-11-15): the /search page's
 * search through the same `useSearch`, one row per chat, at most fifteen, scoped as the list is. Each row is drawn
 * as the list draws a chat, with the chat row's own classes, its title alone (Frank, 2026-11-16: "just show them
 * like we show normal chats (title only)"). The query waits
 * for typing to pause (SEARCH_QUERY_SETTLE_MS, the /search box's pause) and useSearch's sequence drops an answer
 * that a newer query overtook. While a search runs the last rows stay; with none yet, "Searching…" shows only after
 * LOADER_DELAY_MS, so a quick answer never flashes it.
 */
export function SidebarChatSearchResults({ query, scope, scopeReady, activeKey, knownTitle, onOpen, onNavigate, sectionRef, onLeaveTop }: SidebarChatSearchResultsProps) {
  // The query settles SEARCH_QUERY_SETTLE_MS after the last key (the first key too: it starts from nothing), and
  // the search runs on it with no second wait, so `loading` starts when the request does.
  const settled = useDebouncedValue(scopeReady ? query.trim() : "", SEARCH_QUERY_SETTLE_MS, "");
  const { results, loading, error } = useSearch({
    query: settled,
    filter: sidebarChatSearchFilter(scope.agentId),
    limit: SIDEBAR_SEARCH_HIT_LIMIT,
    projectId: scope.projectId,
    debounceMs: 0,
  });
  // While a new search runs the last rows stay; an answer inside LOADER_DELAY_MS replaces them with no blank and
  // no status. Only once that long has passed with no answer do the rows go, and "Searching…" comes in their place
  // (Frank, 2026-11-16: "the blank should wait 300ms also"). An answer a newer query overtook is dropped by
  // useSearch's sequence.
  const slow = useDelayedTrue(loading, LOADER_DELAY_MS);
  const rows = useMemo(() => (results && !slow ? sidebarChatSearchRows(results.hits) : []), [results, slow]);
  const empty = !loading && !error && results !== null && rows.length === 0;
  const showLoader = slow;

  const status = error
    ? error
    : rows.length > 0
      ? `${rows.length} ${rows.length === 1 ? "chat" : "chats"}`
      : empty
        ? "No results"
        : showLoader
          ? "Searching…"
          : "";

  // The arrow keys step through the results and "Open in search" below them; ArrowUp from the first goes back to
  // the field. Tab reaches each as well.
  const step = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(SIDEBAR_SEARCH_STEP_ITEMS)];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    const next = at + (event.key === "ArrowDown" ? 1 : -1);
    if (next < 0) onLeaveTop?.();
    else items[next]?.focus();
  };
  // Under the results and under No results (Frank, 2026-11-16: "can we also add 'open in search' to below the
  // results"): the /search page's Chats tab with this query and agent. Following it leaves the sidebar's search as
  // it is, as opening a result does.
  const openInSearch = (
    <Link
      data-sidebar-chat-search-open
      to={sidebarChatSearchPageHref(query, scope.agentId)}
      onClick={() => onNavigate?.()}
      className={OPEN_IN_SEARCH_ROW}
    >
      <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>Open in search</span>
    </Link>
  );

  return (
    <section ref={sectionRef} data-sidebar-chat-search-results aria-label="Chat search results" className="px-2 pt-1" onKeyDown={step}>
      <span className="sr-only" role="status" aria-live="polite">{status}</span>
      {error ? (
        <Notice compact tone="warning">
          <TriangleAlert aria-hidden="true" />
          <NoticeText>{error}</NoticeText>
        </Notice>
      ) : rows.length > 0 ? (
        <ul>
          {rows.map((row) => {
            const active = row.sessionKey.toLowerCase() === activeKey;
            const title = knownTitle?.(row.sessionKey) ?? row.title;
            return (
              <li key={row.sessionKey}>
                <div
                  data-sidebar-navigation-row
                  data-sidebar-navigation-current={active ? "true" : undefined}
                  data-sidebar-chat-search-row
                  className={chatRowClassName({ selectionMode: false, selectionDisabled: false, isSelected: false, isActive: active, isParent: false, isDragged: false })}
                >
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    title={title}
                    onPointerDown={(event) => preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument)}
                    onClick={(event) => onOpen(row.sessionKey, event.currentTarget)}
                    className={chatRowButtonClassName({ selectionMode: false, selectionDisabled: false, isActive: active, isUnread: false })}
                  >
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : empty ? (
        <p className="px-[9px] py-1.5 text-sm text-muted-foreground">No results</p>
      ) : showLoader ? (
        <p className="px-[9px] py-1.5 text-sm text-muted-foreground">Searching…</p>
      ) : null}
      {rows.length > 0 || empty ? openInSearch : null}
    </section>
  );
}
