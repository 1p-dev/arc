import { AlertCircle, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { EngramQueueItem } from "@/gateway/engramCoordinatorApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { formatEngramQueueReason, formatEngramRelative } from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import {
  ENGRAM_ACTION_BUTTON_CLASS,
  ENGRAM_META_CLASS,
  ENGRAM_NAME_LINK_CLASS,
  ENGRAM_ROW_CLASS,
} from "./engram-classes";
import { EngramRowsSkeleton, EngramSection, EngramStateBadge, RunsCount } from "./EngramPrimitives";

/** When a run starts, or how its health checks stand once it has. */
function timing(item: EngramQueueItem, now = Date.now()): string {
  if (item.status === "queued") {
    return item.notBeforeAt > now
      ? `Can start ${formatEngramRelative(item.notBeforeAt, now)}`
      : "Starts when a slot frees";
  }
  if (item.healthCheckDeadline !== null) return `Health reply due ${formatEngramRelative(item.healthCheckDeadline, now)}`;
  if (item.nextHealthCheckAt !== null) return `Next health check ${formatEngramRelative(item.nextHealthCheckAt, now)}`;
  return `Started ${formatEngramRelative(item.startedAt, now)}`;
}

function filesWaiting(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "file" : "files"} to sort`;
}

/**
 * What is sleeping and what waits to: one row per run, the running ones
 * first, each with why it was queued, how much it has to sort and when it
 * starts or is next checked; a waiting run can be cancelled.
 */
export function EngramCurrentWork({
  items,
  loading,
  error,
  titles,
  busy,
  onCancel,
  onRetry,
}: {
  items: EngramQueueItem[];
  loading: boolean;
  error: string | null;
  /** Memory Space titles by slug, so a run is named as its space is. */
  titles: Map<string, string>;
  busy: string | null;
  onCancel: (item: EngramQueueItem) => void;
  onRetry: () => void;
}) {
  const showSkeleton = useDelayedTrue(loading, LOADER_DELAY_MS);

  let body: ReactNode;
  if (error) {
    body = (
      <EmptyState
        icon={AlertCircle}
        title="Could not read the current work"
        description={error}
        action={
          <Button type="button" size="sm" variant="outline" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={onRetry}>
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
            Try again
          </Button>
        }
      />
    );
  } else if (loading) {
    body = showSkeleton ? <EngramRowsSkeleton rows={2} label="Loading the current work" /> : null;
  } else if (items.length === 0) {
    body = (
      <EmptyState
        icon={ShieldCheck}
        title="Nothing is sleeping or waiting"
        description="Engram queues a Memory Space when enough files wait in its inbox or enough time has passed."
      />
    );
  } else {
    body = (
      <div className={SECTION_LIST_CLASS}>
        {items.map((item) => (
          <article
            key={item.id}
            data-engram-queue-item={item.id}
            className={cn(
              ENGRAM_ROW_CLASS,
              "grid gap-3 [content-visibility:auto] [contain-intrinsic-size:76px] sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center",
            )}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Link to={`/manage/memories/${encodeURIComponent(item.slug)}`} className={ENGRAM_NAME_LINK_CLASS}>
                  {titles.get(item.slug) ?? item.slug}
                </Link>
                <EngramStateBadge status={item.status} />
              </div>
              <p className={ENGRAM_META_CLASS}>
                <span>{formatEngramQueueReason(item.reason)}</span>
                <span className="tabular-nums">{filesWaiting(item.pendingSnapshot.length)}</span>
                <span>{timing(item)}</span>
              </p>
            </div>
            {item.status === "queued" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={cn(ENGRAM_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}
                onClick={() => onCancel(item)}
                disabled={busy === item.id}
                aria-label={`Cancel the waiting run for ${titles.get(item.slug) ?? item.slug}`}
              >
                <X aria-hidden="true" className="h-4 w-4" />
                Cancel
              </Button>
            ) : null}
          </article>
        ))}
      </div>
    );
  }

  return (
    <EngramSection
      title="Current work"
      description="Sleep runs in progress and waiting to start. A free slot starts the next one at once."
      count={loading || error ? undefined : <RunsCount total={items.length} />}
    >
      {body}
    </EngramSection>
  );
}
