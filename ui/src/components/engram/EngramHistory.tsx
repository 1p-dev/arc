import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";

import {
  listEngramRuns,
  type EngramCoordinatorSnapshot,
  type EngramRun,
  type EngramRunDailySummary,
  type EngramRunTerminalStatus,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  EngramSection,
  EngramStateBadge,
  RunsCount,
} from "./EngramPrimitives";
import { formatEngramDuration, formatEngramTime } from "@/lib/engram-format";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";

const PAGE_SIZE = 40;
const DAILY_PREVIEW_SIZE = 14;
type LoadMode = "replace" | "append" | "refresh";

const TERMINAL_STATUSES: readonly EngramRunTerminalStatus[] = [
  "completed",
  "partial",
  "faulted",
  "failed",
  "timed_out",
  "cancelled",
];

const TERMINAL_STATUS_LABELS: Record<EngramRunTerminalStatus, string> = {
  completed: "completed",
  partial: "partial",
  faulted: "faulted",
  failed: "failed",
  timed_out: "health reply missed",
  cancelled: "cancelled",
};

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

function sessionPath(sessionKey: string): string | null {
  const parts = sessionKey.split(":").filter(Boolean);
  return parts[0] === "agent" && parts.length >= 3
    ? `/chat/${parts.map(encodeURIComponent).join("/")}`
    : null;
}

function formatMilliseconds(value: number): string {
  const seconds = Math.max(0, Math.round(value / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return remainingSeconds === 0 ? `${minutes}m` : `${minutes}m ${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours}h` : `${hours}h ${remainingMinutes}m`;
}

function terminalStatusSummary(summary: EngramRunDailySummary): string {
  const parts = TERMINAL_STATUSES.flatMap((status) => {
    const count = summary.terminalStatusCounts[status];
    return count > 0 ? [`${count} ${TERMINAL_STATUS_LABELS[status]}`] : [];
  });
  return parts.length > 0 ? parts.join(" · ") : "No terminal results";
}

function DailyRunHistory({ items }: { items: EngramRunDailySummary[] }) {
  const [showAll, setShowAll] = useState(false);
  if (items.length === 0) return null;
  const visible = showAll ? items : items.slice(0, DAILY_PREVIEW_SIZE);

  return (
    <section aria-labelledby="engram-daily-history-heading" className="border-b border-border">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-4 py-2.5">
        <div>
          <h3 id="engram-daily-history-heading" className="text-xs font-semibold text-foreground">
            Daily activity
          </h3>
          <p className="mt-0.5 text-[10px] text-muted-foreground">
            Inbox progress and run cost for this Memory Space, by UTC day.
          </p>
        </div>
        {items.length > DAILY_PREVIEW_SIZE ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 text-xs"
            onClick={() => setShowAll((current) => !current)}
          >
            {showAll ? `Show latest ${DAILY_PREVIEW_SIZE}` : `Show all ${items.length} days`}
          </Button>
        ) : null}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-xs">
          <thead className="border-y border-border bg-muted/30 text-muted-foreground">
            <tr>
              <th className="px-4 py-2 font-medium">UTC date</th>
              <th className="px-3 py-2 font-medium">Runs</th>
              <th className="px-3 py-2 font-medium">Inbox cleared / admitted</th>
              <th className="px-3 py-2 font-medium">Duration</th>
              <th className="px-4 py-2 font-medium">Results</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {visible.map((summary) => (
              <tr key={summary.date} className="text-muted-foreground">
                <td className="px-4 py-2 font-medium text-foreground">
                  <time dateTime={summary.date}>{summary.date}</time>
                </td>
                <td className="px-3 py-2 tabular-nums">{summary.runs}</td>
                <td className="px-3 py-2 tabular-nums">
                  {summary.inboxItemsCleared} / {summary.inboxItemsAdmitted}
                </td>
                <td className="px-3 py-2 tabular-nums">
                  Avg {formatMilliseconds(summary.averageDurationMs)} · Max {formatMilliseconds(summary.maxDurationMs)}
                </td>
                <td className="px-4 py-2">{terminalStatusSummary(summary)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function DetailBlock({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
      </h4>
      {children}
    </section>
  );
}

function ExactItemList({ label, items }: { label: string; items: string[] | null }) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] font-medium text-muted-foreground">{label}</p>
      {items === null ? (
        <p className="mt-0.5 text-xs text-muted-foreground">Not recorded</p>
      ) : items.length === 0 ? (
        <p className="mt-0.5 text-xs text-muted-foreground">None</p>
      ) : (
        <ul className="mt-1 divide-y divide-border/70 text-xs text-foreground">
          {items.map((item, index) => (
            <li key={`${item}:${index}`} className="break-all py-1 font-mono text-[10px]">
              {item}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function cleanupState(run: EngramRun): { before: string; after: string; result: string } {
  return {
    before: run.cleanupPendingBefore ? "Required" : "Not required",
    after:
      run.cleanupPendingAfter === null
        ? "Not recorded"
        : run.cleanupPendingAfter
          ? "Still pending"
          : "Cleared",
    result:
      run.cleanupCompleted === null
        ? run.cleanupPendingBefore
          ? "Not recorded"
          : "Not requested"
        : run.cleanupCompleted
          ? "Completed"
          : "Incomplete",
  };
}

function RunDetails({ run, id }: { run: EngramRun; id: string }) {
  const cleanup = cleanupState(run);
  const hasStructuredFault =
    run.failureScope !== null ||
    run.failurePermanence !== null ||
    run.failureCategory !== null ||
    run.failureCode !== null;

  return (
    <div id={id} className="grid gap-4 lg:grid-cols-2">
      <div className="min-w-0 space-y-4">
        <DetailBlock label="Inbox">
          <div className="grid gap-3 sm:grid-cols-3">
            <ExactItemList label="Admitted" items={run.inboxItemsAdmitted} />
            <ExactItemList label="Cleared" items={run.inboxItemsCleared} />
            <ExactItemList label="Remaining" items={run.inboxItemsRemaining} />
          </div>
        </DetailBlock>
        <DetailBlock label="Organise once">
          <div className="grid gap-3 sm:grid-cols-2">
            <ExactItemList label="Admitted" items={run.organizeOnceItemsAdmitted} />
            <ExactItemList label="Cleared" items={run.organizeOnceItemsCleared} />
          </div>
        </DetailBlock>
      </div>
      <div className="min-w-0 space-y-4">
        <DetailBlock label="Cleanup">
          <dl className="grid grid-cols-[minmax(0,110px)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Before run</dt>
            <dd className="text-foreground">{cleanup.before}</dd>
            <dt className="text-muted-foreground">After run</dt>
            <dd className="text-foreground">{cleanup.after}</dd>
            <dt className="text-muted-foreground">Result</dt>
            <dd className="text-foreground">{cleanup.result}</dd>
          </dl>
        </DetailBlock>
        <DetailBlock label="Structured fault">
          {hasStructuredFault ? (
            <dl className="grid grid-cols-[minmax(0,110px)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
              <dt className="text-muted-foreground">Scope</dt>
              <dd className="break-words text-foreground">{run.failureScope ?? "Not recorded"}</dd>
              <dt className="text-muted-foreground">Permanence</dt>
              <dd className="break-words text-foreground">{run.failurePermanence ?? "Not recorded"}</dd>
              <dt className="text-muted-foreground">Category</dt>
              <dd className="break-words text-foreground">{run.failureCategory ?? "Not recorded"}</dd>
              <dt className="text-muted-foreground">Code</dt>
              <dd className="break-all font-mono text-[10px] text-foreground">
                {run.failureCode ?? "Not recorded"}
              </dd>
            </dl>
          ) : (
            <p className="text-xs text-muted-foreground">No structured fault recorded.</p>
          )}
        </DetailBlock>
      </div>
    </div>
  );
}

function RunHistoryList({
  slug,
  onTotalChange,
}: {
  slug: string | null;
  /** The section header's count: the run total once it is known, null while it loads or after it fails. */
  onTotalChange: (total: number | null) => void;
}) {
  const gateway = useGateway();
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
    return <div className="px-4 py-10 text-center text-xs text-muted-foreground">Loading run history…</div>;
  }
  if (error && items.length === 0) {
    return (
      <div role="alert" className="px-4 py-8 text-center">
        <p className="text-xs text-destructive">{error}</p>
        <Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => load(0, "replace")}>Try again</Button>
      </div>
    );
  }
  if (items.length === 0) {
    return <div className="px-4 py-10 text-center text-xs text-muted-foreground">No Engram runs match this Memory Space.</div>;
  }

  return (
    <>
      {error ? (
        <Notice role="alert" tone="danger" accent className="mx-4 my-3">
          <NoticeText>
            Run history could not be updated: {error}
          </NoticeText>
          <NoticeEnd>
            <Button type="button" size="sm" variant="outline" onClick={() => load(0, "refresh")}>Try again</Button>
          </NoticeEnd>
        </Notice>
      ) : null}
      {slug ? (
        daily.length > 0 ? (
          <DailyRunHistory items={daily} />
        ) : (
          <div className="border-b border-border bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
            No daily activity has been recorded for this Memory Space yet.
          </div>
        )
      ) : (
        <div className="border-b border-border bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
          Choose one Memory Space to compare daily inbox progress, duration and outcomes.
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[980px] text-left">
          <thead className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
            <tr>
              <th className="w-10 px-2 py-2 font-medium">
                <span className="sr-only">Details</span>
              </th>
              <th className="px-4 py-2 font-medium">Memory Space</th>
              <th className="px-3 py-2 font-medium">Result</th>
              <th className="px-3 py-2 font-medium">Started</th>
              <th className="px-3 py-2 font-medium">Duration</th>
              <th className="px-3 py-2 font-medium">Pending work</th>
              <th className="px-3 py-2 font-medium">Trigger</th>
              <th className="px-4 py-2 text-right font-medium">Chat</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((run) => {
              const chatPath = sessionPath(run.sessionKey);
              const expanded = expandedRunIds.has(run.id);
              const detailsId = `engram-run-details-${encodeURIComponent(run.id)}`;
              return (
                <Fragment key={run.id}>
                  <tr className={`align-top text-sm [content-visibility:auto] [contain-intrinsic-size:64px] ${expanded ? "bg-muted/20" : ""}`}>
                    <td className="px-2 py-2.5">
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8"
                        aria-label={`${expanded ? "Hide" : "Show"} details for ${run.slug}`}
                        aria-expanded={expanded}
                        aria-controls={detailsId}
                        onClick={() => toggleRunDetails(run.id)}
                      >
                        {expanded ? (
                          <ChevronDown aria-hidden className="h-4 w-4" />
                        ) : (
                          <ChevronRight aria-hidden className="h-4 w-4" />
                        )}
                      </Button>
                    </td>
                    <td className="px-4 py-3">
                      <Link
                        to={`/manage/memories/${encodeURIComponent(run.slug)}`}
                        className="max-w-md break-words font-medium text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {run.slug}
                      </Link>
                      {run.error ? <p className="mt-1 max-w-md break-words text-xs text-destructive">{run.error}</p> : null}
                    </td>
                    <td className="px-3 py-3"><EngramStateBadge status={run.status} /></td>
                    <td className="px-3 py-3 text-xs text-muted-foreground" title={formatEngramTime(run.startedAt)}>
                      {formatEngramTime(run.startedAt)}
                    </td>
                    <td className="px-3 py-3 text-xs tabular-nums text-muted-foreground">
                      {run.durationMs === null
                        ? formatEngramDuration(run.startedAt, run.finishedAt)
                        : formatMilliseconds(run.durationMs)}
                    </td>
                    <td className="px-3 py-3 text-xs tabular-nums text-muted-foreground">
                      {run.pendingBefore} → {run.pendingAfter ?? "…"}
                    </td>
                    <td className="px-3 py-3 text-xs capitalize text-muted-foreground">{run.triggerKind} · {run.reason}</td>
                    <td className="px-4 py-3 text-right">
                      {chatPath ? (
                        <Button asChild type="button" size="sm" variant="ghost">
                          <Link to={chatPath}>Open <ExternalLink aria-hidden className="ml-1 h-3.5 w-3.5" /></Link>
                        </Button>
                      ) : <span className="text-xs text-muted-foreground">Unavailable</span>}
                    </td>
                  </tr>
                  {expanded ? (
                    <tr className="bg-muted/10">
                      <td colSpan={8} className="px-4 py-4">
                        <RunDetails run={run} id={detailsId} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <div ref={sentinel} className="flex min-h-14 items-center justify-center border-t border-border px-4 py-3">
        {hasMore ? (
          <Button type="button" size="sm" variant="ghost" onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : `Load more (${items.length} of ${total})`}
          </Button>
        ) : <span className="text-xs text-muted-foreground">{total} run{total === 1 ? "" : "s"}</span>}
      </div>
    </>
  );
}

export function EngramHistory({ snapshot }: { snapshot: EngramCoordinatorSnapshot }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedSlug = searchParams.get("space") ?? "all";
  const slug = requestedSlug;
  const selectedSpaceIsOutsideSnapshot = slug !== "all" &&
    !snapshot.memorySpaces.items.some((space) => space.slug === slug);
  const [refreshKey, setRefreshKey] = useState(0);
  const [runTotal, setRunTotal] = useState<number | null>(null);

  const setSlug = (next: string) => {
    const updated = new URLSearchParams(searchParams);
    if (next === "all") updated.delete("space");
    else updated.set("space", next);
    setSearchParams(updated, { replace: true });
  };

  return (
    <div className="space-y-5">
      <EngramSection
        title="Sleep run history"
        description="Verified outcomes from the durable coordinator record. Failed and partial runs keep their exact recorded reason."
        count={runTotal === null ? undefined : <RunsCount total={runTotal} />}
        action={
          <div className="flex items-end gap-2">
            <div className="grid gap-1">
              <Label htmlFor="engram-history-space" className="text-[10px] text-muted-foreground">Memory Space</Label>
              <Select value={slug} onValueChange={setSlug}>
                <SelectTrigger id="engram-history-space" className="h-8 w-48 text-xs">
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
            </div>
            <Button type="button" variant="ghost" size="icon" className="h-10 w-10 sm:h-8 sm:w-8" aria-label="Refresh run history" onClick={() => setRefreshKey((value) => value + 1)}>
              <RefreshCw aria-hidden className="h-3.5 w-3.5" />
            </Button>
          </div>
        }
      >
        <RunHistoryList key={`${slug}:${refreshKey}`} slug={slug === "all" ? null : slug} onTotalChange={setRunTotal} />
      </EngramSection>
    </div>
  );
}
