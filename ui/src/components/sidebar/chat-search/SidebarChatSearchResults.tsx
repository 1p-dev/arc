import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { SEARCH_QUERY_SETTLE_MS } from "@/components/shell/useShellSearch";
import { SIDEBAR_PANEL_ROW_HOVER, SIDEBAR_PANEL_TONE } from "@/components/sidebar/panel-tone";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useSearch } from "@/gateway/jobsApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import { cn } from "@/lib/utils";
import {
  SIDEBAR_SEARCH_HIT_LIMIT,
  sidebarChatSearchFilter,
  sidebarChatSearchRows,
  type HighlightPart,
  type SidebarChatSearchScope,
} from "./chat-search-results";

/** The rows' look: the agent switcher's list rows on the same recessed panel, grown to two lines for a snippet. */
const ROW = "flex w-full min-h-[30px] flex-col justify-center rounded-[9px] px-[9px] py-1 text-left transition-colors [@media(pointer:coarse)]:min-h-[44px]";

function Snippet({ parts }: { parts: HighlightPart[] }) {
  return (
    <span data-sidebar-chat-search-snippet className="block truncate text-xs leading-4 text-muted-foreground">
      {parts.map((part, index) => part.match
        ? <span key={index} className="font-medium text-sidebar-foreground">{part.text}</span>
        : part.text)}
    </span>
  );
}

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
 * search through the same `useSearch`, one row per chat, at most fifteen, scoped as the list is. The query waits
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
        <ul className={cn("rounded-[12px] p-1", SIDEBAR_PANEL_TONE)}>
          {rows.map((row) => {
            const active = row.sessionKey.toLowerCase() === activeKey;
            const title = knownTitle?.(row.sessionKey) ?? row.title;
            return (
              <li key={row.sessionKey}>
                <button
                  type="button"
                  data-sidebar-navigation-row
                  data-sidebar-chat-search-row
                  aria-current={active ? "page" : undefined}
                  title={title}
                  onPointerDown={(event) => preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument)}
                  onClick={(event) => onOpen(row.sessionKey, event.currentTarget)}
                  className={cn(
                    ROW,
                    active ? "bg-sidebar-primary text-sidebar-primary-foreground" : cn("text-sidebar-foreground", SIDEBAR_PANEL_ROW_HOVER),
                  )}
                >
                  <span className={cn("block w-full truncate text-sm", active ? "font-medium" : "font-normal")}>{title}</span>
                  {row.snippet ? <Snippet parts={row.snippet} /> : null}
                </button>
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
