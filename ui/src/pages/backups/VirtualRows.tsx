import { useRef, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Loader2 } from "lucide-react";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { cn } from "@/lib/utils";

/**
 * A paged list drawn with `@tanstack/react-virtual`: only the rows in view are
 * in the DOM, however many pages have loaded, and the sentinel under the last
 * row asks for the next page (`useInfiniteSentinel`), as the chat sidebar and
 * ProjectSkillsPanel do. Rows are a real list with their position in the whole
 * set (`aria-setsize` is the server's total, not what has loaded).
 */
export function VirtualRows<T>({
  items,
  total,
  rowHeight,
  getKey,
  renderRow,
  hasMore,
  loadingMore,
  onLoadMore,
  label,
  className,
  variableHeight = false,
}: {
  items: T[];
  total: number | null;
  rowHeight: number;
  getKey: (item: T) => string;
  renderRow: (item: T, index: number) => ReactNode;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  /** Accessible name of the list. */
  label: string;
  className?: string;
  /** Rows that grow (a row with pickers): measured after render; `rowHeight` is the estimate. */
  variableHeight?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    getItemKey: (index) => getKey(items[index]),
    overscan: 8,
  });
  useInfiniteSentinel(sentinelRef, scrollRef, onLoadMore, hasMore && !loadingMore);

  return (
    <div ref={scrollRef} className={cn("max-h-80 overflow-y-auto", className)}>
      <div role="list" aria-label={label} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((row) => (
          <div
            key={row.key}
            ref={variableHeight ? virtualizer.measureElement : undefined}
            data-index={row.index}
            role="listitem"
            aria-setsize={total ?? -1}
            aria-posinset={row.index + 1}
            className="absolute left-0 top-0 w-full"
            style={{ height: variableHeight ? undefined : rowHeight, transform: `translateY(${row.start}px)` }}
          >
            {renderRow(items[row.index], row.index)}
          </div>
        ))}
      </div>
      {hasMore ? (
        <div ref={sentinelRef} className="flex items-center justify-center gap-2 py-2 text-xs text-muted-foreground">
          {loadingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          {loadingMore ? "Loading more…" : null}
        </div>
      ) : null}
    </div>
  );
}
