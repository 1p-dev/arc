import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { AlertCircle, Network, RefreshCw, Unplug } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import EmptyState from "@/components/EmptyState";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import {
  PauseIndexingDialog,
  foldHealthIsPaused,
  foldItemCanWrite,
} from "@/components/fold/FoldRuntimeUi";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import {
  type FoldRuntimeActionResponse,
  type FoldRuntimeBulkProgress,
  type FoldRuntimeHealth,
  type FoldRuntimeItem,
  type FoldRuntimeRange,
  type FoldRuntimeUsage,
  type FoldStatus,
  emptyFoldUsage,
  useFoldApi,
} from "@/gateway/foldApi";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { cn } from "@/lib/utils";
import { FoldIndexesSection } from "./fold/FoldIndexesSection";
import { FoldStatusSection } from "./fold/FoldStatusSection";
import { foldRangeLabel } from "./fold/fold-range";
import { foldItemSearchText, foldStatusNeedsAttention, groupFoldRuntimeItems, indexCount } from "./fold/fold-groups";

/**
 * Admin › Memory › Fold Community (`/admin/fold`). Fold Community is the
 * open-source, self-hosted Fold that this instance bundles or connects to;
 * "Fold" on its own is the cloud service (Fold Spaces), which this page does
 * not show. Header, then the server's status with the controls that act on
 * every index, then every index it keeps, grouped by project.
 */
const FOLD_COMMUNITY_TITLE = "Fold Community";
const FOLD_COMMUNITY_DESCRIPTION =
  "Fold Community is the open-source Fold this instance runs or connects to. It indexes your Memory Spaces, workspaces and sources so agents can search them by meaning.";

const FOLD_ASSIST_DEF = defineAssist({
  id: "fold",
  title: FOLD_COMMUNITY_TITLE,
  coverage: {
    level: "full",
    notes:
      "The assistant can check Fold Community's status and token usage, pause or resume indexing, and request an incremental or guarded full re-index.",
  },
  summary:
    "Fold Community is the open-source Fold this instance runs or connects to, and it keeps Memory Spaces, workspaces and sources searchable. This page shows whether its server answers, every index Player One can reach, each one's health, indexing progress and recent token usage. Pausing stops background indexing while search keeps working.",
  skills: ["ui-fold"],
  panel: {
    autoOpen: true,
    title: FOLD_COMMUNITY_TITLE,
    placeholder: "Ask about Fold Community indexing…",
    greeting: "I can check your Fold Community indexes, explain token usage, or pause indexing.",
  },
  prompts: [
    {
      id: "check-indexes",
      label: "Check my search indexes",
      prompt: "Check my Fold Community indexes and tell me which ones need attention.",
    },
    {
      id: "show-token-usage",
      label: "Show Fold Community token usage",
      prompt: "Show my Fold Community token usage and explain what used it.",
    },
    {
      id: "pause-indexing",
      label: "Pause indexing",
      prompt: "Help me pause Fold Community indexing safely.",
    },
  ],
});

function operationId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `fold-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function actionResultDescription(result: FoldRuntimeActionResponse): string {
  const { totals } = result;
  const details = [
    `${totals.succeeded} completed`,
    totals.read_only > 0 ? `${totals.read_only} read-only` : null,
    totals.unavailable > 0 ? `${totals.unavailable} unavailable` : null,
    totals.failed > 0 ? `${totals.failed} failed` : null,
  ].filter(Boolean);
  return details.join(" · ");
}

function BulkProgress({
  open,
  progress,
  result,
  onClose,
}: {
  open: boolean;
  progress: FoldRuntimeBulkProgress | null;
  result: FoldRuntimeActionResponse | null;
  onClose: () => void;
}) {
  const completed = progress?.completed ?? 0;
  const total = progress?.total ?? result?.totals.requested ?? 0;
  const percent = result ? 100 : total > 0 ? (completed / total) * 100 : 0;
  return (
    <AlertDialog open={open}>
      <AlertDialogContent data-assist-surface="Fold Community bulk action progress">
        <AlertDialogHeader>
          <AlertDialogTitle>{result ? "Indexing controls updated" : "Updating indexes"}</AlertDialogTitle>
          <AlertDialogDescription>
            {result
              ? actionResultDescription(result)
              : `${completed.toLocaleString()} of ${total.toLocaleString()} indexes completed.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Progress value={percent} />
        <AlertDialogFooter>
          <AlertDialogAction disabled={!result} onClick={onClose}>
            Close
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The shape of what is coming, shown only once a load has lasted 300 ms (ui-design). */
function FoldPageSkeleton() {
  return (
    <div className="space-y-10" aria-busy="true" aria-label="Loading Fold Community">
      <div className="space-y-4">
        <Skeleton className="h-6 w-24 rounded-md" />
        <div className="space-y-5 rounded-xl bg-card px-4 py-4 shadow-surface sm:px-5">
          <Skeleton className="h-4 w-64 max-w-full rounded-md" />
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            {[0, 1, 2, 3, 4].map((stat) => (
              <div key={stat} className="space-y-2">
                <Skeleton className="h-3 w-20 rounded-md" />
                <Skeleton className="h-7 w-12 rounded-md" />
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="space-y-4">
        <Skeleton className="h-6 w-32 rounded-md" />
        <div className={SECTION_LIST_CLASS}>
          {[0, 1, 2].map((row) => (
            <div key={row} className="space-y-2 px-4 py-4 sm:px-5">
              <Skeleton className="h-4 w-48 rounded-md" />
              <Skeleton className="h-3 w-72 max-w-full rounded-md" />
              <Skeleton className="h-3 w-56 max-w-full rounded-md" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function Fold() {
  useAssistDefinition(FOLD_ASSIST_DEF, "page");
  const api = useFoldApi();
  const gateway = useGateway();
  const { status: gatewayStatus } = useGatewayStatus();
  const [searchParams] = useSearchParams();
  const requestedProjectId = searchParams.get("project");
  const { query: search } = useHeaderSearch();
  const [items, setItems] = useState<FoldRuntimeItem[]>([]);
  const [healthById, setHealthById] = useState<Map<string, FoldRuntimeHealth>>(new Map());
  const [usageById, setUsageById] = useState<Map<string, FoldRuntimeUsage>>(new Map());
  const [aggregateUsage, setAggregateUsage] = useState<FoldRuntimeUsage>(emptyFoldUsage());
  const [server, setServer] = useState<FoldStatus | null>(null);
  const [serverFailed, setServerFailed] = useState(false);
  const [range, setRange] = useState<FoldRuntimeRange>("24h");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [unavailable, setUnavailable] = useState(0);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [pauseTarget, setPauseTarget] = useState<FoldRuntimeItem | "all" | null>(null);
  const [resumeAllOpen, setResumeAllOpen] = useState(false);
  const [busyRuntimeId, setBusyRuntimeId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<FoldRuntimeBulkProgress | null>(null);
  const [bulkResult, setBulkResult] = useState<FoldRuntimeActionResponse | null>(null);
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false);
  const [highlightedRuntimeId, setHighlightedRuntimeId] = useState<string | null>(null);
  const bulkOperationIdRef = useRef<string | null>(null);

  const runtimeIds = useMemo(() => items.map((item) => item.runtime_id), [items]);

  const loadInventory = useCallback(
    async (refresh = false) => {
      if (gatewayStatus !== "connected") return;
      if (refresh) setRefreshing(true);
      else setLoading(true);
      try {
        const inventory = await api.listRuntime(refresh);
        setItems(inventory.items);
        setConfigured(inventory.configured);
        setUnavailable(inventory.unavailable);
        setRefreshError(false);
      } catch {
        setRefreshError(true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [api, gatewayStatus],
  );

  // The server line: whether Fold Community answers, and its version. Read on
  // open and on Refresh only, never polled.
  const loadServer = useCallback(async () => {
    if (gatewayStatus !== "connected") return;
    try {
      setServer(await api.getStatus());
      setServerFailed(false);
    } catch {
      setServerFailed(true);
    }
  }, [api, gatewayStatus]);

  const loadHealth = useCallback(async () => {
    if (gatewayStatus !== "connected" || runtimeIds.length === 0) return;
    try {
      const response = await api.getRuntimeHealth(runtimeIds);
      setHealthById(new Map(response.items.map((health) => [health.runtime_id, health])));
      setUnavailable((current) => Math.max(current, response.unavailable));
      setRefreshError(false);
    } catch {
      setRefreshError(true);
    }
  }, [api, gatewayStatus, runtimeIds]);

  const loadUsage = useCallback(async () => {
    if (gatewayStatus !== "connected") return;
    if (runtimeIds.length === 0) {
      setUsageById(new Map());
      setAggregateUsage(emptyFoldUsage());
      return;
    }
    try {
      const response = await api.getRuntimeUsage(range, runtimeIds);
      setUsageById(new Map(response.items.map((row) => [row.runtime_id, row.usage])));
      setAggregateUsage(response.aggregate);
      setUnavailable((current) => Math.max(current, response.unavailable));
      setRefreshError(false);
    } catch {
      setRefreshError(true);
    }
  }, [api, gatewayStatus, range, runtimeIds]);

  useEffect(() => {
    void loadInventory();
  }, [loadInventory]);

  useEffect(() => {
    void loadServer();
  }, [loadServer]);

  useEffect(() => {
    void Promise.all([loadHealth(), loadUsage()]);
  }, [loadHealth, loadUsage]);

  const anySettling = useMemo(
    () =>
      [...healthById.values()].some(
        (health) => health.status === "indexing" || health.status === "indexing_pausing",
      ),
    [healthById],
  );
  useVisiblePolling(loadHealth, gatewayStatus === "connected" && runtimeIds.length > 0, anySettling ? 4_000 : 30_000);

  useEffect(() => {
    const refresh = () => {
      void loadHealth();
      void loadUsage();
    };
    const offUpdated = gateway.on("fold.runtime.updated", refresh);
    const offProgress = gateway.on("fold.runtime.bulk.progress", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const progress = payload as FoldRuntimeBulkProgress;
      if (
        bulkOperationIdRef.current &&
        progress.operation_id !== bulkOperationIdRef.current
      ) {
        return;
      }
      setBulkProgress(progress);
    });
    return () => {
      offUpdated();
      offProgress();
    };
  }, [gateway, loadHealth, loadUsage]);

  const matchedRuntimeId = useMemo(() => {
    if (!requestedProjectId) return null;
    return (
      items.find(
        (item) =>
          item.project_id === requestedProjectId ||
          item.associations.projects.some((project) => project.id === requestedProjectId),
      )?.runtime_id ?? null
    );
  }, [items, requestedProjectId]);

  useEffect(() => {
    if (!matchedRuntimeId) return;
    setHighlightedRuntimeId(matchedRuntimeId);
    requestAnimationFrame(() => {
      const row = document.getElementById(`fold-runtime-${matchedRuntimeId}`);
      row?.scrollIntoView({ behavior: "smooth", block: "center" });
      row?.focus({ preventScroll: true });
    });
    const timer = window.setTimeout(() => setHighlightedRuntimeId(null), 4_000);
    return () => window.clearTimeout(timer);
  }, [matchedRuntimeId]);

  const writableItems = useMemo(() => items.filter(foldItemCanWrite), [items]);
  // A bulk action targets what it can actually change, not every index we are
  // allowed to write to. Counting the writable set made "Resume all 44" offer
  // to resume forty-four indexes when none of them were paused, and firing it
  // sent a resume for every one of them.
  const pausableItems = useMemo(
    () => writableItems.filter((item) => !foldHealthIsPaused(healthById.get(item.runtime_id))),
    [writableItems, healthById],
  );
  const resumableItems = useMemo(
    () => writableItems.filter((item) => foldHealthIsPaused(healthById.get(item.runtime_id))),
    [writableItems, healthById],
  );
  const summary = useMemo(() => {
    let updating = 0;
    let paused = 0;
    let attention = 0;
    for (const item of items) {
      const health = healthById.get(item.runtime_id);
      if (health?.status === "indexing" || health?.status === "indexing_pausing") updating += 1;
      if (foldHealthIsPaused(health)) paused += 1;
      if (foldStatusNeedsAttention(health?.status)) attention += 1;
    }
    return { updating, paused, attention };
  }, [healthById, items]);

  const query = search.trim().toLocaleLowerCase();
  const visibleItems = useMemo(
    () => (query ? items.filter((item) => foldItemSearchText(item).includes(query)) : items),
    [items, query],
  );
  const groups = useMemo(() => groupFoldRuntimeItems(visibleItems), [visibleItems]);

  const refreshAll = async () => {
    void loadServer();
    await loadInventory(true);
    await Promise.all([loadHealth(), loadUsage()]);
  };

  const runPause = async (target: FoldRuntimeItem | "all", until: string | null) => {
    const isBulk = target === "all";
    const targetIds = isBulk ? pausableItems.map((item) => item.runtime_id) : [target.runtime_id];
    if (targetIds.length === 0) return;
    if (isBulk) {
      const id = operationId();
      bulkOperationIdRef.current = id;
      setBulkBusy(true);
      setBulkProgress({ operation_id: id, completed: 0, total: targetIds.length });
      setBulkResult(null);
      setBulkDialogOpen(targetIds.length > 2);
      try {
        const result = await api.pauseRuntime({
          runtime_ids: targetIds,
          until,
          operation_id: id,
        });
        setBulkResult(result);
        setBulkDialogOpen(targetIds.length > 2);
        toast.success("Pause requested", {
          description: actionResultDescription(result),
        });
        setPauseTarget(null);
        await loadHealth();
      } catch {
        toast.error("Could not pause indexing");
      } finally {
        setBulkBusy(false);
      }
      return;
    } else {
      setBusyRuntimeId(target.runtime_id);
    }
    try {
      const result = await api.pauseRuntime({
        runtime_ids: targetIds,
        until,
      });
      toast.success("Indexing is pausing", {
        description: actionResultDescription(result),
      });
      setPauseTarget(null);
      await loadHealth();
    } catch {
      toast.error("Could not pause indexing");
    } finally {
      setBusyRuntimeId(null);
    }
  };

  const runResume = async (target?: FoldRuntimeItem) => {
    const isBulk = !target;
    const targetIds = isBulk ? resumableItems.map((item) => item.runtime_id) : [target.runtime_id];
    if (targetIds.length === 0) return;
    const id = operationId();
    if (isBulk) {
      bulkOperationIdRef.current = id;
      setBulkBusy(true);
      setBulkProgress({ operation_id: id, completed: 0, total: targetIds.length });
      setBulkResult(null);
      setBulkDialogOpen(targetIds.length > 2);
    } else {
      setBusyRuntimeId(target.runtime_id);
    }
    try {
      const result = await api.resumeRuntime({
        runtime_ids: targetIds,
        ...(isBulk ? { operation_id: id } : {}),
      });
      if (isBulk) {
        setBulkResult(result);
        setBulkDialogOpen(targetIds.length > 2);
        setResumeAllOpen(false);
      }
      toast.success(isBulk ? "Resume requested" : "Indexing resumed", {
        description: actionResultDescription(result),
      });
      await loadHealth();
    } catch {
      toast.error("Could not resume indexing");
    } finally {
      setBusyRuntimeId(null);
      setBulkBusy(false);
    }
  };

  const gatewayConnected = gatewayStatus === "connected";
  const showSkeleton = useDelayedTrue(loading && gatewayConnected, LOADER_DELAY_MS);

  let body: ReactNode;
  if (configured === false) {
    body = (
      <EmptyState
        size="lg"
        icon={Unplug}
        title="Fold Community is not connected"
        description="This instance has no Fold Community server to index its Memory Spaces and workspaces. Ask your administrator to connect one."
      />
    );
  } else if (loading) {
    body = showSkeleton ? <FoldPageSkeleton /> : null;
  } else {
    // A failed first read leaves nothing to count, so the indexes' error state
    // stands alone rather than under a row of zeros.
    const readFailed = refreshError && items.length === 0;
    body = (
      <>
        {readFailed ? null : (
          <FoldStatusSection
            server={server}
            serverFailed={serverFailed}
            total={items.length}
            updating={summary.updating}
            paused={summary.paused}
            attention={summary.attention}
            usageTotal={aggregateUsage.total_tokens}
            range={range}
            onRangeChange={setRange}
            unavailable={unavailable}
            pausableCount={pausableItems.length}
            resumableCount={resumableItems.length}
            bulkBusy={bulkBusy}
            onPauseAll={() => setPauseTarget("all")}
            onResumeAll={() => setResumeAllOpen(true)}
          />
        )}
        <FoldIndexesSection
          items={items}
          groups={groups}
          visibleCount={visibleItems.length}
          query={search.trim()}
          refreshError={refreshError}
          refreshing={refreshing}
          healthById={healthById}
          usageById={usageById}
          rangeLabel={foldRangeLabel(range)}
          highlightedRuntimeId={highlightedRuntimeId}
          busyRuntimeId={busyRuntimeId}
          onPause={(item) => setPauseTarget(item)}
          onResume={(item) => void runResume(item)}
          onRetry={() => void refreshAll()}
        />
      </>
    );
  }

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={Network}
          title={FOLD_COMMUNITY_TITLE}
          titleAction={(
            <AssistExplainButton
              prompt="Explain Fold Community: what indexing does for my chats and files, what pausing an index means, and when I would rebuild one."
              title="Help with Fold Community"
            />
          )}
          description={FOLD_COMMUNITY_DESCRIPTION}
          actions={(
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="relative h-8 gap-1.5 px-3 text-xs"
              disabled={refreshing || !gatewayConnected}
              onClick={() => void refreshAll()}
            >
              {/* A 44px press on a touch screen, as the header's filter has. */}
              <span aria-hidden="true" className="absolute inset-x-0 -inset-y-1.5 hidden [@media(pointer:coarse)]:block" />
              <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} aria-hidden="true" />
              Refresh
            </Button>
          )}
        />
      )}
    >
      <div className="space-y-10" data-fold-page data-assist-surface="Fold Community">
        {!gatewayConnected || (refreshError && items.length > 0) || (requestedProjectId && !loading && !matchedRuntimeId) ? (
          <div className="space-y-3">
            {!gatewayConnected ? (
              <Notice tone="danger" accent role="alert">
                <AlertCircle aria-hidden="true" />
                <NoticeText>Player One is not connected right now, so Fold Community cannot be checked.</NoticeText>
              </Notice>
            ) : null}
            {refreshError && items.length > 0 ? (
              <Notice tone="warning" accent role="alert">
                <AlertCircle aria-hidden="true" />
                <NoticeText>Could not refresh. Showing the last information Fold Community gave.</NoticeText>
              </Notice>
            ) : null}
            {requestedProjectId && !loading && !matchedRuntimeId ? (
              <Notice>
                <AlertCircle aria-hidden="true" />
                <NoticeText>That project has no index here that you can see.</NoticeText>
              </Notice>
            ) : null}
          </div>
        ) : null}
        {body}
      </div>

      <PauseIndexingDialog
        open={pauseTarget !== null}
        onOpenChange={(open) => !open && setPauseTarget(null)}
        title={pauseTarget === "all" ? "Pause all indexing" : "Pause indexing"}
        count={pauseTarget === "all" ? pausableItems.length : 1}
        busy={bulkBusy || busyRuntimeId !== null}
        onConfirm={(until) => (pauseTarget ? runPause(pauseTarget, until) : undefined)}
      />

      <AlertDialog open={resumeAllOpen} onOpenChange={setResumeAllOpen}>
        <AlertDialogContent data-assist-surface="Resume all Fold Community indexing">
          <AlertDialogHeader>
            <AlertDialogTitle>Resume all {indexCount(resumableItems.length)}?</AlertDialogTitle>
            <AlertDialogDescription>
              Queued changes can start immediately and may use tokens.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={bulkBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={bulkBusy} onClick={() => void runResume()}>
              Resume all indexing
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <BulkProgress
        open={bulkDialogOpen}
        progress={bulkProgress}
        result={bulkResult}
        onClose={() => {
          bulkOperationIdRef.current = null;
          setBulkDialogOpen(false);
        }}
      />
    </PageShell>
  );
}
