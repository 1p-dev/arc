// Flow Runs table (Runs tab of /manage/flows).
//
// Extracted from the old single-page FlowRuns so the Library tab can
// live alongside it in a tabbed layout. Controls (search / status
// filter / refresh) live here because they're runs-specific; the
// parent page owns the tab strip and the PageShell.

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight, Pencil, RefreshCw, Search, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { GatewayContext } from "@/gateway/store";
import { useSession } from "@/contexts/SessionContext";
import { ShapeBadge } from "@/components/flowdown/ShapeBadge";
import {
  useFlowRuns,
  cancelFlowRun,
  type FlowRun,
  type FlowRunStatus,
} from "@/hooks/useFlowRuns";

type StatusFilter = "active" | "completed" | "failed" | "all";

const PAGE_SIZE = 20;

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
  running:        "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))] border-[hsl(var(--status-running)/0.3)]",
  suspended:      "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))] border-[hsl(var(--status-warn)/0.3)]",
  awaiting_child: "bg-brand-icon/12 text-brand-icon border-brand-icon/30",
  completed:      "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] border-[hsl(var(--status-done)/0.3)]",
  failed:         "bg-rose-500/12 text-rose-600 border-rose-500/30",
  stopped:        "bg-slate-500/15 text-slate-700 border-slate-500/30",
  cancelled:      "bg-slate-500/12 text-slate-500 border-slate-500/30",
};

function toWorkspaceRelative(flowPath: string): string {
  const m = flowPath.match(/\/workspaces\/[^/]+\/(.+)$/i);
  return m ? m[1] : flowPath;
}

function formatFlowLocation(flowPath: string, flowName: string): string {
  const m = flowPath.match(/\/workspaces\/([^/]+)\/flows\/([^/]+)\/FLOW\.md$/i);
  if (m) {
    const [, workspace, dir] = m;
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

export interface FlowRunsTableProps {
  onTotalChange?: (total: number) => void;
  projectId?: string;
}

export default function FlowRunsTable({ onTotalChange, projectId }: FlowRunsTableProps) {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { resetChat } = useSession();

  const [filter, setFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [cancelTarget, setCancelTarget] = useState<FlowRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(0);
  // Stops a context-menu-dismissing click from also navigating to the run.
  const menuClosedAtRef = useRef(0);

  useEffect(() => { setPage(0); }, [filter, projectId]);

  const { runs, total, loading, error, refresh } = useFlowRuns({
    projectId,
    status: statusesForFilter(filter),
    limit: PAGE_SIZE,
    offset: page * PAGE_SIZE,
  });

  useEffect(() => {
    onTotalChange?.(total);
  }, [total, onTotalChange]);

  const filtered = useMemo(() => {
    const base = query
      ? runs.filter((r) => {
          const q = query.toLowerCase();
          return (
            r.flowName.toLowerCase().includes(q) ||
            r.flowPath.toLowerCase().includes(q) ||
            (r.currentStep && r.currentStep.toLowerCase().includes(q)) ||
            r.id.toLowerCase().includes(q)
          );
        })
      : runs;
    // Latest run first. The backend already orders by startedAt DESC,
    // but we sort defensively in case a future call path returns
    // unordered data or the page is mixed across status filters.
    return [...base].sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    );
  }, [runs, query]);

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const rangeStart = total === 0 ? 0 : page * PAGE_SIZE + 1;
  const rangeEnd = Math.min(total, page * PAGE_SIZE + runs.length);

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

  const openFlowEditor = useCallback((run: FlowRun) => {
    const sessionKey = `agent:main:aa:${crypto.randomUUID()}`;
    resetChat();
    const relPath = toWorkspaceRelative(run.flowPath);
    const params = new URLSearchParams({
      flowEdit: relPath,
      wsId: run.workspaceId,
      flowName: run.flowName,
    });
    navigate(`/chat/${sessionKey.replaceAll(":", "/")}?${params}`);
  }, [resetChat, navigate]);

  return (
    <>
      <div className="py-3 flex items-center gap-2 flex-wrap">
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
          onClick={() => void refresh()}
          aria-label="Refresh"
          disabled={loading}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {error && (
        <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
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
        <div className="overflow-hidden rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="text-left font-medium px-4 py-3">Flow</th>
                <th className="text-left font-medium px-4 py-3">Status</th>
                <th className="text-left font-medium px-4 py-3">Current step</th>
                <th className="text-left font-medium px-4 py-3">Last run</th>
                <th className="text-left font-medium px-4 py-3">Duration</th>
                <th className="text-left font-medium px-4 py-3">Events</th>
                <th className="w-10 px-4 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => {
                const active = ACTIVE_STATUSES.includes(r.status);
                // One action list drives the ⋮ dropdown and the row's right-click
                // menu; the row click stays the primary "open run" action.
                const rowActions: RowAction[] = [
                  { key: "edit", label: "Edit flow", icon: Pencil, onSelect: () => openFlowEditor(r) },
                ];
                if (active) {
                  rowActions.push({ key: "cancel", label: "Cancel run", icon: X, onSelect: () => setCancelTarget(r) });
                }
                return (
                  <RowActionsContextMenu
                    key={r.id}
                    items={rowActions}
                    onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
                  >
                  <tr
                    className="border-t cursor-pointer hover:bg-muted/30 transition-colors"
                    onClick={() => { if (Date.now() - menuClosedAtRef.current < 200) return; navigate(`/manage/flows/${r.id}`); }}
                  >
                    <td className="px-2 py-1 font-medium">
                      <div className="flex items-center gap-2 max-w-[260px]">
                        <span className="leading-tight truncate">{r.flowName}</span>
                        <ShapeBadge shape={r.shape} className="shrink-0" />
                      </div>
                      <div className="text-[11px] leading-tight text-muted-foreground truncate max-w-[260px]">
                        {formatFlowLocation(r.flowPath, r.flowName)}
                      </div>
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      <Badge variant="outline" className={`${STATUS_CLASS[r.status]} text-[11px] px-1.5 py-0`}>
                        {r.status.replace(/_/g, " ")}
                      </Badge>
                      {r.errorCount > 0 && (
                        <span className="ml-1.5 text-[11px] text-rose-600">
                          {r.errorCount}e
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1 text-muted-foreground truncate max-w-[220px]">
                      {r.currentStep ?? "—"}
                    </td>
                    <td className="px-2 py-1 text-muted-foreground whitespace-nowrap">
                      {formatRelative(r.startedAt)}
                    </td>
                    <td className="px-2 py-1 text-muted-foreground whitespace-nowrap">
                      {formatDuration(r.startedAt, r.completedAt)}
                    </td>
                    <td className="px-2 py-1 text-muted-foreground tabular-nums">
                      {r.eventCount}
                    </td>
                    <td className="px-2 py-1 text-right whitespace-nowrap">
                      <RowActionsDropdown items={rowActions} ariaLabel={`Actions for ${r.flowName}`} />
                    </td>
                  </tr>
                  </RowActionsContextMenu>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {total > 0 && (
        <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {rangeStart}–{rangeEnd} of {total}
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="icon"
              className="h-7 w-7"
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0 || loading}
              aria-label="Previous page"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="tabular-nums">
              {page + 1} / {pageCount}
            </span>
            <Button
              variant="outline"
              size="icon"
              className="h-7 w-7"
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
              disabled={page >= pageCount - 1 || loading}
              aria-label="Next page"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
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
    </>
  );
}
