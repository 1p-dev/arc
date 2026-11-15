import type { ReactNode } from "react";
import { AlertCircle, Network, RefreshCw, SearchX } from "lucide-react";

import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { FoldRuntimeHealth, FoldRuntimeItem, FoldRuntimeUsage } from "@/gateway/foldApi";
import { FOLD_ACTION_BUTTON_CLASS } from "./fold-page-classes";
import { FoldIndexRow } from "./FoldIndexRow";
import { foldGroupMemoryCount, indexCount, type FoldRuntimeGroup } from "./fold-groups";

function groupHeadingId(key: string): string {
  return `fold-group-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * What Fold Community indexes: every index Player One can reach, grouped by
 * the project it belongs to, each group's rows on one surface. The header's
 * filter narrows the rows; the count says how many of how many show.
 */
export function FoldIndexesSection({
  items,
  groups,
  visibleCount,
  query,
  refreshError,
  refreshing,
  healthById,
  usageById,
  rangeLabel,
  highlightedRuntimeId,
  busyRuntimeId,
  onPause,
  onResume,
  onRetry,
}: {
  items: FoldRuntimeItem[];
  groups: FoldRuntimeGroup[];
  visibleCount: number;
  query: string;
  refreshError: boolean;
  refreshing: boolean;
  healthById: Map<string, FoldRuntimeHealth>;
  usageById: Map<string, FoldRuntimeUsage>;
  rangeLabel: string;
  highlightedRuntimeId: string | null;
  busyRuntimeId: string | null;
  onPause: (item: FoldRuntimeItem) => void;
  onResume: (item: FoldRuntimeItem) => void;
  onRetry: () => void;
}) {
  const count =
    items.length === 0 ? undefined : query ? (
      <SectionCount value={visibleCount} total={items.length} label="indexes" />
    ) : (
      <SectionCount value={items.length} label={items.length === 1 ? "index" : "indexes"} />
    );

  let body: ReactNode;
  if (items.length === 0 && refreshError) {
    body = (
      <EmptyState
        icon={AlertCircle}
        title="Could not read the indexes"
        description="Fold Community did not answer. Try again in a moment."
        action={
          <Button type="button" size="sm" variant="outline" className={FOLD_ACTION_BUTTON_CLASS} disabled={refreshing} onClick={onRetry}>
            <RefreshCw className={refreshing ? "h-4 w-4 animate-spin" : "h-4 w-4"} aria-hidden="true" />
            Try again
          </Button>
        }
      />
    );
  } else if (items.length === 0) {
    body = (
      <EmptyState
        icon={Network}
        title="Nothing indexed yet"
        description="Memory Spaces, workspaces and sources show here once Fold Community indexes them."
      />
    );
  } else if (groups.length === 0) {
    body = (
      <EmptyState
        icon={SearchX}
        title={`No indexes match “${query}”`}
        description="Try a project, Memory Space or workspace name."
      />
    );
  } else {
    body = (
      <div className="space-y-8">
        {groups.map((group) => (
          <section key={group.key} aria-labelledby={groupHeadingId(group.key)} className="space-y-3">
            <SubsectionHeader
              headingId={groupHeadingId(group.key)}
              title={group.name}
              note={`${indexCount(group.items.length)} · ${foldGroupMemoryCount(group, healthById).toLocaleString()} memories`}
            />
            <div className={SECTION_LIST_CLASS}>
              {group.items.map((item) => (
                <FoldIndexRow
                  key={item.runtime_id}
                  item={item}
                  health={healthById.get(item.runtime_id)}
                  usage={usageById.get(item.runtime_id)}
                  rangeLabel={rangeLabel}
                  highlighted={item.runtime_id === highlightedRuntimeId}
                  busy={busyRuntimeId === item.runtime_id}
                  onPause={() => onPause(item)}
                  onResume={() => onResume(item)}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    );
  }

  return (
    <section aria-labelledby="fold-indexes-heading" data-fold-indexes className="space-y-5">
      <SectionHeader
        headingId="fold-indexes-heading"
        title="Indexes"
        count={count}
        testId="fold-indexes-header"
        description="What Fold Community keeps searchable for your agents: each index is a Memory Space, a workspace or a connected source, grouped by the project it belongs to."
      />
      {body}
    </section>
  );
}
