import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertCircle, History, RefreshCw, SearchX } from "lucide-react";
import { useSearchParams } from "react-router-dom";

import {
  listEngramRuns,
  type EngramCoordinatorSnapshot,
  type EngramRun,
  type EngramRunDailySummary,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { cn } from "@/lib/utils";
import { ENGRAM_ACTION_BUTTON_CLASS, ENGRAM_FIELD_CLASS } from "./engram-classes";
import { EngramDailyActivity } from "./EngramDailyActivity";
import { EngramRowsSkeleton, EngramSection, RunsCount } from "./EngramPrimitives";
import { EngramRunRow } from "./EngramRunRow";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";

const PAGE_SIZE = 40;
type LoadMode = "replace" | "append" | "refresh";

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function appendUniqueRuns(current: EngramRun[], incoming: EngramRun[]): EngramRun[] {
  const seen = new Set(current.map((run) => run.id));
  return [...current, ...incoming.filter((run) => !seen.has(run.id))];
}

function refreshFirstPage(
  current: EngramRun[],
  incoming: EngramRun[],
  total: number,
): EngramRun[] {
  const incomingIds = new Set(incoming.map((run) => run.id));
  const preserved = current.filter((run) => !incomingIds.has(run.id));
  return [...incoming, ...preserved].slice(0, total);
}

function RunHistoryList({
  slug,
  titles,
  refreshSignal,
  onTotalChange,
  onShowAll,
}: {
  slug: string | null;
  titles: Map<string, string>;
  /** The page header's Refresh: each change reads the first page again and keeps what is loaded. */
  refreshSignal: number;
  /** The section header's count: the run total once it is known, null while it loads or after it fails. */
  onTotalChange: (total: number | null) => void;
  onShowAll: () => void;
}) {
  const gateway = useGateway();
  const runsHeadingId = useId();
  const [items, setItems] = useState<EngramRun[]>([]);
  const [daily, setDaily] = useState<EngramRunDailySummary[]>([]);
  const [expandedRunIds, setExpandedRunIds] = useState<Set<string>>(() => new Set());
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const itemsRef = useRef<EngramRun[]>([]);
  const sentinel = useRef<HTMLDivElement>(null);
  const showSkeleton = useDelayedTrue(loading && items.length === 0, LOADER_DELAY_MS);

  const load = useCallback((offset: number, mode: LoadMode) => {
    const id = ++requestId.current;
    if (mode === "replace") setLoading(true);
    else if (mode === "append") setLoadingMore(true);
    void listEngramRuns(gateway, {
      limit: PAGE_SIZE,
      offset,
      ...(slug ? { slug } : {}),
    }).then(
      (page) => {
        if (id !== requestId.current) return;
        const current = itemsRef.current;
        const next = mode === "append"
          ? appendUniqueRuns(current, page.items)
          : mode === "refresh"
            ? refreshFirstPage(current, page.items, page.total)
            : page.items;
        itemsRef.current = next;
        setItems(next);
        setDaily(page.daily ?? []);
        setTotal(page.total);
        setHasMore(next.length < page.total);
        setError(null);
        setLoading(false);
        setLoadingMore(false);
      },
      (reason: unknown) => {
        if (id !== requestId.current) return;
        setError(errorMessage(reason));
        setLoading(false);
        setLoadingMore(false);
      },
    );
  }, [gateway, slug]);

  const totalKnown = !loading && !(error && items.length === 0);
  useEffect(() => {
    onTotalChange(totalKnown ? total : null);
  }, [onTotalChange, total, totalKnown]);
  useEffect(() => () => onTotalChange(null), [onTotalChange]);

  useEffect(() => {
    load(0, "replace");
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = gateway.on("engram.coordinator.updated", () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        load(0, "refresh");
      }, 300);
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [gateway, load]);

  const seenSignal = useRef(refreshSignal);
  useEffect(() => {
    if (seenSignal.current === refreshSignal) return;
    seenSignal.current = refreshSignal;
    load(0, "refresh");
  }, [load, refreshSignal]);

  const loadMore = useCallback(() => {
    if (!hasMore || loading || loadingMore) return;
    load(items.length, "append");
  }, [hasMore, items.length, load, loading, loadingMore]);

  const toggleRunDetails = useCallback((runId: string) => {
    setExpandedRunIds((current) => {
      const next = new Set(current);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }, []);

  useEffect(() => {
    const element = sentinel.current;
    if (!element || !hasMore || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { rootMargin: "400px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, loadMore]);

  useEffect(() => {
    if (!hasMore || !sentinel.current) return;
    const bounds = sentinel.current.getBoundingClientRect();
    if (bounds.top < window.innerHeight + 400) loadMore();
  }, [hasMore, items.length, loadMore]);

  if (loading && items.length === 0) {
    return showSkeleton ? <EngramRowsSkeleton rows={4} label="Loading the run history" /> : null;
  }
  if (error && items.length === 0) {
    return (
      <EmptyState
        icon={AlertCircle}
        title="Could not read the run history"
        description={error}
        action={
          <Button type="button" size="sm" variant="outline" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={() => load(0, "replace")}>
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
            Try again
          </Button>
        }
      />
    );
  }
  if (items.length === 0) {
    return slug ? (
      <EmptyState
        icon={SearchX}
        title={`No runs for ${titles.get(slug) ?? slug} yet`}
        description="Its runs show here once Engram has slept it."
        action={
          <Button type="button" size="sm" variant="outline" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={onShowAll}>
            Show every Memory Space
          </Button>
        }
      />
    ) : (
      <EmptyState
        icon={History}
        title="No sleep runs yet"
        description="Runs show here once Engram has slept a Memory Space."
      />
    );
  }

  const runList = (
    <div className={SECTION_LIST_CLASS}>
      {items.map((run) => (
        <EngramRunRow
          key={run.id}
          run={run}
          title={titles.get(run.slug) ?? null}
          expanded={expandedRunIds.has(run.id)}
          onToggle={() => toggleRunDetails(run.id)}
        />
      ))}
    </div>
  );

  return (
    <div className="space-y-8">
      {error ? (
        <Notice role="alert" tone="danger" accent>
          <NoticeText>
            Run history could not be updated: {error}
          </NoticeText>
          <NoticeEnd>
            <Button type="button" size="sm" variant="outline" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={() => load(0, "refresh")}>Try again</Button>
          </NoticeEnd>
        </Notice>
      ) : null}
      {slug ? (
        daily.length > 0 ? (
          <EngramDailyActivity items={daily} />
        ) : (
          <p className="text-sm text-muted-foreground">No daily activity has been recorded for this Memory Space yet.</p>
        )
      ) : null}
      {slug ? (
        <section aria-labelledby={runsHeadingId} className="space-y-3">
          <SubsectionHeader headingId={runsHeadingId} title="Runs" note={<RunsCount total={total} />} />
          {runList}
        </section>
      ) : runList}
      <div ref={sentinel} className={hasMore ? "flex min-h-11 items-center justify-center" : "hidden"}>
        {hasMore ? (
          <Button type="button" size="sm" variant="outline" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : `Load more (${items.length} of ${total})`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The History tab: every finished sleep run, newest first, narrowed to one
 * Memory Space by the filter under the header (kept in `?space=`), which also
 * shows that space's daily activity. `refreshSignal` is the page header's
 * Refresh: each press reads the first page again, keeping what is loaded.
 */
export function EngramHistory({
  snapshot,
  refreshSignal = 0,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refreshSignal?: number;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const slug = searchParams.get("space") ?? "all";
  const selectedSpaceIsOutsideSnapshot = slug !== "all" &&
    !snapshot.memorySpaces.items.some((space) => space.slug === slug);
  const [runTotal, setRunTotal] = useState<number | null>(null);
  const titles = useMemo(
    () => new Map(snapshot.memorySpaces.items.map((space) => [space.slug, space.title || space.slug])),
    [snapshot.memorySpaces.items],
  );

  const setSlug = (next: string) => {
    const updated = new URLSearchParams(searchParams);
    if (next === "all") updated.delete("space");
    else updated.set("space", next);
    setSearchParams(updated, { replace: true });
  };

  return (
    <EngramSection
      title="Sleep runs"
      description="Every run Engram has finished and how it ended. Open one to see exactly what it admitted, cleared and left."
      count={runTotal === null ? undefined : <RunsCount total={runTotal} />}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <Label htmlFor="engram-history-space" className="text-xs text-muted-foreground">Memory Space</Label>
        <Select value={slug} onValueChange={setSlug}>
          <SelectTrigger id="engram-history-space" className={cn(ENGRAM_FIELD_CLASS, "w-full sm:w-60")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Memory Spaces</SelectItem>
            {selectedSpaceIsOutsideSnapshot ? <SelectItem value={slug}>{slug}</SelectItem> : null}
            {snapshot.memorySpaces.items.map((space) => (
              <SelectItem key={space.slug} value={space.slug}>{space.title || space.slug}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {slug === "all" ? (
          <p className="text-xs text-muted-foreground">Choose one Memory Space to see its daily activity.</p>
        ) : null}
      </div>
      <div className="pt-2">
        <RunHistoryList
          key={slug}
          slug={slug === "all" ? null : slug}
          titles={titles}
          refreshSignal={refreshSignal}
          onTotalChange={setRunTotal}
          onShowAll={() => setSlug("all")}
        />
      </div>
    </EngramSection>
  );
}
