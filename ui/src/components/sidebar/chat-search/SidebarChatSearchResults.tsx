import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { SEARCH_QUERY_SETTLE_MS } from "@/components/shell/useShellSearch";
import { chatRowButtonClassName, chatRowClassName } from "@/components/sidebar/recent-chats/ChatRow";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useSearch } from "@/gateway/jobsApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import {
  SIDEBAR_SEARCH_HIT_LIMIT,
  sidebarChatSearchFilter,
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
}

/**
 * The chat search's results, in the chat list's place under the field (Frank, 2026-11-15): the /search page's
 * search through the same `useSearch`, one row per chat, at most fifteen, scoped as the list is. Each row is drawn
 * as the list draws a chat, with the chat row's own classes, its title alone (Frank, 2026-11-16: "just show them
 * like we show normal chats (title only)"). The query waits
 * for typing to pause (SEARCH_QUERY_SETTLE_MS, the /search box's pause) and useSearch's sequence drops an answer
 * that a newer query overtook. While a search runs the last rows stay; with none yet, "Searching…" shows only after
 * LOADER_DELAY_MS, so a quick answer never flashes it.
 */
export function SidebarChatSearchResults({ query, scope, scopeReady, activeKey, knownTitle, onOpen }: SidebarChatSearchResultsProps) {
  const { results, loading, error } = useSearch({
    query: scopeReady ? query : "",
    filter: sidebarChatSearchFilter(scope.agentId),
    limit: SIDEBAR_SEARCH_HIT_LIMIT,
    projectId: scope.projectId,
    debounceMs: SEARCH_QUERY_SETTLE_MS,
  });
  const rows = useMemo(() => (results ? sidebarChatSearchRows(results.hits) : []), [results]);
  const waiting = (loading || !scopeReady) && rows.length === 0;
  const showLoader = useDelayedTrue(waiting, LOADER_DELAY_MS);
  const empty = !loading && !error && results !== null && rows.length === 0;

  const status = error
    ? error
    : rows.length > 0
      ? `${rows.length} ${rows.length === 1 ? "chat" : "chats"}`
      : empty
        ? "No results"
        : showLoader
          ? "Searching…"
          : "";

  return (
    <section data-sidebar-chat-search-results aria-label="Chat search results" className="px-2 pt-1">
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
    </section>
  );
}
