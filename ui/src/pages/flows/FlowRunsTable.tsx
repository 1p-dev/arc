// Every flow run (Runs tab of /manage/flows), and one flow's runs on its own
// page (FlowDetail's Runs tab), in the Dashboard's rows: live runs first, then
// the newest. A Status dropdown filters them (in the URL, as the Dashboard's
// list does), and Show more reads further back. A live row's stop button asks
// before cancelling, because a cancel cannot be undone.

import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { FlowRun, FlowRunStatus } from "@flowdown/types.js";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RunTable, RunTableEmpty } from "@/components/dashboard/RunTable";
import { Notice, NoticeText } from "@/components/ui/notice";
import { GatewayContext } from "@/gateway/store";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { cancelFlowRun, useFlowRuns } from "@/hooks/useFlowRuns";
import { waitingAsksByRun, type FlowPendingAsk } from "./flow-model";
import { FlowRunRows } from "./FlowRunRows";
import { runTitleForFlowPage } from "./flow-run-view";
import { CancelRunDialog } from "./flow-ui";

type StatusFilter = "all" | "active" | "completed" | "failed";

const STATUS_OPTIONS: Array<{ value: StatusFilter; label: string; statuses?: FlowRunStatus[] }> = [
  { value: "all", label: "All statuses" },
  { value: "active", label: "Active", statuses: ["running", "suspended", "awaiting_child"] },
  { value: "completed", label: "Completed", statuses: ["completed", "stopped"] },
  // Failed holds what was cancelled too, as the Dashboard's Failed does.
  { value: "failed", label: "Failed", statuses: ["failed", "cancelled"] },
];

const PAGE_SIZE = 25;

export interface FlowRunsTableProps {
  onTotalChange?: (total: number) => void;
  projectId?: string;
  /** One flow's runs (its own page). The row then says how each run started. */
  flow?: { workspaceId: string; name: string };
}

export default function FlowRunsTable({ onTotalChange, projectId, flow }: FlowRunsTableProps) {
  const gw = useContext(GatewayContext);
  const [params, setParams] = useSearchParams();
  const status = STATUS_OPTIONS.find((option) => option.value === params.get("status"))?.value ?? "all";
  const statuses = STATUS_OPTIONS.find((option) => option.value === status)?.statuses;
  const { query } = useHeaderSearch();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [cancelTarget, setCancelTarget] = useState<FlowRun | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [asks, setAsks] = useState<FlowPendingAsk[]>([]);

  useEffect(() => { setLimit(PAGE_SIZE); }, [status, projectId, flow?.workspaceId, flow?.name]);

  const { runs, total, loading, error, refresh } = useFlowRuns({
    ...(flow ? { workspaceId: flow.workspaceId, flowName: flow.name } : { projectId }),
    status: statuses,
    limit,
  });

  useEffect(() => {
    onTotalChange?.(total);
  }, [total, onTotalChange]);

  // Which live runs are waiting on a person, so their rows say so.
  const liveIds = runs.filter((run) => run.status === "running" || run.status === "suspended" || run.status === "awaiting_child")
    .map((run) => run.id)
    .join(",");
  useEffect(() => {
    if (!liveIds || gw.status !== "connected") {
      setAsks([]);
      return;
    }
    let cancelled = false;
    void Promise.all(liveIds.split(",").map((ownerRunId) =>
      gw.request("flow.runtime.asks.list", { ownerRunId, limit: 20 })
        .then((res) => (res.ok ? ((res.payload as { asks?: FlowPendingAsk[] } | undefined)?.asks ?? []) : []))
        .catch(() => [] as FlowPendingAsk[])))
      .then((lists) => { if (!cancelled) setAsks(lists.flat()); });
    return () => { cancelled = true; };
  }, [gw, liveIds]);
  const waiting = useMemo(() => waitingAsksByRun(asks), [asks]);

  const shown = useMemo(() => {
    const q = (query ?? "").trim().toLowerCase();
    if (!q) return runs;
    return runs.filter((run) =>
      run.flowName.toLowerCase().includes(q)
      || run.flowPath.toLowerCase().includes(q)
      || (run.currentStep ?? "").toLowerCase().includes(q)
      || (run.runCode ?? "").toLowerCase().includes(q)
      || run.id.toLowerCase().includes(q));
  }, [query, runs]);

  const setStatus = (value: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value === "all") next.delete("status");
      else next.set("status", value);
      return next;
    }, { replace: true });
  };

  const confirmCancel = useCallback(async () => {
    if (!cancelTarget) return;
    setCancelling(true);
    const res = await cancelFlowRun(gw, cancelTarget.id, "Cancelled from the Flows page");
    setCancelling(false);
    if (res.ok) {
      toast.success("Run cancelled");
      setCancelTarget(null);
      void refresh();
    } else {
      toast.error(res.error ?? "Failed to cancel run", { duration: Infinity });
    }
  }, [cancelTarget, gw, refresh]);

  const more = total - runs.length;
  const footer = more > 0 ? (
    <div className="flex justify-center border-t border-border">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="my-1 h-8 text-xs text-muted-foreground"
        disabled={loading}
        onClick={() => setLimit((value) => Math.min(500, value + PAGE_SIZE))}
      >
        Show {Math.min(PAGE_SIZE, more)} more
        <ChevronDown aria-hidden className="h-3.5 w-3.5" />
      </Button>
    </div>
  ) : null;

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger aria-label="Status" className="h-8 w-[9.5rem] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value} className="text-xs">
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          {total === 0 ? "" : `${runs.length < total ? `${runs.length} of ` : ""}${total} run${total === 1 ? "" : "s"}`}
        </span>
      </div>

      {error ? (
        <Notice tone="danger" accent className="mb-3">
          <NoticeText>{error}</NoticeText>
        </Notice>
      ) : null}

      <RunTable
        label={flow ? `Runs of ${flow.name}` : "Flow runs"}
        columns={{ progress: "Progress", time: "Time", when: "When" }}
        footer={footer}
      >
        {loading && runs.length === 0 ? (
          <RunTableEmpty>
            <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" />
            Loading runs
          </RunTableEmpty>
        ) : shown.length === 0 ? (
          <RunTableEmpty>
            {query
              ? "No runs match your search."
              : status === "active"
                ? "Nothing is running right now."
                : status === "all"
                  ? (flow ? "This flow has not run yet." : "No flow runs yet.")
                  : "No runs match this filter."}
          </RunTableEmpty>
        ) : (
          <FlowRunRows
            runs={shown}
            asks={waiting}
            titleOf={flow ? runTitleForFlowPage : (run) => run.flowName || run.id}
            onStop={setCancelTarget}
            stoppingRunId={cancelling ? cancelTarget?.id : null}
          />
        )}
      </RunTable>

      <CancelRunDialog
        run={cancelTarget}
        busy={cancelling}
        onConfirm={() => void confirmCancel()}
        onClose={() => setCancelTarget(null)}
      />
    </>
  );
}
