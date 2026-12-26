import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Check, ChevronDown, Loader2, Search } from "lucide-react";

import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { useIsMobile } from "@/hooks/use-mobile";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { cn } from "@/lib/utils";

/** One row of a paged picker. */
export interface PagedPickerItem {
  id: string;
  name: string;
  /** Optional second line rendered under `name` (for example agent name and activity). */
  subtitle?: string;
  /** Optional leading avatar or icon rendered beside the label. */
  avatar?: ReactNode;
}

/** One page from the server: the rows and the cursor for the next page (null at the end). */
export interface PagedPickerPage {
  items: PagedPickerItem[];
  nextCursor: string | null;
}

const MAX_AUTO_SKIP_PAGES = 5;

/**
 * The site's picker for a collection too large to hold in the browser: the
 * same nub-anchored popover, flush search box and rows as `ProjectPicker` and
 * `AgentPicker`, but the rows come a page at a time from the server, searched
 * on the server. Use `ProjectPicker` or `AgentPicker` for projects and agents;
 * use this for anything else that can run to thousands (workspaces, flows,
 * skills, chats, ...).
 */
export function PagedPicker({
  value,
  valueLabel,
  onChange,
  loadPage,
  label,
  placeholder = "Choose…",
  searchPlaceholder = "Search…",
  emptyText = "Nothing found",
  disabled = false,
  triggerClassName,
  trigger,
  clearOption,
  excludeIds,
  popoverAlign = "start",
}: {
  value?: string;
  /** Name of the chosen row, which may not be in the loaded pages. */
  valueLabel?: string;
  onChange: (id: string) => void;
  loadPage: (query: string, cursor: string | undefined) => Promise<PagedPickerPage>;
  /** Accessible name of the control and its list, e.g. "Existing workspace". */
  label: string;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  triggerClassName?: string;
  trigger?: ReactElement;
  /** A first row that clears the choice, e.g. "Bring it from the backup". */
  clearOption?: { value: string; label: string };
  /** Row ids already chosen elsewhere, hidden from the list. */
  excludeIds?: readonly string[];
  /** Desktop popover horizontal alignment relative to the trigger. */
  popoverAlign?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const triggerLabel = valueLabel ?? (clearOption && value === clearOption.value ? clearOption.label : value) ?? placeholder;

  const defaultTrigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label={`${label}: ${triggerLabel}`}
      className={cn(
        "group flex h-11 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 text-left text-xs transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 sm:h-8",
        triggerClassName,
      )}
    >
      <span className={cn("min-w-0 flex-1 truncate", !value && "text-muted-foreground")}>{triggerLabel}</span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
    </button>
  );

  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpen}
      trigger={trigger ?? defaultTrigger}
      title={label}
      titleHidden
      popover={{ align: popoverAlign, side: "bottom", arrow: true, collisionPadding: 8, className: "w-72 p-0" }}
    >
      {open ? (
        <PagedPickerPanel
          value={value}
          onChange={(id) => {
            onChange(id);
            setOpen(false);
          }}
          loadPage={loadPage}
          label={label}
          searchPlaceholder={searchPlaceholder}
          emptyText={emptyText}
          clearOption={clearOption}
          excludeIds={excludeIds}
        />
      ) : null}
    </ResponsivePopover>
  );
}

function PagedPickerPanel({
  value,
  onChange,
  loadPage,
  label,
  searchPlaceholder,
  emptyText,
  clearOption,
  excludeIds,
}: {
  value?: string;
  onChange: (id: string) => void;
  loadPage: (query: string, cursor: string | undefined) => Promise<PagedPickerPage>;
  label: string;
  searchPlaceholder: string;
  emptyText: string;
  clearOption?: { value: string; label: string };
  excludeIds?: readonly string[];
}) {
  const isMobile = useIsMobile();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadRef = useRef(loadPage);
  loadRef.current = loadPage;
  const epoch = useRef(0);
  const autoSkippedRef = useRef(0);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<PagedPickerItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const excludedSet = useMemo(() => new Set(excludeIds ?? []), [excludeIds]);
  const visibleItems = useMemo(
    () => (excludedSet.size === 0 ? items : items.filter((item) => !excludedSet.has(item.id))),
    [items, excludedSet],
  );
  const hasRichRows = useMemo(
    () => visibleItems.some((item) => item.avatar !== undefined || item.subtitle !== undefined),
    [visibleItems],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (isMobile) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [isMobile]);

  useEffect(() => {
    const mine = ++epoch.current;
    autoSkippedRef.current = 0;
    setLoading(true);
    setError(null);
    loadRef.current(query, undefined).then(
      (page) => {
        if (epoch.current !== mine) return;
        setItems(page.items);
        setCursor(page.nextCursor);
        setLoading(false);
      },
      (caught: unknown) => {
        if (epoch.current !== mine) return;
        setError(caught instanceof Error ? caught.message : "Could not load the list.");
        setLoading(false);
      },
    );
  }, [query]);

  const loadMore = useCallback(() => {
    if (!cursor || loading) return;
    const mine = epoch.current;
    setLoading(true);
    loadRef.current(query, cursor).then(
      (page) => {
        if (epoch.current !== mine) return;
        setItems((current) => {
          const seen = new Set(current.map((item) => item.id));
          return [...current, ...page.items.filter((item) => !seen.has(item.id))];
        });
        setCursor(page.nextCursor);
        setLoading(false);
      },
      () => {
        if (epoch.current === mine) setLoading(false);
      },
    );
  }, [cursor, loading, query]);

  // If every row on the loaded page was excluded, advance automatically up to a small cap.
  useEffect(() => {
    if (!loading && !error && visibleItems.length === 0 && cursor && autoSkippedRef.current < MAX_AUTO_SKIP_PAGES) {
      autoSkippedRef.current += 1;
      loadMore();
    }
  }, [loading, error, visibleItems.length, cursor, loadMore]);

  useInfiniteSentinel(sentinelRef, listRef, loadMore, Boolean(cursor) && !loading);

  const renderPlainRow = (id: string, name: string) => {
    const selected = id === value;
    return (
      <button
        key={id}
        type="button"
        role="option"
        aria-selected={selected}
        onClick={() => onChange(id)}
        className="flex min-h-11 w-full items-center gap-2 px-2.5 py-1.5 text-left text-[13px] font-medium text-foreground transition-colors hover:bg-accent sm:min-h-9"
      >
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {selected ? <Check className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" /> : null}
      </button>
    );
  };

  const renderItemRow = (item: PagedPickerItem) => {
    if (!hasRichRows) {
      return renderPlainRow(item.id, item.name);
    }
    const selected = item.id === value;
    return (
      <button
        key={item.id}
        type="button"
        role="option"
        aria-selected={selected}
        onClick={() => onChange(item.id)}
        className="flex min-h-11 w-full items-center gap-2.5 rounded-[9px] px-2 py-1 text-left tracking-normal transition-colors hover:bg-accent"
      >
        {item.avatar ? <span className="shrink-0">{item.avatar}</span> : null}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{item.name}</span>
          {item.subtitle ? <span className="block truncate text-xs text-muted-foreground">{item.subtitle}</span> : null}
        </span>
        {selected ? <Check className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" /> : null}
      </button>
    );
  };

  return (
    <div className={isMobile ? "flex min-h-0 flex-1 flex-col bg-popover" : "w-72 max-w-[calc(100vw-1rem)] overflow-hidden rounded-[14px] bg-popover"}>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation();
          }}
          placeholder={searchPlaceholder}
          aria-label={`Search: ${label}`}
          className="w-full bg-transparent py-2.5 pl-9 pr-3 text-sm tracking-normal text-foreground outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div
        ref={listRef}
        role="listbox"
        aria-label={label}
        className={cn("overflow-y-auto", hasRichRows ? "p-1.5" : "py-1", isMobile ? "min-h-0 flex-1" : "max-h-72")}
      >
        {clearOption ? renderPlainRow(clearOption.value, clearOption.label) : null}
        {visibleItems.map(renderItemRow)}
        {error ? <div role="alert" className="px-3 py-4 text-center text-xs text-destructive">{error}</div> : null}
        {!loading && !error && visibleItems.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-muted-foreground">{emptyText}</div>
        ) : null}
        {cursor || loading ? (
          <div ref={sentinelRef} className="flex justify-center py-2 text-muted-foreground">
            {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
