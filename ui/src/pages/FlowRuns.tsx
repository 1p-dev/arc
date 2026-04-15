// Flow Runs (/manage/flows) -- live + historical list of Flowdown runs.
//
// Feeds from `flowdown.listRuns` and refetches automatically on any
// `flow.run.updated` / `flow.run.cancelled` event from the orchestration
// event stream (~2.5s round-trip). Row click drills into
// `/manage/flows/:runId` (detail page -- built separately).

import { useCallback, useContext, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import PageShell from "@/components/PageShell";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { GatewayContext } from "@/gateway/store";
import {
  useFlowRuns,
  cancelFlowRun,
  type FlowRun,
  type FlowRunStatus,
} from "@/hooks/useFlowRuns";

type StatusFilter = "active" | "completed" | "failed" | "all";

const ACTIVE_STATUSES: FlowRunStatus[] = ["running", "suspended", "awaiting_child"];
const FAILED_STATUSES: FlowRunStatus[] = ["failed"];
const COMPLETED_STATUSES: FlowRunStatus[] = ["completed", "stopped", "cancelled"];

function statusesForFilter(filter: StatusFilter): FlowRunStatus[] | undefined {
  switch (filter) {
    case "active":    return ACTIVE_STATUSES;
    case "completed": return COMPLETED_STATUSES;
    case "failed":    return FAILED_STATUSES;
    case "all":       return undefined;
  }
}

const STATUS_CLASS: Record<FlowRunStatus, string> = {
  running:        "bg-sky-500/15 text-sky-600 border-sky-500/30",
  suspended:      "bg-amber-500/15 text-amber-700 border-amber-500/30",
  awaiting_child: "bg-violet-500/15 text-violet-600 border-violet-500/30",
  completed:      "bg-emerald-500/12 text-emerald-700 border-emerald-500/30",
  failed:         "bg-rose-500/12 text-rose-600 border-rose-500/30",
  stopped:        "bg-slate-500/15 text-slate-700 border-slate-500/30",
  cancelled:      "bg-slate-500/12 text-slate-500 border-slate-500/30",
};

/**
 * Second-line subtitle for a flow row. The flow name is already shown
 * bolded on the line above, so we only surface information that adds
 * context -- typically just the workspace name. When the path is
 * non-standard we fall back to a shortened path (home collapsed to `~`,
 * the openclaw/workspaces prefix abbreviated to `./`).
 */
function formatFlowLocation(flowPath: string, flowName: string): string {
  const m = flowPath.match(/\/workspaces\/([^/]+)\/flows\/([^/]+)\/FLOW\.md$/i);
  if (m) {
    const [, workspace, dir] = m;
    // If the flow dir matches the flow name (the common case), just the
    // workspace reads better -- no redundant echo of the title.
    return dir.toLowerCase() === flowName.toLowerCase() ? workspace : `${workspace} / ${dir}`;
  }
  return flowPath
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^~\/\.openclaw\/workspaces\//, "./")
    .replace(/\/flows\//, "/")
    .replace(/\/FLOW\.md$/i, "");
}

function formatRelative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return "just now";
  const s = Math.floor(diff / 1000);
  if (s < 45) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function formatDuration(startIso: string, endIso: string | null): string {
  const start = new Date(startIso).getTime();
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  const ms = Math.max(0, end - start);
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem === 0 ? `${m}m` : `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM === 0 ? `${h}h` : `${h}h ${remM}m`;
}

export default function FlowRuns() {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);

  const [filter, setFilter] = useState<StatusFilter>("active");
  const [query, setQuery] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [cancelTarget, setCancelTarget] = useState<FlowRun | null>(null);
  const [busy, setBusy] = useState(false);

  const { runs, loading, error, refresh } = useFlowRuns({
    status: statusesForFilter(filter),
    limit: 200,
  });

  const filtered = useMemo(() => {
    if (!query) return runs;
    const q = query.toLowerCase();
    return runs.filter(
      (r) =>
        r.flowName.toLowerCase().includes(q) ||
        r.flowPath.toLowerCase().includes(q) ||
        (r.currentStep && r.currentStep.toLowerCase().includes(q)) ||
        r.id.toLowerCase().includes(q),
    );
  }, [runs, query]);

  const activeCount = runs.filter((r) => ACTIVE_STATUSES.includes(r.status)).length;
  usePageSubtitle(`${filtered.length} run${filtered.length === 1 ? "" : "s"}, ${activeCount} active`);

  const confirmCancel = useCallback(async () => {
    if (!cancelTarget) return;
    setBusy(true);
    const res = await cancelFlowRun(gw, cancelTarget.id, "Cancelled from management page");
    setBusy(false);
    if (res.ok) {
      toast.success("Run cancelled");
      setCancelTarget(null);
      void refresh();
    } else {
      toast.error(res.error ?? "Failed to cancel run");
    }
  }, [cancelTarget, gw, refresh]);

  return (
    <PageShell
      stickyHeader={
        <div className="py-4 flex items-center gap-2 flex-wrap">
          <h1 className="text-xl font-semibold mr-auto">Flows</h1>
          <div className="relative">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              className="pl-8 w-64"
              placeholder="Search flow name, step, run id"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <Select value={filter} onValueChange={(v) => setFilter(v as StatusFilter)}>
            <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="active">Active</SelectItem>
              <SelectItem value="completed">Completed</SelectItem>
              <SelectItem value="failed">Failed</SelectItem>
              <SelectItem value="all">All</SelectItem>
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="icon"
            onClick={() => setShowFilters((v) => !v)}
            aria-label="Toggle filters"
          >
            <SlidersHorizontal className="h-4 w-4" />
          </Button>
          <Button
            variant="outline"
            size="icon"
            onClick={() => void refresh()}
            aria-label="Refresh"
            disabled={loading}
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </div>
      }
    >
      {error && (
        <div className="mb-4 rounded-md border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="py-16 text-center text-sm text-muted-foreground">
          {query
            ? "No runs match your search."
            : filter === "active"
              ? "No active flow runs right now."
              : "No flow runs yet."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-hidden rounded-md border bg-card">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="text-left font-medium px-3 py-2">Flow</th>
                <th className="text-left font-medium px-3 py-2">Status</th>
                <th className="text-left font-medium px-3 py-2">Current step</th>
                <th className="text-left font-medium px-3 py-2">Started</th>
                <th className="text-left font-medium px-3 py-2">Duration</th>
                <th className="text-left font-medium px-3 py-2">Events</th>
                <th className="w-20 px-3 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => {
                const active = ACTIVE_STATUSES.includes(r.status);
                return (
                  <tr
                    key={r.id}
                    className="border-t cursor-pointer hover:bg-muted/30 transition-colors"
                    onClick={() => navigate(`/manage/flows/${r.id}`)}
                  >
                    <td className="px-3 py-2 font-medium">
                      <div>{r.flowName}</div>
                      <div className="text-xs text-muted-foreground truncate max-w-[320px]">
                        {formatFlowLocation(r.flowPath, r.flowName)}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant="outline" className={STATUS_CLASS[r.status]}>
                        {r.status.replace(/_/g, " ")}
                      </Badge>
                      {r.errorCount > 0 && (
                        <span className="ml-2 text-xs text-rose-600">
                          {r.errorCount} error{r.errorCount === 1 ? "" : "s"}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {r.currentStep ?? "—"}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">
                      {formatRelative(r.startedAt)}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">
                      {formatDuration(r.startedAt, r.completedAt)}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground tabular-nums">
                      {r.eventCount}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {active && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCancelTarget(r);
                          }}
                          title="Cancel run"
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {showFilters && (
        <div className="mt-4 text-xs text-muted-foreground">
          (Workspace + flow-name drilldown filters to come.)
        </div>
      )}

      <AlertDialog
        open={!!cancelTarget}
        onOpenChange={(open) => { if (!open) setCancelTarget(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel this flow run?</AlertDialogTitle>
            <AlertDialogDescription>
              {cancelTarget && (
                <>
                  <strong>{cancelTarget.flowName}</strong> started{" "}
                  {formatRelative(cancelTarget.startedAt)}.
                  Cancellation cascades to any child runs.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep running</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void confirmCancel()}
              disabled={busy}
              className="bg-rose-600 hover:bg-rose-700"
            >
              Cancel run
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}
