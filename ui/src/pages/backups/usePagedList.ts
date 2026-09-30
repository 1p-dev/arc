import { useCallback, useEffect, useRef, useState } from "react";
import type { Page } from "@/gateway/backupApi";

export interface PagedList<T> {
  items: T[];
  /** Matching rows on the server, loaded or not; null before the first page. */
  total: number | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMore: () => void;
  reload: () => void;
}

/**
 * Cursor paging for the Backups lists: the first page on a change of `key`,
 * the next page on `loadMore` (wired to `useInfiniteSentinel`), never the whole
 * list. `key` names the inputs (type, scope, search, filter); when it changes
 * the list resets during render, so a new scope never paints the old rows.
 * `fetchPage` is read through a ref, so an inline function is fine.
 */
export function usePagedList<T>({
  key,
  fetchPage,
  itemKey,
  enabled = true,
}: {
  key: string;
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>;
  itemKey: (item: T) => string;
  enabled?: boolean;
}): PagedList<T> {
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const itemKeyRef = useRef(itemKey);
  itemKeyRef.current = itemKey;
  const epochRef = useRef(0);
  const loadingMoreRef = useRef(false);

  const [listKey, setListKey] = useState(key);
  const [items, setItems] = useState<T[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  if (listKey !== key) {
    setListKey(key);
    setItems([]);
    setTotal(null);
    setNextCursor(null);
    setLoading(enabled);
    setError(null);
  }

  useEffect(() => {
    if (!enabled) return;
    const epoch = ++epochRef.current;
    loadingMoreRef.current = false;
    setLoading(true);
    setLoadingMore(false);
    fetchRef
      .current(undefined)
      .then((page) => {
        if (epochRef.current !== epoch) return;
        setItems(page.items);
        setTotal(page.total);
        setNextCursor(page.nextCursor);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (epochRef.current !== epoch) return;
        setError(caught instanceof Error ? caught.message : "Could not load the list.");
      })
      .finally(() => {
        if (epochRef.current === epoch) setLoading(false);
      });
  }, [key, enabled, reloadTick]);

  const loadMore = useCallback(() => {
    if (!nextCursor || loadingMoreRef.current) return;
    const epoch = epochRef.current;
    const cursor = nextCursor;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    fetchRef
      .current(cursor)
      .then((page) => {
        if (epochRef.current !== epoch) return;
        setItems((current) => {
          const seen = new Set(current.map((item) => itemKeyRef.current(item)));
          return [...current, ...page.items.filter((item) => !seen.has(itemKeyRef.current(item)))];
        });
        setTotal(page.total);
        setNextCursor(page.nextCursor);
      })
      .catch((caught: unknown) => {
        if (epochRef.current !== epoch) return;
        setError(caught instanceof Error ? caught.message : "Could not load the list.");
      })
      .finally(() => {
        if (epochRef.current === epoch) {
          loadingMoreRef.current = false;
          setLoadingMore(false);
        }
      });
  }, [nextCursor]);

  const reload = useCallback(() => setReloadTick((tick) => tick + 1), []);

  return {
    items,
    total,
    hasMore: nextCursor !== null,
    loading,
    loadingMore,
    error,
    loadMore,
    reload,
  };
}

/** A search box's value, settled for `delayMs` before it reaches the server. */
export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}
