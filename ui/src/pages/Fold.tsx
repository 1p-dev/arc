/* eslint-disable react-refresh/only-export-components */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import {
  AlertCircle,
  Brain,
  FileText,
  FolderOpen,
  Layers3,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  Search,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import {
  FoldIndexProgress,
  FoldPausedNote,
  FoldResumeButton,
  FoldStatusBadge,
  FoldUsageSummary,
  PauseIndexingDialog,
  foldHealthIsPaused,
  foldItemCanWrite,
  formatFoldDate,
  formatFoldTokens,
} from "@/components/fold/FoldRuntimeUi";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type FoldRuntimeActionResponse,
  type FoldRuntimeBulkProgress,
  type FoldRuntimeHealth,
  type FoldRuntimeItem,
  type FoldRuntimeRange,
  type FoldRuntimeUsage,
  describeFoldSkipReasons,
  emptyFoldUsage,
  useFoldApi,
} from "@/gateway/foldApi";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { cn } from "@/lib/utils";

const FOLD_ASSIST_DEF = defineAssist({
  id: "fold",
  title: "Fold",
  coverage: {
    level: "full",
    notes:
      "The assistant can check Fold status and token usage, pause or resume indexing, and request an incremental or guarded full re-index.",
  },
  summary:
    "Fold keeps memories and workspace knowledge searchable. This page shows every search index Player One can access, its health, indexing progress and recent token usage. Pausing stops background indexing while search remains available.",
  skills: ["ui-fold"],
  panel: {
    autoOpen: true,
    title: "Fold",
    placeholder: "Ask about search indexing…",
    greeting: "I can check your search indexes, explain token usage, or pause indexing.",
  },
  prompts: [
    {
      id: "check-indexes",
      label: "Check my search indexes",
      prompt: "Check my Fold search indexes and tell me which ones need attention.",
    },
    {
      id: "show-token-usage",
      label: "Show Fold token usage",
      prompt: "Show my Fold token usage and explain what used it.",
    },
    {
      id: "pause-indexing",
      label: "Pause indexing",
      prompt: "Help me pause Fold indexing safely.",
    },
  ],
});

type FoldRuntimeGroup = {
  key: string;
  name: string;
  items: FoldRuntimeItem[];
};

export function groupFoldRuntimeItems(items: FoldRuntimeItem[]): FoldRuntimeGroup[] {
  const groups = new Map<string, FoldRuntimeGroup>();
  for (const item of items) {
    const projects = item.associations.projects;
    const key =
      projects.length === 1
        ? `project:${projects[0].id}`
        : projects.length > 1
          ? "shared"
          : "unassigned";
    const name =
      projects.length === 1
        ? projects[0].name
        : projects.length > 1
          ? "Shared across projects"
          : "Unassigned";
    const group = groups.get(key) ?? { key, name, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      items: [...group.items].sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => {
      if (a.key === "shared") return -1;
      if (b.key === "shared") return 1;
      if (a.key === "unassigned") return 1;
      if (b.key === "unassigned") return -1;
      return a.name.localeCompare(b.name);
    });
}

function itemSearchText(item: FoldRuntimeItem): string {
  return [
    item.name,
    ...item.associations.projects.map((project) => project.name),
    ...item.associations.memory_spaces.map((memory) => memory.title ?? memory.slug),
    ...item.associations.workspaces.map((workspace) => workspace.name),
    ...item.associations.sources.map((source) => source.name),
  ]
    .join(" ")
    .toLocaleLowerCase();
}

function runtimeStatusNeedsAttention(status: string | undefined): boolean {
  return (
    status === "indexing_error" ||
    status === "llm_not_available" ||
    status === "semantic_not_available"
  );
}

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

function RuntimeAssociations({ item }: { item: FoldRuntimeItem }) {
  const hasAssociations =
    item.associations.memory_spaces.length +
      item.associations.workspaces.length +
      item.associations.sources.length >
    0;

  if (!hasAssociations) {
    return <span className="text-xs text-muted-foreground">No Player One resource is linked.</span>;
  }

  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {item.associations.memory_spaces.map((memory) => (
        <Link
          key={`memory:${memory.slug}`}
          to={`/manage/memories/${encodeURIComponent(memory.slug)}/fold`}
          className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
        >
          <MemoryStick className="h-3 w-3" aria-hidden="true" />
          {memory.title ?? "Memory Space"}
        </Link>
      ))}
      {item.associations.workspaces.map((workspace) => (
        <Link
          key={`workspace:${workspace.id}`}
          to={`/workspaces/${encodeURIComponent(workspace.id)}?tab=knowledge`}
          className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
        >
          <FolderOpen className="h-3 w-3" aria-hidden="true" />
          {workspace.name}
        </Link>
      ))}
      {item.associations.sources.map((source) => (
        <span key={`source:${source.id}`} className="inline-flex items-center gap-1">
          <FileText className="h-3 w-3" aria-hidden="true" />
          {source.name}
        </span>
      ))}
    </div>
  );
}

function RuntimeRow({
  item,
  health,
  usage,
  highlighted,
  busy,
  onPause,
  onResume,
}: {
  item: FoldRuntimeItem;
  health?: FoldRuntimeHealth;
  usage?: FoldRuntimeUsage;
  highlighted: boolean;
  busy: boolean;
  onPause: () => void;
  onResume: () => void;
}) {
  const writable = foldItemCanWrite(item);
  const paused = foldHealthIsPaused(health);
  const pausing = health?.status === "indexing_pausing" || health?.pause?.phase === "pausing";
  const memoryCount = health?.memory_count ?? item.memory_count;
  const sourceFiles = health?.source_files ?? item.source_files;
  const filesSkipped = health?.files_skipped ?? null;
  const lastIndexed = health?.last_indexed ?? item.last_indexed;
  const currentUsage = health?.indexing?.token_usage;

  return (
    <article
      id={`fold-runtime-${item.runtime_id}`}
      tabIndex={highlighted ? -1 : undefined}
      className={cn(
        "scroll-mt-24 px-4 py-4 transition-[background-color,box-shadow] sm:px-5",
        highlighted && "bg-brand-icon/5 ring-2 ring-inset ring-brand-icon/35",
      )}
      data-runtime-id={item.runtime_id}
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold text-foreground">{item.name}</h3>
            <FoldStatusBadge status={health?.status} />
            {!writable ? (
              <span className="text-xs font-medium text-muted-foreground">Read-only access</span>
            ) : null}
          </div>
          <RuntimeAssociations item={item} />
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {memoryCount != null ? (
              <span>
                <strong className="font-semibold text-foreground">
                  {memoryCount.toLocaleString()}
                </strong>{" "}
                memories indexed
              </span>
            ) : null}
            {sourceFiles != null ? (
              <span>
                <strong className="font-semibold text-foreground">
                  {sourceFiles.toLocaleString()}
                </strong>{" "}
                files included
              </span>
            ) : null}
            {filesSkipped ? (
              <span title={describeFoldSkipReasons(health?.skipped_by_reason)}>
                <strong className="font-semibold text-foreground">
                  {filesSkipped.toLocaleString()}
                </strong>{" "}
                files skipped
              </span>
            ) : null}
            <span>Last indexed {formatFoldDate(lastIndexed)}</span>
          </div>
          {health ? <FoldIndexProgress health={health} /> : null}
          {paused ? (
            <FoldPausedNote
              until={health?.pause?.until}
              fullReindexWaiting={health?.pause?.deferred_work?.full_reindex}
            />
          ) : null}
          {currentUsage ? (
            <div className="rounded-md bg-muted/50 px-3 py-2 text-xs">
              This indexing run{" "}
              <strong className="tabular-nums">
                {formatFoldTokens(currentUsage.total_tokens)} tokens
              </strong>
            </div>
          ) : null}
        </div>
        <div className="w-full shrink-0 space-y-3 lg:w-80">
          <FoldUsageSummary usage={usage} compact />
          <div className="flex justify-start lg:justify-end">
            {paused ? (
              writable ? (
                <FoldResumeButton
                  busy={busy}
                  onClick={onResume}
                  className="w-full sm:w-auto"
                />
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 w-full sm:min-h-8 sm:w-auto"
                  disabled
                >
                  Read-only access
                </Button>
              )
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 w-full sm:min-h-8 sm:w-auto"
                disabled={busy || !writable || pausing}
                onClick={onPause}
              >
                {busy ? (
                  <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Pause className="h-4 w-4" aria-hidden="true" />
                )}
                {!writable ? "Read-only access" : pausing ? "Pausing…" : "Pause indexing"}
              </Button>
            )}
          </div>
        </div>
      </div>
    </article>
  );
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
      <AlertDialogContent data-assist-surface="Fold bulk action progress">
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

export default function Fold() {
  useAssistDefinition(FOLD_ASSIST_DEF, "page");
  const api = useFoldApi();
  const gateway = useGateway();
  const { status: gatewayStatus } = useGatewayStatus();
  const [searchParams] = useSearchParams();
  const requestedProjectId = searchParams.get("project");
  const [items, setItems] = useState<FoldRuntimeItem[]>([]);
  const [healthById, setHealthById] = useState<Map<string, FoldRuntimeHealth>>(new Map());
  const [usageById, setUsageById] = useState<Map<string, FoldRuntimeUsage>>(new Map());
  const [aggregateUsage, setAggregateUsage] = useState<FoldRuntimeUsage>(emptyFoldUsage());
  const [range, setRange] = useState<FoldRuntimeRange>("24h");
  const [search, setSearch] = useState("");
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
      if (runtimeStatusNeedsAttention(health?.status)) attention += 1;
    }
    return { updating, paused, attention };
  }, [healthById, items]);

  const query = search.trim().toLocaleLowerCase();
  const visibleItems = useMemo(
    () => (query ? items.filter((item) => itemSearchText(item).includes(query)) : items),
    [items, query],
  );
  const groups = useMemo(() => groupFoldRuntimeItems(visibleItems), [visibleItems]);

  const refreshAll = async () => {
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

  const foldConnected = gatewayStatus === "connected";

  return (
    <PageShell>
      <div className="space-y-6" data-assist-surface="Fold search indexing">
        <PageHeader
          icon={Brain}
          title="Fold"
          titleAction={(
            <AssistExplainButton
              prompt="Explain Fold: what indexing does for my chats and files, what pausing an index means, and when I would rebuild one."
              title="Help with Fold"
            />
          )}
          description="Search indexing and token usage"
          actions={
            <>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={refreshing || !foldConnected}
                onClick={() => void refreshAll()}
              >
                <RefreshCw
                  className={cn("h-4 w-4", refreshing && "animate-spin")}
                  aria-hidden="true"
                />
                Refresh
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={bulkBusy || pausableItems.length === 0}
                onClick={() => setPauseTarget("all")}
              >
                <Pause className="h-4 w-4" aria-hidden="true" />
                Pause all {pausableItems.length}{" "}
                {pausableItems.length === 1 ? "index" : "indexes"}
              </Button>
              <Button
                type="button"
                className="min-h-11"
                disabled={bulkBusy || resumableItems.length === 0}
                onClick={() => setResumeAllOpen(true)}
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                Resume all {resumableItems.length}{" "}
                {resumableItems.length === 1 ? "index" : "indexes"}
              </Button>
            </>
          }
        />

        {!foldConnected || configured === false ? (
          <Alert variant="destructive">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>
              Fold is not connected. Ask your administrator to connect it.
            </AlertDescription>
          </Alert>
        ) : null}
        {refreshError && items.length > 0 ? (
          <Alert tone="warning" accent>
            <AlertCircle aria-hidden="true" />
            <AlertDescription>Could not refresh. Showing the last available information.</AlertDescription>
          </Alert>
        ) : null}
        {requestedProjectId && !loading && !matchedRuntimeId ? (
          <Alert>
            <AlertCircle aria-hidden="true" />
            <AlertDescription>Project unavailable.</AlertDescription>
          </Alert>
        ) : null}

        <section
          className="rounded-xl bg-card shadow-surface"
          aria-label="Fold summary"
        >
          <div className="grid gap-px overflow-hidden rounded-xl bg-border sm:grid-cols-2 xl:grid-cols-5">
            {[
              { label: "Search indexes", value: items.length, icon: Layers3 },
              { label: "Updating", value: summary.updating, icon: RefreshCw },
              { label: "Paused", value: summary.paused, icon: Pause },
              { label: "Needs attention", value: summary.attention, icon: AlertCircle },
              {
                label: range === "24h" ? "Tokens · 24 hours" : "Tokens · 7 days",
                value: formatFoldTokens(aggregateUsage.total_tokens),
                icon: Brain,
              },
            ].map(({ label, value, icon: Icon }) => (
              <div key={label} className="bg-card px-4 py-3">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  {label}
                </div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{value}</div>
              </div>
            ))}
          </div>
          {unavailable > 0 ? (
            <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
              {unavailable} index{unavailable === 1 ? " was" : "es were"} unavailable, so totals may
              be incomplete.
            </p>
          ) : null}
        </section>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="w-full max-w-xl space-y-1.5">
            <Label htmlFor="fold-project-search">Search indexes</Label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                id="fold-project-search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by project, memory or workspace"
                className="min-h-11 pl-9"
              />
            </div>
          </div>
          <div className="w-full space-y-1.5 sm:w-40">
            <Label htmlFor="fold-usage-range">Token usage</Label>
            <Select value={range} onValueChange={(value) => setRange(value as FoldRuntimeRange)}>
              <SelectTrigger id="fold-usage-range" className="min-h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="24h">24 hours</SelectItem>
                <SelectItem value="7d">7 days</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {loading ? (
          <div className="flex min-h-48 items-center justify-center text-sm text-muted-foreground">
            <RefreshCw className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
            Loading search indexes…
          </div>
        ) : groups.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
            <Brain className="mx-auto h-8 w-8 text-muted-foreground" aria-hidden="true" />
            <p className="mt-3 text-sm font-medium">
              {items.length === 0 ? "No search indexes are available yet." : "No indexes match your search."}
            </p>
          </div>
        ) : (
          <div className="space-y-5">
            {groups.map((group) => {
              const memoryCount = group.items.reduce(
                (total, item) =>
                  total +
                  (healthById.get(item.runtime_id)?.memory_count ?? item.memory_count ?? 0),
                0,
              );
              return (
                <section
                  key={group.key}
                  className="overflow-hidden rounded-xl bg-card shadow-surface"
                  aria-labelledby={`fold-group-${group.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] px-4 py-3 sm:px-5">
                    <h2
                      id={`fold-group-${group.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`}
                      className="font-semibold"
                    >
                      {group.name}
                    </h2>
                    <span className="text-xs text-muted-foreground">
                      {group.items.length} index{group.items.length === 1 ? "" : "es"} ·{" "}
                      {memoryCount.toLocaleString()} memories
                    </span>
                  </div>
                  <div className="divide-y divide-border">
                    {group.items.map((item) => (
                      <RuntimeRow
                        key={item.runtime_id}
                        item={item}
                        health={healthById.get(item.runtime_id)}
                        usage={usageById.get(item.runtime_id)}
                        highlighted={item.runtime_id === highlightedRuntimeId}
                        busy={busyRuntimeId === item.runtime_id}
                        onPause={() => setPauseTarget(item)}
                        onResume={() => void runResume(item)}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        )}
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
        <AlertDialogContent data-assist-surface="Resume all Fold indexing">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Resume all {resumableItems.length}{" "}
              {resumableItems.length === 1 ? "index" : "indexes"}?
            </AlertDialogTitle>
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
