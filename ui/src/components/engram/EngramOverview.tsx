import { Bot, Clock3, ListChecks, Play, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  cancelEngramQueueItem,
  listEngramQueue,
  triggerEngram,
  updateEngramCoordinatorSettings,
  type EngramCoordinatorSnapshot,
  type EngramQueueItem,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import {
  formatEngramMemoryFaultGuidance,
  formatEngramPauseDetail,
  formatEngramRelative,
  formatEngramTime,
  isEngramMemorySpacePaused,
  nextEngramPauseDeadline,
} from "@/lib/engram-format";
import { useRerenderAt } from "@/hooks/useRerenderAt";
import {
  EngramPausedBadge,
  EngramPauseBanner,
  EngramSection,
  EngramStateBadge,
  MemorySpacesCount,
  RunsCount,
} from "./EngramPrimitives";

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function Metric({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number;
  detail?: string;
}) {
  return (
    <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-sm">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{value}</p>
      {detail ? <p className="mt-1 text-[10px] text-muted-foreground">{detail}</p> : null}
    </div>
  );
}

function useCurrentEngramQueue(enabled: boolean) {
  const gateway = useGateway();
  const [items, setItems] = useState<EngramQueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  const refresh = useCallback(() => {
    if (!enabled) return;
    const id = ++requestId.current;
    void (async () => {
      const items: EngramQueueItem[] = [];
      let offset = 0;
      while (true) {
        const page = await listEngramQueue(gateway, { limit: 200, offset });
        items.push(...page.items);
        if (!page.hasMore || page.items.length === 0) break;
        offset += page.items.length;
      }
      return items;
    })().then(
      (items) => {
        if (id !== requestId.current) return;
        setItems(items);
        setError(null);
        setLoading(false);
      },
      (reason: unknown) => {
        if (id !== requestId.current) return;
        setError(message(reason));
        setLoading(false);
      },
    );
  }, [enabled, gateway]);

  useEffect(() => {
    refresh();
    if (!enabled) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = gateway.on("engram.coordinator.updated", () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        refresh();
      }, 200);
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [enabled, gateway, refresh]);

  return { items, loading, error, refresh };
}

export function EngramOverview({
  snapshot,
  refresh,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refresh: () => void;
}) {
  const gateway = useGateway();
  const queue = useCurrentEngramQueue(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [resumingLowCapacity, setResumingLowCapacity] = useState(false);

  const orderedQueue = useMemo(
    () =>
      [...queue.items].sort((left, right) => {
        const rank = { running: 0, launching: 1, queued: 2 } as const;
        return (
          rank[left.status] - rank[right.status] ||
          right.priority - left.priority ||
          left.queuedAt - right.queuedAt
        );
      }),
    [queue.items],
  );

  const handleRefresh = async () => {
    setRefreshing(true);
    refresh();
    queue.refresh();
    window.setTimeout(() => setRefreshing(false), 350);
  };

  const handleCancel = async (item: EngramQueueItem) => {
    setBusy(item.id);
    try {
      await cancelEngramQueueItem(gateway, item.id);
      toast.success(`Cancelled the queued run for ${item.slug}.`);
      queue.refresh();
      refresh();
    } catch (reason) {
      toast.error(`Could not cancel the run: ${message(reason)}`, { duration: Infinity });
    } finally {
      setBusy(null);
    }
  };

  const handleTrigger = async (slug: string) => {
    setBusy(slug);
    try {
      await triggerEngram(gateway, slug);
      toast.success(`Queued a sleep run for ${slug}.`);
      queue.refresh();
      refresh();
    } catch (reason) {
      toast.error(`Could not queue the run: ${message(reason)}`, { duration: Infinity });
    } finally {
      setBusy(null);
    }
  };

  const handleResumeDespiteLowCapacity = async () => {
    setResumingLowCapacity(true);
    try {
      await updateEngramCoordinatorSettings(gateway, { pauseOnLowCapacity: false });
      toast.success("Low-capacity pause switched off. Queued runs can start.");
      refresh();
    } catch (reason) {
      toast.error(`Could not resume Engram: ${message(reason)}`, { duration: Infinity });
    } finally {
      setResumingLowCapacity(false);
    }
  };

  const circuitDisabled = snapshot.settings.circuitDisabledAt !== null;
  const canQueue = snapshot.settings.enabled && !circuitDisabled;
  useRerenderAt(nextEngramPauseDeadline(snapshot.memorySpaces.items));
  const canOverrideLowCapacity =
    snapshot.pause.code === "low_capacity" && snapshot.settings.pauseOnLowCapacity;

  return (
    <div className="space-y-5">
      <EngramPauseBanner
        snapshot={snapshot}
        action={
          canOverrideLowCapacity ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 w-full sm:min-h-9 sm:w-auto"
                  disabled={resumingLowCapacity}
                >
                  {resumingLowCapacity ? "Resuming…" : "Resume anyway"}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Resume Engram despite low model capacity?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This switches off the low-capacity safeguard for every Memory Space. Queued
                    runs may start immediately, use model capacity reserved for other work and
                    increase provider costs. The safeguard stays off until you switch it back on
                    in Engram Settings.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep paused</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleResumeDespiteLowCapacity()}>
                    Resume anyway
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : undefined
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Metric
          label="Active runs"
          value={snapshot.activeCount}
          detail={
            snapshot.settings.probationAfterAt !== null
              ? `Probation limit 1 · configured ${snapshot.settings.maxConcurrent}`
              : `Configured limit ${snapshot.settings.maxConcurrent}; safety controls may lower it`
          }
        />
        <Metric label="Queued" value={snapshot.queuedCount} detail="Starts as slots become free" />
        <Metric
          label="Failure streak"
          value={snapshot.settings.consecutiveFailures}
          detail={
            snapshot.settings.consecutiveFailures === 0
              ? "No active safety streak"
              : "Seven locks the coordinator"
          }
        />
        <Metric
          label="Next scan"
          value={formatEngramRelative(snapshot.nextScanAt)}
          detail={
            snapshot.nextScanAt === null
              ? "Waiting for the coordinator"
              : formatEngramTime(snapshot.nextScanAt)
          }
        />
      </div>

      <EngramSection
        title="Current work"
        description="Active and queued Memory Space sleep runs. A free slot starts the next eligible item immediately."
        count={queue.loading || queue.error ? undefined : <RunsCount total={orderedQueue.length} />}
        action={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
          >
            <RefreshCw
              aria-hidden
              className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? "animate-spin motion-reduce:animate-none" : ""}`}
            />
            Refresh
          </Button>
        }
      >
        {queue.error ? (
          <div role="alert" className="px-4 py-6 text-center text-xs text-destructive">
            {queue.error}
          </div>
        ) : queue.loading ? (
          <div className="px-4 py-6 text-center text-xs text-muted-foreground">
            Loading current work…
          </div>
        ) : orderedQueue.length === 0 ? (
          <div className="flex flex-col items-center px-4 py-8 text-center">
            <ShieldCheck aria-hidden className="h-8 w-8 text-[hsl(var(--status-done))]" />
            <p className="mt-2 text-sm font-medium text-foreground">No sleep runs are waiting</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Engram will queue work when a Memory Space reaches its threshold.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left">
              <thead className="border-b border-border bg-muted/30 text-xs text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Memory Space</th>
                  <th className="px-3 py-2 font-medium">State</th>
                  <th className="px-3 py-2 font-medium">Reason</th>
                  <th className="px-3 py-2 font-medium">Pending</th>
                  <th className="px-3 py-2 font-medium">Timing</th>
                  <th className="px-4 py-2 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {orderedQueue.map((item) => (
                  <tr
                    key={item.id}
                    className="text-sm [content-visibility:auto] [contain-intrinsic-size:52px]"
                  >
                    <td className="px-4 py-3 font-medium text-foreground">
                      <Link
                        to={`/manage/memories/${encodeURIComponent(item.slug)}`}
                        className="inline-block max-w-[18rem] truncate align-bottom hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {item.slug}
                      </Link>
                    </td>
                    <td className="px-3 py-3">
                      <EngramStateBadge status={item.status} />
                    </td>
                    <td className="px-3 py-3 text-xs capitalize text-muted-foreground">
                      {item.reason}
                    </td>
                    <td className="px-3 py-3 text-xs tabular-nums text-muted-foreground">
                      {item.pendingSnapshot.length}
                    </td>
                    <td className="px-3 py-3 text-xs text-muted-foreground">
                      {item.status === "queued"
                        ? `Eligible ${formatEngramRelative(item.notBeforeAt)}`
                        : item.healthCheckDeadline !== null
                          ? `Health reply due ${formatEngramRelative(item.healthCheckDeadline)}`
                          : item.nextHealthCheckAt !== null
                            ? `Health check ${formatEngramRelative(item.nextHealthCheckAt)}`
                            : `Started ${formatEngramRelative(item.startedAt)}`}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {item.status === "queued" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => void handleCancel(item)}
                          disabled={busy === item.id}
                        >
                          <X aria-hidden className="mr-1 h-3.5 w-3.5" /> Cancel
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">In progress</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </EngramSection>

      <EngramSection
        title="Memory Spaces"
        description="Normal run failures remain eligible for retry after the global safety pause."
        count={<MemorySpacesCount shown={snapshot.memorySpaces.items.length} total={snapshot.memorySpaces.total} />}
      >
        {snapshot.memorySpaces.items.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-muted-foreground">
            No Memory Spaces are registered.
          </div>
        ) : (
          <div className="divide-y divide-border">
            {snapshot.memorySpaces.items.map((space) => (
              <div
                key={space.slug}
                className="grid gap-3 px-4 py-3 [content-visibility:auto] [contain-intrinsic-size:76px] sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      to={`/manage/memories/${encodeURIComponent(space.slug)}`}
                      className="truncate text-sm font-medium text-foreground hover:underline"
                    >
                      {space.title || space.slug}
                    </Link>
                    {space.queueStatus ? <EngramStateBadge status={space.queueStatus} /> : null}
                    {isEngramMemorySpacePaused(space) ? (
                      <EngramPausedBadge until={space.cooldownUntil!} />
                    ) : null}
                    {!space.sleepEnabled ? (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                        Sleep off
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Runs at {space.thresholdFiles} files or after {space.thresholdMinutes} minutes.
                    Last completed {formatEngramRelative(space.lastSleepAt)}.
                  </p>
                  {isEngramMemorySpacePaused(space) ? (
                    <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                      {formatEngramPauseDetail(space, { withDeadline: false })} Resume it early on
                      Settings.
                    </p>
                  ) : null}
                  {space.faultAt ? (
                    <p className="mt-1 line-clamp-2 text-xs text-amber-700 dark:text-amber-300">
                      Last run failed: {space.faultReason ?? "No reason was recorded."}{" "}
                      {formatEngramMemoryFaultGuidance(space)}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Clock3 aria-hidden className="h-3.5 w-3.5" />
                  {space.lastStartedAt ? formatEngramRelative(space.lastStartedAt) : "Never run"}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleTrigger(space.slug)}
                  disabled={
                    !canQueue ||
                    !space.sleepEnabled ||
                    isEngramMemorySpacePaused(space) ||
                    space.queueStatus !== null ||
                    busy === space.slug
                  }
                >
                  <Play aria-hidden className="mr-1.5 h-3.5 w-3.5" />
                  Queue now
                </Button>
              </div>
            ))}
          </div>
        )}
      </EngramSection>

      <div className="grid gap-3 md:grid-cols-2">
        <Link
          to="/agents/engram"
          className="group flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-sm transition-colors hover:border-brand-icon/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Bot aria-hidden className="h-5 w-5 shrink-0 text-brand-icon" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Engram agent and model</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Choose its routed model and inspect the reserved system agent.
            </p>
          </div>
        </Link>
        <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 shadow-sm">
          <ListChecks aria-hidden className="h-5 w-5 shrink-0 text-brand-icon" />
          <div>
            <p className="text-sm font-medium text-foreground">Health checks</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Every {snapshot.settings.healthCheckIntervalMinutes} minutes, with{" "}
              {snapshot.settings.healthReplyMinutes} minutes to reply.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
