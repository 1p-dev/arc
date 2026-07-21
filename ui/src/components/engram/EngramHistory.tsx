import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";

import {
  listEngramRuns,
  type EngramCoordinatorSnapshot,
  type EngramRun,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  EngramSection,
  EngramStateBadge,
} from "./EngramPrimitives";
import { formatEngramDuration, formatEngramTime } from "@/lib/engram-format";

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

function sessionPath(sessionKey: string): string | null {
  const parts = sessionKey.split(":").filter(Boolean);
  return parts[0] === "agent" && parts.length >= 3
    ? `/chat/${parts.map(encodeURIComponent).join("/")}`
    : null;
}

function RunHistoryList({ slug }: { slug: string | null }) {
  const gateway = useGateway();
  const [items, setItems] = useState<EngramRun[]>([]);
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
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-b border-destructive/20 bg-destructive/10 px-4 py-3">
          <p className="min-w-0 flex-1 break-words text-xs text-destructive">
            Run history could not be updated: {error}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={() => load(0, "refresh")}>Try again</Button>
        </div>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[940px] text-left">
          <thead className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
            <tr>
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
              return (
                <tr key={run.id} className="align-top text-sm [content-visibility:auto] [contain-intrinsic-size:64px]">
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
                    {formatEngramDuration(run.startedAt, run.finishedAt)}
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
        <RunHistoryList key={`${slug}:${refreshKey}`} slug={slug === "all" ? null : slug} />
      </EngramSection>
    </div>
  );
}
