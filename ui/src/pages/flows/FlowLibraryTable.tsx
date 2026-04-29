// Flow Library table (Library tab of /manage/flows).
//
// Lists every FLOW.md the runtime knows about across every workspace.
// Trigger execution is waiting for the v2 compiled-artifact runner; the
// old interpreter trigger runner has been removed.

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ChevronDown, ChevronRight, Hammer, Pencil, Play, RefreshCw, Search, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import { useJobsApi } from "@/gateway/jobsApi";
import { useSession } from "@/contexts/SessionContext";
import {
  useFlows,
  setTriggerState,
  testFireTrigger,
  killAllTriggers,
  type FlowSummary,
  type FlowTriggerSummary,
} from "@/hooks/useFlows";

type FlowBuildSummary = {
  id: string;
  workspaceId: string;
  flowName: string;
  flowPath: string;
  sourceHash: string | null;
  artifact?: {
    command?: string;
    args?: string[];
    cwd?: string;
  };
  compileReport?: unknown;
  status: "built" | "failed";
  createdAt: string;
};

type CompileProgress = {
  compileId?: string;
  state: "running" | "ready" | "accepted" | "failed";
  message: string;
  errors?: string[];
};

const STATE_CLASS: Record<FlowTriggerSummary["state"], string> = {
  active:   "bg-emerald-500/12 text-emerald-700 border-emerald-500/30",
  draft:    "bg-amber-500/12 text-amber-700 border-amber-500/30",
  disabled: "bg-slate-500/12 text-slate-500 border-slate-500/30",
};

function formatRelative(ms: number | undefined | null): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 0) {
    const f = Math.abs(diff);
    const s = Math.floor(f / 1000);
    if (s < 60) return `in ${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `in ${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `in ${h}h`;
    return `in ${Math.floor(h / 24)}d`;
  }
  const s = Math.floor(diff / 1000);
  if (s < 45) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function describeTrigger(t: FlowTriggerSummary): string {
  const raw = t.declaration;
  if (t.type === "cron") return (raw.schedule as string | undefined) ?? "cron";
  if (t.type === "poller") {
    const probe = (raw.probe as Record<string, unknown> | undefined)?.kind;
    return `poller${probe ? ` (${probe})` : ""}`;
  }
  if (t.type === "event") {
    const filter = raw.filter as Record<string, unknown> | undefined;
    const channel = filter?.channel as string | undefined;
    const mtype = filter?.messageType as string | undefined;
    return `event${channel ? ` · ${channel}` : ""}${mtype ? ` · ${mtype}` : ""}`;
  }
  return t.type;
}

function toWorkspaceRelative(flowPath: string): string {
  const m = flowPath.match(/\/workspaces\/[^/]+\/(.+)$/i);
  return m ? m[1] : flowPath;
}

/** Parent directory of a workspace-relative path. Empty string = workspace root. */
function workspaceDirOf(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i > 0 ? norm.slice(0, i) : "";
}

/** Build the workspace explorer URL for a flow's containing folder. */
function workspaceFolderHref(workspaceId: string, flowPath: string): string {
  const dir = workspaceDirOf(toWorkspaceRelative(flowPath));
  const params = dir ? `?path=${encodeURIComponent(dir)}` : "";
  return `/workspaces/${encodeURIComponent(workspaceId)}${params}`;
}

function decodeText(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.slice(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  return new TextDecoder().decode(bytes);
}

function errorMessage(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollCompileUntilReady(
  gw: GatewayClient,
  compileId: string,
  onProgress?: (progress: CompileProgress) => void,
) {
  const deadline = Date.now() + 10 * 60 * 1000;
  let lastErrors: string[] = [];

  while (Date.now() < deadline) {
    const res = await gw.request("flow.compile.status", { compileId, wait: false });
    if (!res.ok) {
      throw new Error(errorMessage(res.error) ?? "Failed to check compile status");
    }
    const payload = res.payload as {
      compile?: { status?: string; error?: string };
      validation?: { ok?: boolean; errors?: string[]; manifest?: unknown };
    } | undefined;
    const validation = payload?.validation;
    if (validation?.ok) {
      onProgress?.({
        compileId,
        state: "ready",
        message: "Compiler output is ready to accept",
      });
      return payload;
    }

    lastErrors = validation?.errors ?? [];
    onProgress?.({
      compileId,
      state: "running",
      message: payload?.compile?.status === "failed"
        ? (payload.compile.error || "Compiler failed")
        : "Waiting for compiler output",
      errors: lastErrors.filter((message) => !/manifest not found/i.test(message)),
    });
    const manifestExists = Boolean(validation?.manifest);
    const waitingForManifest = lastErrors.some((message) => /manifest not found/i.test(message));
    if (manifestExists && !waitingForManifest) {
      throw new Error(lastErrors.join("; ") || "Compiler output was not acceptable");
    }
    await sleep(3000);
  }

  throw new Error(lastErrors.join("; ") || "Compiler did not finish in time");
}

export interface FlowLibraryTableProps {
  onCountChange?: (count: number) => void;
}

export default function FlowLibraryTable({ onCountChange }: FlowLibraryTableProps) {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const workspaceApi = useJobsApi();
  const { resetChat } = useSession();
  const [searchParams] = useSearchParams();

  const { flows, loading, error, refresh } = useFlows();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [latestBuilds, setLatestBuilds] = useState<Map<string, FlowBuildSummary>>(new Map());
  const [compileProgress, setCompileProgress] = useState<Map<string, CompileProgress>>(new Map());
  const [killConfirm, setKillConfirm] = useState(false);
  const [showDisabled, setShowDisabled] = useState(false);
  const deepLinkedOnce = useRef(false);

  // A flow is "disabled" when it has triggers but none are active. Flows
  // with no triggers are always shown -- those are manual-only and still
  // belong in the library.
  const isDisabledFlow = (f: FlowSummary) =>
    f.triggers.length > 0 && !f.triggers.some((t) => t.state === "active");

  const searchFiltered = useMemo(() => {
    if (!query) return flows;
    const q = query.toLowerCase();
    return flows.filter((f) => {
      if (f.name.toLowerCase().includes(q)) return true;
      if (f.description.toLowerCase().includes(q)) return true;
      if (f.workspaceName.toLowerCase().includes(q)) return true;
      if (f.triggers.some((t) => t.type.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [flows, query]);

  const activeFlows = useMemo(
    () => searchFiltered.filter((f) => !isDisabledFlow(f)),
    [searchFiltered],
  );
  const disabledFlows = useMemo(
    () => searchFiltered.filter(isDisabledFlow),
    [searchFiltered],
  );

  // Primary rendering list (always active). Disabled flows live in a
  // collapsed section below, toggled by the "view N disabled" button.
  const filtered = activeFlows;

  const toggle = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const flowKey = (f: FlowSummary) => `${f.workspaceId}::${f.name}`;

  const updateCompileProgress = useCallback((key: string, progress: CompileProgress | null) => {
    setCompileProgress((prev) => {
      const next = new Map(prev);
      if (progress) next.set(key, progress);
      else next.delete(key);
      return next;
    });
  }, []);

  const refreshBuilds = useCallback(async () => {
    if (gw.status !== "connected") {
      setLatestBuilds(new Map());
      return;
    }
    try {
      const res = await gw.request("flow.builds.list", { limit: 500 });
      if (!res.ok) return;
      const builds = ((res.payload as { builds?: FlowBuildSummary[] } | undefined)?.builds ?? [])
        .filter((build) => build.status === "built");
      const next = new Map<string, FlowBuildSummary>();
      for (const build of builds) {
        const key = `${build.workspaceId}::${build.flowName}`;
        const current = next.get(key);
        if (!current || Date.parse(build.createdAt) > Date.parse(current.createdAt)) {
          next.set(key, build);
        }
      }
      setLatestBuilds(next);
    } catch {
      // Build visibility is helpful, but the flow list should still render if
      // this endpoint is temporarily unavailable during a gateway restart.
    }
  }, [gw]);

  useEffect(() => {
    void refreshBuilds();
  }, [flows.length, refreshBuilds]);

  // Deep-link from the Cron page (/cron -> Flow triggers section):
  // `/manage/flows/library?flow=<name>&ws=<workspaceId>`. Auto-expand
  // the matching row once the flows list has loaded. Runs only once
  // per mount so the user can still collapse it afterwards.
  useEffect(() => {
    if (deepLinkedOnce.current) return;
    if (flows.length === 0) return;
    const flowParam = searchParams.get("flow");
    const wsParam = searchParams.get("ws");
    if (!flowParam || !wsParam) return;
    const key = `${wsParam}::${flowParam}`;
    if (!flows.some((f) => flowKey(f) === key)) return;
    deepLinkedOnce.current = true;
    setExpanded((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    // Scroll into view on the next paint so the table has rendered.
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-flow-row="${CSS.escape(key)}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }, [flows, searchParams]);

  const markBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id); else next.delete(id);
      return next;
    });
  }, []);

  const onToggleTrigger = useCallback(async (t: FlowTriggerSummary) => {
    const target = t.state === "active" ? "disabled" : "active";
    markBusy(t.subscriptionId, true);
    const res = await setTriggerState(gw, t.subscriptionId, target);
    markBusy(t.subscriptionId, false);
    if (res.ok) {
      toast.success(target === "active" ? "Trigger enabled" : "Trigger disabled");
      void refresh();
    } else {
      toast.error(res.error ?? "Failed to change state");
    }
  }, [gw, markBusy, refresh]);

  const onTestFire = useCallback(async (t: FlowTriggerSummary) => {
    markBusy(t.subscriptionId, true);
    const res = await testFireTrigger(gw, t.subscriptionId);
    markBusy(t.subscriptionId, false);
    if (res.ok) {
      toast.success("Test fire dispatched");
      void refresh();
    } else {
      toast.error(res.error ?? "Failed to test-fire");
    }
  }, [gw, markBusy, refresh]);

  const onKillAll = useCallback(async () => {
    setKillConfirm(false);
    const res = await killAllTriggers(gw);
    if (res.ok) {
      toast.success(`Disabled ${res.disabled ?? 0} trigger${res.disabled === 1 ? "" : "s"}`);
      void refresh();
    } else {
      toast.error(res.error ?? "Kill-all failed");
    }
  }, [gw, refresh]);

  const onRunLatestBuild = useCallback(async (f: FlowSummary) => {
    const id = `run:${flowKey(f)}`;
    markBusy(id, true);
    try {
      const res = await gw.request("flow.runs.start", {
        workspaceId: f.workspaceId,
        flowName: f.name,
        input: {},
        agentId: "main",
        triggeredBy: { kind: "manual", ref: "flow-library-run" },
      });
      if (!res.ok) {
        toast.error(errorMessage(res.error) ?? "No accepted build found for this flow");
        return;
      }
      const payload = res.payload as { run?: { id?: string } } | undefined;
      const runId = payload?.run?.id;
      toast.success("Flow run started");
      void refresh();
      void refreshBuilds();
      if (runId) navigate(`/manage/flows/${runId}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start flow run");
    } finally {
      markBusy(id, false);
    }
  }, [gw, markBusy, navigate, refresh]);

  const onCompileAndRun = useCallback(async (f: FlowSummary) => {
    const id = `compile:${flowKey(f)}`;
    const key = flowKey(f);
    markBusy(id, true);
    try {
      toast.info("Compiling flow with the Flowdown compiler");
      updateCompileProgress(key, {
        state: "running",
        message: "Starting compiler session",
      });
      const relativePath = toWorkspaceRelative(f.path);
      const file = await workspaceApi.downloadNamedWorkspaceFile(f.workspaceId, relativePath);
      const sourceText = decodeText(file.contentBase64);
      const started = await gw.request("flow.compile.start", {
        workspaceId: f.workspaceId,
        flowName: f.name,
        flowPath: f.path,
        sourceText,
        agentId: "main",
        wait: false,
      });
      if (!started.ok) {
        throw new Error(errorMessage(started.error) ?? "Failed to start compiler");
      }
      const compile = (started.payload as { compile?: { id?: string } } | undefined)?.compile;
      if (!compile?.id) throw new Error("Compiler did not return a compile id");
      updateCompileProgress(key, {
        compileId: compile.id,
        state: "running",
        message: "Compiler session running",
      });

      await pollCompileUntilReady(gw, compile.id, (progress) => updateCompileProgress(key, progress));

      const accepted = await gw.request("flow.compile.accept", {
        compileId: compile.id,
        wait: false,
        startRun: true,
        input: {},
        agentId: "main",
      });
      if (!accepted.ok) {
        throw new Error(errorMessage(accepted.error) ?? "Compiled build was not accepted");
      }
      updateCompileProgress(key, {
        compileId: compile.id,
        state: "accepted",
        message: "Build accepted and run started",
      });

      const payload = accepted.payload as { run?: { id?: string } } | undefined;
      const runId = payload?.run?.id;
      toast.success("Compiled build accepted and run started");
      void refresh();
      void refreshBuilds();
      if (runId) navigate(`/manage/flows/${runId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to compile and run flow";
      updateCompileProgress(key, {
        state: "failed",
        message,
      });
      toast.error(message);
    } finally {
      markBusy(id, false);
    }
  }, [gw, markBusy, navigate, refresh, refreshBuilds, updateCompileProgress, workspaceApi]);

  const openFlowEditor = useCallback((f: FlowSummary) => {
    const sessionKey = `agent:main:aa:${crypto.randomUUID()}`;
    resetChat();
    const params = new URLSearchParams({
      flowEdit: toWorkspaceRelative(f.path),
      wsId: f.workspaceId,
      flowName: f.name,
    });
    navigate(`/chat/${sessionKey.replaceAll(":", "/")}?${params}`);
  }, [navigate, resetChat]);

  // Bubble count up for the page title without mutating parent state during
  // render.
  useEffect(() => {
    onCountChange?.(flows.length);
  }, [flows.length, onCountChange]);

  const totalTriggers = flows.reduce((n, f) => n + f.triggers.length, 0);
  const activeTriggers = flows.reduce(
    (n, f) => n + f.triggers.filter((t) => t.state === "active").length,
    0,
  );

  return (
    <>
      <div className="py-3 flex items-center gap-2 flex-wrap">
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            className="pl-8 w-64"
            placeholder="Search flow, workspace, trigger type"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="text-xs text-muted-foreground ml-1 whitespace-nowrap">
          {activeTriggers} active · {totalTriggers} total triggers
        </div>
        <div className="flex-1" />
        <Button
          variant="outline"
          size="sm"
          className="text-rose-700 hover:text-rose-700"
          onClick={() => setKillConfirm(true)}
          disabled={totalTriggers === 0}
          title="Disable every trigger system-wide"
        >
          <ShieldAlert className="h-4 w-4 mr-1.5" />
          Kill all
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

      {error && (
        <div className="mb-4 rounded-md border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="py-16 text-center text-sm text-muted-foreground">
          {query ? "No flows match your search." : "No flows defined in any workspace yet."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-hidden rounded-md border bg-card">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-[11px] uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="text-left font-medium px-2 py-1.5 w-6"></th>
                <th className="text-left font-medium px-2 py-1.5">Flow</th>
                <th className="text-left font-medium px-2 py-1.5">Workspace</th>
                <th className="text-left font-medium px-2 py-1.5">Triggers</th>
                <th className="text-left font-medium px-2 py-1.5">Build</th>
                <th className="text-left font-medium px-2 py-1.5">Steps</th>
                <th className="w-10 px-2 py-1.5"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((f) => {
                const key = flowKey(f);
                const isOpen = expanded.has(key);
                return (
                  <FlowRow
                    key={key}
                    rowKey={key}
                    flow={f}
                    open={isOpen}
                    onToggle={() => toggle(key)}
                    onEdit={() => openFlowEditor(f)}
                    onRunLatestBuild={() => void onRunLatestBuild(f)}
                    onCompileAndRun={() => void onCompileAndRun(f)}
                    onToggleTrigger={onToggleTrigger}
                    onTestFire={onTestFire}
                    busyIds={busyIds}
                    latestBuild={latestBuilds.get(key)}
                    compileProgress={compileProgress.get(key)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Disabled-flows expander. A flow is "disabled" when it has
          triggers but none are active. Hidden by default so the list
          reads as "what's firing". */}
      {disabledFlows.length > 0 && (
        <div className="mt-4">
          <button
            type="button"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
            onClick={() => setShowDisabled((v) => !v)}
          >
            {showDisabled
              ? <ChevronDown className="h-3 w-3" />
              : <ChevronRight className="h-3 w-3" />}
            {showDisabled ? "Hide" : "View"} {disabledFlows.length} disabled
          </button>

          {showDisabled && (
            <div className="mt-3 overflow-hidden rounded-md border bg-card opacity-80">
              <table className="w-full text-sm">
                <tbody>
                  {disabledFlows.map((f) => {
                    const key = flowKey(f);
                    const isOpen = expanded.has(key);
                    return (
                      <FlowRow
                        key={key}
                        rowKey={key}
                        flow={f}
                        open={isOpen}
                        onToggle={() => toggle(key)}
                        onEdit={() => openFlowEditor(f)}
                        onRunLatestBuild={() => void onRunLatestBuild(f)}
                        onCompileAndRun={() => void onCompileAndRun(f)}
                        onToggleTrigger={onToggleTrigger}
                        onTestFire={onTestFire}
                        busyIds={busyIds}
                        latestBuild={latestBuilds.get(key)}
                        compileProgress={compileProgress.get(key)}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <AlertDialog open={killConfirm} onOpenChange={setKillConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable every trigger?</AlertDialogTitle>
            <AlertDialogDescription>
              This will disable all {totalTriggers} trigger subscription
              {totalTriggers === 1 ? "" : "s"} across every workspace.
              Flow files are untouched; you can re-enable individual triggers
              or restart the runtime to reload declared states.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void onKillAll()}
              className="bg-rose-600 hover:bg-rose-700"
            >
              Disable all
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

interface FlowRowProps {
  flow: FlowSummary;
  rowKey: string;
  open: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onRunLatestBuild: () => void;
  onCompileAndRun: () => void;
  onToggleTrigger: (t: FlowTriggerSummary) => void | Promise<void>;
  onTestFire: (t: FlowTriggerSummary) => void | Promise<void>;
  busyIds: Set<string>;
  latestBuild?: FlowBuildSummary;
  compileProgress?: CompileProgress;
}

function FlowRow({
  flow,
  rowKey,
  open,
  onToggle,
  onEdit,
  onRunLatestBuild,
  onCompileAndRun,
  onToggleTrigger,
  onTestFire,
  busyIds,
  latestBuild,
  compileProgress,
}: FlowRowProps) {
  const hasDownstream = flow.steps.some(
    (s) => s.runFlows.length + s.runSkills.length + s.runJobs.length > 0,
  );
  const flowBusyKey = `${flow.workspaceId}::${flow.name}`;
  const running = busyIds.has(`run:${flowBusyKey}`);
  const compiling = busyIds.has(`compile:${flowBusyKey}`);
  return (
    <>
      <tr
        data-flow-row={rowKey}
        className={`border-t ${open ? "bg-muted/20" : ""} hover:bg-muted/30 transition-colors cursor-pointer`}
        onClick={onToggle}
      >
        <td className="px-2 py-1.5 text-muted-foreground">
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </td>
        <td className="px-2 py-1.5 font-medium">
          <div className="leading-tight truncate max-w-[260px]">{flow.name}</div>
          {flow.description ? (
            <div className="text-[11px] leading-tight text-muted-foreground truncate max-w-[260px]">
              {flow.description}
            </div>
          ) : (
            <Link
              to={workspaceFolderHref(flow.workspaceId, flow.path)}
              onClick={(e) => e.stopPropagation()}
              className="text-[11px] leading-tight text-primary underline-offset-2 hover:underline truncate max-w-[260px] block font-mono"
              title={toWorkspaceRelative(flow.path)}
            >
              {flow.path.split(/[\\/]/).slice(-3).join("/")}
            </Link>
          )}
        </td>
        <td className="px-2 py-1.5 text-[12px] truncate max-w-[160px]">
          <Link
            to={`/workspaces/${encodeURIComponent(flow.workspaceId)}`}
            onClick={(e) => e.stopPropagation()}
            className="font-medium text-primary underline-offset-2 hover:underline"
            title={`Open ${flow.workspaceName}`}
          >
            {flow.workspaceName}
          </Link>
        </td>
        <td className="px-2 py-1.5">
          {flow.triggers.length === 0 ? (
            <span className="text-[12px] text-muted-foreground">none</span>
          ) : (
            <div className="flex flex-wrap gap-1">
              {flow.triggers.map((t) => (
                <Badge
                  key={t.subscriptionId}
                  variant="outline"
                  className={`${STATE_CLASS[t.state]} text-[11px] px-1.5 py-0 font-mono`}
                >
                  {t.type}
                  {t.state !== "active" ? ` · ${t.state}` : ""}
                </Badge>
              ))}
              {flow.unregisteredTriggerCount > 0 && (
                <Badge
                  variant="outline"
                  className="bg-rose-500/12 text-rose-700 border-rose-500/30 text-[11px] px-1.5 py-0"
                >
                  +{flow.unregisteredTriggerCount} unregistered
                </Badge>
              )}
            </div>
          )}
        </td>
        <td className="px-2 py-1.5">
          <BuildCell build={latestBuild} progress={compileProgress} />
        </td>
        <td className="px-2 py-1.5">
          <span className="inline-flex items-center gap-1">
            <Badge variant="secondary" className="font-mono tabular-nums text-[11px] px-1.5 py-0">
              {flow.stepCount}
            </Badge>
            {hasDownstream && (
              <span className="text-[10px] text-muted-foreground/70">+refs</span>
            )}
          </span>
        </td>
        <td className="px-2 py-1.5 text-right whitespace-nowrap">
          <div className="inline-flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              disabled={running || compiling}
              onClick={(e) => { e.stopPropagation(); onRunLatestBuild(); }}
              title="Run latest accepted build"
              aria-label="Run latest accepted build"
            >
              <Play className={`h-3.5 w-3.5 ${running ? "animate-pulse" : ""}`} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              disabled={running || compiling}
              onClick={(e) => { e.stopPropagation(); onCompileAndRun(); }}
              title="Compile and run"
              aria-label="Compile and run"
            >
              <Hammer className={`h-3.5 w-3.5 ${compiling ? "animate-pulse" : ""}`} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={(e) => { e.stopPropagation(); onEdit(); }}
              title="Edit flow"
              aria-label="Edit flow"
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
          </div>
        </td>
      </tr>
      {open && (
        <tr className="border-t bg-muted/10">
          <td></td>
          <td colSpan={6} className="px-3 py-3 space-y-3">
            {flow.parseError && (
              <div className="rounded border border-rose-500/40 bg-rose-500/8 px-2 py-1.5 text-[12px] text-rose-700">
                Parse error: {flow.parseError}
              </div>
            )}
            {/* 2-col on lg+: Source/Triggers on the left, Build/Steps on the right.
                The blocks fall back to a single column on narrow viewports. */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 items-start">
              <div className="space-y-3 min-w-0">
                <SourceBlock workspaceId={flow.workspaceId} workspaceName={flow.workspaceName} flowPath={flow.path} />
                {flow.triggers.length > 0 && (
                  <TriggersBlock
                    triggers={flow.triggers}
                    busyIds={busyIds}
                    onToggleTrigger={onToggleTrigger}
                    onTestFire={onTestFire}
                  />
                )}
              </div>
              <div className="space-y-3 min-w-0">
                {(latestBuild || compileProgress) && (
                  <BuildBlock build={latestBuild} progress={compileProgress} />
                )}
                {flow.steps.length > 0 && (
                  <StepsBlock steps={flow.steps} workspaceId={flow.workspaceId} />
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Expanded blocks
// ---------------------------------------------------------------------------

function BuildCell({
  build,
  progress,
}: {
  build?: FlowBuildSummary;
  progress?: CompileProgress;
}) {
  if (progress) {
    const cls = progress.state === "failed"
      ? "bg-rose-500/12 text-rose-700 border-rose-500/30"
      : progress.state === "accepted" || progress.state === "ready"
        ? "bg-emerald-500/12 text-emerald-700 border-emerald-500/30"
        : "bg-sky-500/12 text-sky-700 border-sky-500/30";
    return (
      <Badge variant="outline" className={`${cls} text-[11px] px-1.5 py-0`}>
        {progress.state}
      </Badge>
    );
  }
  if (!build) {
    return <span className="text-[12px] text-muted-foreground">none</span>;
  }
  return (
    <div className="leading-tight">
      <Badge variant="outline" className="bg-emerald-500/12 text-emerald-700 border-emerald-500/30 text-[11px] px-1.5 py-0">
        accepted
      </Badge>
      <div className="text-[11px] text-muted-foreground mt-0.5">
        {formatRelative(Date.parse(build.createdAt))}
      </div>
    </div>
  );
}

// Shared block: label + content, no panel. The expanded row's bg-muted/10
// already provides visual separation; nesting borders inside it produces
// panel-on-panel noise.
function DetailBlock({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1.5">
        {label}
      </div>
      <div className="text-[12px]">{children}</div>
    </div>
  );
}

// Two-column key/value grid used inside the detail blocks.
function KV({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={mono ? "font-mono text-foreground min-w-0 truncate" : "text-foreground min-w-0 truncate"}>
        {children}
      </dd>
    </>
  );
}

function BuildBlock({
  build,
  progress,
}: {
  build?: FlowBuildSummary;
  progress?: CompileProgress;
}) {
  const report = isRecord(build?.compileReport) ? build.compileReport : {};
  const runtimeCalls = Array.isArray(report.runtimeCalls)
    ? report.runtimeCalls.filter((value): value is string => typeof value === "string")
    : [];
  const hasReport = typeof report.sourceGaps === "string"
    || typeof report.assumptions === "string"
    || typeof report.secondSweep === "string";

  return (
    <DetailBlock label="Build">
      <div className="space-y-2">
        {progress && (
          <div className={progress.state === "failed" ? "text-rose-700" : "text-muted-foreground"}>
            Compile: {progress.message}
            {progress.compileId ? <span className="font-mono"> · {progress.compileId}</span> : null}
          </div>
        )}
        {progress?.errors && progress.errors.length > 0 && (
          <ul className="text-rose-700 space-y-0.5">
            {progress.errors.slice(0, 3).map((error, index) => (
              <li key={`${index}:${error}`}>{error}</li>
            ))}
          </ul>
        )}
        {build ? (
          <>
            <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1">
              <KV label="Build" mono>{build.id}</KV>
              <KV label="Created">{new Date(build.createdAt).toLocaleString()}</KV>
              {build.sourceHash && <KV label="Source" mono>{build.sourceHash.slice(0, 10)}</KV>}
              {build.artifact && (
                <KV label="Artifact" mono>
                  {[build.artifact.command, ...(build.artifact.args ?? [])].filter(Boolean).join(" ")}
                </KV>
              )}
            </dl>
            {hasReport && (
              <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1 pt-2 border-t border-border/50">
                {typeof report.sourceGaps === "string" && <KV label="Source gaps">{report.sourceGaps}</KV>}
                {typeof report.assumptions === "string" && <KV label="Assumptions">{report.assumptions}</KV>}
                {typeof report.secondSweep === "string" && <KV label="Second sweep">{report.secondSweep}</KV>}
              </dl>
            )}
            {runtimeCalls.length > 0 && (
              <div className="flex items-center gap-1.5 pt-2 border-t border-border/50 flex-wrap">
                <span className="text-muted-foreground">Runtime calls</span>
                {runtimeCalls.map((call) => (
                  <Badge key={call} variant="outline" className="text-[10px] px-1.5 py-0 font-mono">
                    {call}
                  </Badge>
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="text-muted-foreground">No accepted build yet.</div>
        )}
      </div>
    </DetailBlock>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function TriggersBlock({
  triggers,
  busyIds,
  onToggleTrigger,
  onTestFire,
}: {
  triggers: FlowTriggerSummary[];
  busyIds: Set<string>;
  onToggleTrigger: (t: FlowTriggerSummary) => void | Promise<void>;
  onTestFire: (t: FlowTriggerSummary) => void | Promise<void>;
}) {
  return (
    <DetailBlock label="Triggers">
      <div className="divide-y divide-border/50">
        {triggers.map((t) => {
          const busy = busyIds.has(t.subscriptionId);
          const active = t.state === "active";
          return (
            <div
              key={t.subscriptionId}
              className="flex items-center gap-3 py-1.5 first:pt-0 last:pb-0"
            >
              <Badge
                variant="outline"
                className={`${STATE_CLASS[t.state]} text-[11px] px-1.5 py-0 font-mono shrink-0`}
              >
                {t.state}
              </Badge>
              <div className="min-w-0 flex-1">
                <div className="font-mono text-foreground truncate">{describeTrigger(t)}</div>
                <div className="text-[11px] text-muted-foreground truncate">
                  {t.fireCount} fire{t.fireCount === 1 ? "" : "s"}
                  {t.lastFiredAt ? ` · last ${formatRelative(t.lastFiredAt)}` : ""}
                  {t.nextFireAt ? ` · next ${formatRelative(t.nextFireAt)}` : ""}
                  {t.lastError && (
                    <span className="text-rose-600" title={t.lastError}> · {t.lastError}</span>
                  )}
                </div>
              </div>
              <div className="shrink-0 flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  disabled={busy}
                  onClick={() => void onTestFire(t)}
                  title="Test fire"
                  aria-label="Test fire"
                >
                  <Play className="h-3.5 w-3.5" />
                </Button>
                <Switch
                  checked={active}
                  disabled={busy}
                  onCheckedChange={() => void onToggleTrigger(t)}
                  aria-label={active ? "Disable trigger" : "Enable trigger"}
                  title={active ? "Disable" : "Enable"}
                />
              </div>
            </div>
          );
        })}
      </div>
    </DetailBlock>
  );
}

function SourceBlock({
  workspaceId,
  workspaceName,
  flowPath,
}: {
  workspaceId: string;
  workspaceName: string;
  flowPath: string;
}) {
  const rel = toWorkspaceRelative(flowPath);
  return (
    <DetailBlock label="Source">
      <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1">
        <KV label="Workspace">
          <Link
            to={`/workspaces/${encodeURIComponent(workspaceId)}`}
            className="font-medium text-primary underline-offset-2 hover:underline"
          >
            {workspaceName}
          </Link>
        </KV>
        <KV label="File" mono>
          <Link
            to={workspaceFolderHref(workspaceId, flowPath)}
            className="break-all text-primary underline-offset-2 hover:underline"
            title={rel}
          >
            {rel}
          </Link>
        </KV>
      </dl>
    </DetailBlock>
  );
}

function StepsBlock({ steps, workspaceId }: { steps: FlowSummary["steps"]; workspaceId: string }) {
  return (
    <DetailBlock label="Steps">
      <ol className="space-y-1">
        {steps.map((s, i) => {
          const refs = [
            ...s.runFlows.map((n) => ({ kind: "flow", name: n })),
            ...s.runSkills.map((n) => ({ kind: "skill", name: n })),
            ...s.runJobs.map((n) => ({ kind: "job", name: n })),
          ];
          return (
            <li key={`${i}:${s.name}`} className="flex items-start gap-2">
              <span className="tabular-nums text-muted-foreground w-5 text-right">
                {i + 1}.
              </span>
              <span className="flex-1 truncate">{s.name}</span>
              {refs.length > 0 && (
                <span className="flex gap-1 flex-wrap">
                  {refs.map((r, ri) => {
                    const cls = r.kind === "job"
                      ? "bg-violet-500/10 text-violet-700 border-violet-500/30 text-[10px] px-1 py-0"
                      : r.kind === "flow"
                        ? "bg-sky-500/10 text-sky-700 border-sky-500/30 text-[10px] px-1 py-0"
                        : "bg-amber-500/10 text-amber-700 border-amber-500/30 text-[10px] px-1 py-0";
                    // Cross-flow refs assume the same workspace; library deep-link auto-expands the row.
                    const href = r.kind === "flow"
                      ? `/manage/flows/library?flow=${encodeURIComponent(r.name)}&ws=${encodeURIComponent(workspaceId)}`
                      : r.kind === "job"
                        ? "/jobs"
                        : "/skills";
                    return (
                      <Link
                        key={`${ri}:${r.kind}:${r.name}`}
                        to={href}
                        className="no-underline hover:opacity-80"
                        title={`Open ${r.kind} ${r.name}`}
                      >
                        <Badge variant="outline" className={cls}>
                          {r.kind}: {r.name}
                        </Badge>
                      </Link>
                    );
                  })}
                </span>
              )}
              {s.hasWait && (
                <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-mono">WAIT</Badge>
              )}
              {s.hasAskOperator && (
                <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-mono">ASK OP</Badge>
              )}
            </li>
          );
        })}
      </ol>
    </DetailBlock>
  );
}
