import type { ReactNode, RefObject } from "react";
import { AlertCircle, Loader2, LockKeyhole, Plus, RefreshCw, SearchX } from "lucide-react";

import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { VAULT_ITEM_KINDS, type VaultItemKind } from "@/gateway/vaultApi";
import { cn } from "@/lib/utils";
import { VAULT_BUTTON_CLASS, VAULT_KIND_LABELS, VaultRowsSkeleton, vaultErrorMessage } from "./vault-ui";

export type VaultKindFilter = "all" | VaultItemKind;

/**
 * The secure items: the section's header with its count and the type filter,
 * then the rows on one surface, or the state that stands in for them (a
 * skeleton after 300 ms, a failed read with Try again, an empty vault, or no
 * match for the filter).
 */
export function VaultItemsSection({
  rows,
  shown,
  matching,
  stored,
  query,
  kindFilter,
  onKindFilterChange,
  onClearFilters,
  onAdd,
  showSkeleton,
  pending,
  error,
  retrying,
  onRetry,
  loadingMore,
  sentinelRef,
}: {
  rows: ReactNode;
  /** Rows on the page. */
  shown: number;
  /** Items the filter matches, loaded or not. */
  matching: number;
  /** Every item in the vault. */
  stored: number;
  query: string;
  kindFilter: VaultKindFilter;
  onKindFilterChange: (value: VaultKindFilter) => void;
  onClearFilters: () => void;
  onAdd: () => void;
  showSkeleton: boolean;
  pending: boolean;
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
  loadingMore: boolean;
  sentinelRef: RefObject<HTMLDivElement>;
}) {
  const filtering = query !== "" || kindFilter !== "all";
  const count = pending || error
    ? undefined
    : filtering
      ? <SectionCount value={matching} total={stored} label="items" />
      : <SectionCount value={matching} label={matching === 1 ? "item" : "items"} />;

  let body: ReactNode;
  if (error) {
    body = (
      <EmptyState
        icon={AlertCircle}
        title="Couldn't read the items"
        description={vaultErrorMessage(error)}
        action={(
          <Button type="button" size="sm" variant="outline" className={VAULT_BUTTON_CLASS} disabled={retrying} onClick={onRetry}>
            <RefreshCw className={cn("h-3.5 w-3.5", retrying && "animate-spin")} aria-hidden="true" /> Try again
          </Button>
        )}
      />
    );
  } else if (pending) {
    body = showSkeleton ? <VaultRowsSkeleton label="Loading secure items" /> : null;
  } else if (shown === 0 && stored === 0 && !filtering) {
    body = (
      <EmptyState
        icon={LockKeyhole}
        title="Nothing stored yet"
        description="Add an API key, password, private key or secure note, and agents can use it without ever seeing it."
        action={(
          <Button type="button" size="sm" className={VAULT_BUTTON_CLASS} onClick={onAdd}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add secure item
          </Button>
        )}
      />
    );
  } else if (shown === 0) {
    body = (
      <EmptyState
        icon={SearchX}
        title={query ? `No items match “${query}”` : "No matching items"}
        description="Try another name, alias, tag or type."
        action={filtering ? (
          <Button type="button" size="sm" variant="outline" className={VAULT_BUTTON_CLASS} onClick={onClearFilters}>
            Clear filters
          </Button>
        ) : undefined}
      />
    );
  } else {
    body = (
      <div className={SECTION_LIST_CLASS} role="list" aria-label="Vault secure items">
        {rows}
        <div ref={sentinelRef} className="h-px" aria-hidden="true" />
        {loadingMore ? (
          <div className="flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Loading more…
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-labelledby="vault-items-heading" className="space-y-4">
      <SectionHeader
        headingId="vault-items-heading"
        testId="vault-items-header"
        title="Secure items"
        count={count}
        description="Agents find an item by its name, description, tags or aliases, and use it without seeing the value."
        actions={(
          <Select value={kindFilter} onValueChange={(value) => onKindFilterChange(value as VaultKindFilter)}>
            <SelectTrigger className="h-11 w-40 text-xs sm:h-8 sm:w-44" aria-label="Filter by type"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All types</SelectItem>
              {VAULT_ITEM_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{VAULT_KIND_LABELS[kind]}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
      />
      {body}
    </section>
  );
}
