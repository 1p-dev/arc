import { useCallback, useId, useRef, useState } from "react";
import { Search } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBackupApi, type EntityType, type ExportCandidate, type ExportScope } from "@/gateway/backupApi";
import {
  NOTHING_SELECTED,
  isPicked,
  pickedCount,
  selectAll,
  selectAllState,
  setPicked,
  togglePicked,
  type PickerSelection,
} from "./selection";
import { scopeKey } from "./ProjectScopePicker";
import { usePagedList, useDebouncedValue } from "./usePagedList";
import { VirtualRows } from "./VirtualRows";

const PAGE_SIZE = 100;
const ROW_HEIGHT = 36;

const numberFormat = new Intl.NumberFormat();

/**
 * Picks items of one type for an export: searchable, paged from
 * `backup.export.candidates`, virtualised, and "Select all" means every item
 * in scope, loaded or not. The selection is `{ mode: "all", except }` or
 * `{ mode: "some", ids }`, so ticking all of 5,000 chats sends `"all"`.
 */
export function CandidateList({
  type,
  scope,
  selection,
  onChange,
  emptyLabel,
  label,
}: {
  type: EntityType;
  scope: ExportScope;
  selection: PickerSelection;
  onChange: (next: PickerSelection) => void;
  emptyLabel?: string;
  /** What the rows are, for the list's accessible name, e.g. "Chats". */
  label: string;
}) {
  const api = useBackupApi();
  const searchId = useId();
  const [query, setQuery] = useState("");
  const settledQuery = useDebouncedValue(query.trim());
  const lastClicked = useRef<number | null>(null);

  const list = usePagedList<ExportCandidate>({
    key: `${type}|${scopeKey(scope)}|${settledQuery}`,
    fetchPage: (cursor) =>
      api.listCandidates({ type, scope, cursor, limit: PAGE_SIZE, ...(settledQuery ? { query: settledQuery } : {}) }),
    itemKey: (item) => item.id,
  });

  // The count beside Select all is the whole scope, never the search: select
  // all acts on everything in scope. While a search narrows the rows, the
  // header checkbox still reads the scope's selection.
  const [scopeTotal, setScopeTotal] = useState<{ key: string; total: number } | null>(null);
  const scopeTotalKey = `${type}|${scopeKey(scope)}`;
  if (!settledQuery && list.total !== null && (scopeTotal?.key !== scopeTotalKey || scopeTotal.total !== list.total)) {
    setScopeTotal({ key: scopeTotalKey, total: list.total });
  }
  const total = scopeTotal?.key === scopeTotalKey ? scopeTotal.total : null;

  const onRowClick = useCallback(
    (index: number, id: string, shiftKey: boolean) => {
      const from = lastClicked.current;
      lastClicked.current = index;
      if (shiftKey && from !== null && from !== index) {
        const [start, end] = from < index ? [from, index] : [index, from];
        const ids = list.items.slice(start, end + 1).map((item) => item.id);
        onChange(setPicked(selection, ids, !isPicked(selection, id)));
        return;
      }
      onChange(togglePicked(selection, id));
    },
    [list.items, onChange, selection],
  );

  const headerState = total === null ? false : selectAllState(selection, total);
  const picked = total === null ? null : pickedCount(selection, total);

  if (!list.loading && !settledQuery && list.total === 0) {
    return <div className="text-xs text-muted-foreground">{emptyLabel ?? "Nothing available."}</div>;
  }

  return (
    <div className="space-y-2">
      <div className="relative w-full sm:w-72">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <label htmlFor={searchId} className="sr-only">{`Search ${label.toLowerCase()}`}</label>
        <Input
          id={searchId}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search…"
          className="h-8 pl-8 text-xs"
        />
      </div>
      <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1">
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <Checkbox
            checked={headerState}
            disabled={total === null || total === 0}
            onCheckedChange={() => onChange(headerState === true ? NOTHING_SELECTED : selectAll())}
          />
          {total === null ? "Select all" : `Select all (${numberFormat.format(total)})`}
        </label>
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {picked === null || picked === 0
            ? null
            : picked === total
              ? `All ${numberFormat.format(picked)} selected`
              : `${numberFormat.format(picked)} of ${numberFormat.format(total ?? 0)} selected`}
        </span>
        {picked ? (
          <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => onChange(NOTHING_SELECTED)}>
            Clear selection
          </Button>
        ) : null}
      </div>
      {list.error ? (
        <div role="alert" className="text-xs text-destructive">{list.error}</div>
      ) : list.loading && list.items.length === 0 ? (
        <div className="text-xs text-muted-foreground">Loading…</div>
      ) : list.items.length === 0 ? (
        <div className="text-xs text-muted-foreground">No matches.</div>
      ) : (
        <VirtualRows
          items={list.items}
          total={list.total}
          rowHeight={ROW_HEIGHT}
          getKey={(item) => item.id}
          hasMore={list.hasMore}
          loadingMore={list.loadingMore}
          onLoadMore={list.loadMore}
          label={label}
          className="rounded-lg bg-card shadow-surface overflow-hidden"
          renderRow={(item, index) => (
            <label
              className="flex h-full cursor-pointer items-center gap-2 border-b border-border/60 px-3 text-sm hover:bg-sidebar-accent/40"
              onClick={(event) => {
                // The label forwards a click to its checkbox; take it here so
                // Shift can extend a range, and stop the forwarded one.
                event.preventDefault();
                onRowClick(index, item.id, event.shiftKey);
              }}
            >
              <Checkbox
                checked={isPicked(selection, item.id)}
                onClick={(event) => event.stopPropagation()}
                onCheckedChange={() => onRowClick(index, item.id, false)}
              />
              <span className="truncate">{item.name}</span>
            </label>
          )}
        />
      )}
    </div>
  );
}
