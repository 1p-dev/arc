// Flow Library table (Library tab of /manage/flows).
//
// Lists every FLOW.md the runtime knows about across every workspace.
// Trigger execution is waiting for the v2 compiled-artifact runner; the
// old interpreter trigger runner has been removed.

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AlertTriangle, ChevronDown, ChevronRight, Pencil, Play, RefreshCw, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { EntryPointInputDialog } from "./EntryPointInputDialog";
import {
  buildPredatesInputSchema,
  readEntryPointFields,
  REBUILD_FOR_INPUTS_MESSAGE,
  type EntryPointField,
} from "./entry-point-input";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { GatewayContext } from "@/gateway/store";
import { useSession } from "@/contexts/SessionContext";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { ShapeBadge } from "@/components/flowdown/ShapeBadge";
import { EntityProjectsTab } from "@/components/projects/EntityProjectsTab";
import { useProject } from "@/contexts/ProjectContext";
import { isEntityInProject, useProjectLinksState } from "@/hooks/useProjectLinks";
import { reconcileProjectEntities } from "@/monitors/projects";
import type { FlowShape } from "@flowdown/types.js";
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
  /** The build's declared Entry Point parameters. Already returned by
   *  `flow.builds.list` (easyclaw/src/flowdown/builds/registry.ts `rowToBuild`) and
   *  never read here until #583 -- the schema was arriving in this component's
   *  own `latestBuilds` map all along. Null or absent means no Entry Point,
   *  which is what keeps the one-click Run for the flows that have none. */
  entryPointInputSchema?: Record<string, unknown> | null;
  /** #590. Derived per row by `flow.builds.list` from the FLOW.md source,
   *  because a build compiled before 2026-05-22 records neither the schema nor
   *  a compileReport entry point, and is therefore
   *  indistinguishable from a trigger-only flow by its row alone. */
  sourceDeclaresEntryPoint?: boolean;
  status: "built" | "failed";
  createdAt: string;
};

const STATE_CLASS: Record<FlowTriggerSummary["state"], string> = {
  active:   "bg-brand-icon/10 text-brand-icon border-brand-icon/30",
  draft:    "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))] border-[hsl(var(--status-warn)/0.3)]",
  disabled: "bg-muted text-muted-foreground border-border",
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

function providerHref(workspaceId: string, value: string, allProjects: boolean): string {
  const params = new URLSearchParams({ ws: workspaceId, provider: value });
  if (allProjects) params.set("scope", "all");
  return `/manage/flows/providers?${params.toString()}`;
}

function triggerProviderLink(
  trigger: FlowTriggerSummary,
  workspaceId: string,
  allProjects: boolean,
): { label: string; href: string; title: string } | null {
  const raw = trigger.declaration;
  const filter = isRecord(raw.filter) ? raw.filter : {};
  const provider = isRecord(raw.provider) ? raw.provider : null;
  const source = isRecord(raw.source) ? raw.source : null;
  const explicit =
    stringField(raw.providerId) ||
    stringField(provider?.id) ||
    stringField(raw.providerName) ||
    stringField(provider?.name) ||
    stringField(raw.provider) ||
    stringField(raw.sourceProvider);

  if (explicit) {
    return {
      label: explicit,
      href: providerHref(workspaceId, explicit, allProjects),
      title: `Open provider ${explicit}`,
    };
  }

  const eventType =
    stringField(raw.eventType) ||
    stringField(filter.eventType) ||
    stringField(filter.type) ||
    stringField(filter.messageType) ||
    stringField(source?.eventType);

  if (eventType) {
    return {
      label: eventType,
      href: providerHref(workspaceId, eventType, allProjects),
      title: `Find providers that emit ${eventType}`,
    };
  }

  return null;
}

function errorMessage(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function flowKey(f: FlowSummary): string {
  return `${f.workspaceId}::${f.name}`;
}

export interface FlowLibraryTableProps {
  onCountChange?: (count: number) => void;
}

export default function FlowLibraryTable(props: FlowLibraryTableProps) {
  const { ready } = useProject();
  if (!ready) {
    return (
      <div role="status" className="py-16 text-center text-sm text-muted-foreground">
        Loading project scope...
      </div>
    );
  }
  return <ResolvedFlowLibraryTable {...props} />;
}

function ResolvedFlowLibraryTable({ onCountChange }: FlowLibraryTableProps) {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { resetChat } = useSession();
  const [searchParams] = useSearchParams();

  const { flows, loading, error, refresh } = useFlows();
  const {
    enabled: projectsEnabled,
    allProjects: contextAllProjects,
    scopeProjectId,
  } = useProject();
  const allProjects = projectsEnabled && contextAllProjects;
  const {
    membership: projectLinks,
    ready: projectLinksReady,
  } = useProjectLinksState("flow");
  const { query } = useHeaderSearch();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [latestBuilds, setLatestBuilds] = useState<Map<string, FlowBuildSummary>>(new Map());
  const [killConfirm, setKillConfirm] = useState(false);
  // Set when a flow's build declares Entry Point inputs: Run asks for them
  // rather than sending `input: {}` and being refused by #582's gate (#583).
  const [inputPrompt, setInputPrompt] = useState<
    { flow: FlowSummary; fields: EntryPointField[]; schema: unknown; refusal: string | null } | null
  >(null);
  const [showDisabled, setShowDisabled] = useState(false);
  const deepLinkedOnce = useRef(false);

  // A flow is "disabled" when it has triggers but none are active. Flows
  // with no triggers are always shown -- those are manual-only and still
  // belong in the library.
  const isDisabledFlow = (f: FlowSummary) =>
    f.triggers.length > 0 && !f.triggers.some((t) => t.state === "active");

  const selectedProjectScope = scopeProjectId !== undefined;
  const projectScopeAuthoritative = !selectedProjectScope
    || (projectLinksReady && projectLinks !== null);
  const projectFlows = useMemo(() => {
    if (scopeProjectId === undefined) return flows;
    if (!projectLinksReady || projectLinks === null) return [];
    return flows.filter((flow) =>
      isEntityInProject(projectLinks, flowKey(flow), scopeProjectId));
  }, [flows, projectLinks, projectLinksReady, scopeProjectId]);

  const searchFiltered = useMemo(() => {
    if (!query) return projectFlows;
    const q = query.toLowerCase();
    return projectFlows.filter((f) => {
      if (f.name.toLowerCase().includes(q)) return true;
      if (f.description.toLowerCase().includes(q)) return true;
      if (f.workspaceName.toLowerCase().includes(q)) return true;
      if (f.triggers.some((t) => t.type.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [projectFlows, query]);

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

  useEffect(() => {
    if (!projectsEnabled || gw.status !== "connected" || flows.length === 0) return;
    void reconcileProjectEntities(gw, "flow", flows.map(flowKey)).catch(() => undefined);
  }, [flows, gw, projectsEnabled]);

  // Deep-link from the Cron page (/cron -> Flow triggers section):
  // `/manage/flows/library?flow=<name>&ws=<workspaceId>`. Auto-expand
  // the matching row once the flows list has loaded. Runs only once
  // per mount so the user can still collapse it afterwards.
  useEffect(() => {
    if (deepLinkedOnce.current) return;
    if (!projectScopeAuthoritative || projectFlows.length === 0) return;
    const flowParam = searchParams.get("flow");
    const wsParam = searchParams.get("ws");
    if (!flowParam || !wsParam) return;
    const key = `${wsParam}::${flowParam}`;
    if (!projectFlows.some((f) => flowKey(f) === key)) return;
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
  }, [projectFlows, projectScopeAuthoritative, searchParams]);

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
    if (!projectsEnabled || allProjects) {
      const res = await killAllTriggers(gw);
      if (res.ok) {
        toast.success(`Disabled ${res.disabled ?? 0} trigger${res.disabled === 1 ? "" : "s"}`);
        void refresh();
      } else {
        toast.error(res.error ?? "Failed to disable triggers", { duration: Infinity });
      }
      return;
    }

    if (!projectLinksReady || projectLinks === null) {
      toast.error("Project membership is unavailable. Actions stay blocked until it loads.", {
        duration: Infinity,
      });
      return;
    }

    const activeTriggerIds = projectFlows.flatMap((flow) =>
      flow.triggers
        .filter((trigger) => trigger.state === "active")
        .map((trigger) => trigger.subscriptionId),
    );
    if (activeTriggerIds.length === 0) return;

    setBusyIds((previous) => new Set([...previous, ...activeTriggerIds]));
    const results = await Promise.all(
      activeTriggerIds.map(async (id) => ({ id, result: await setTriggerState(gw, id, "disabled") })),
    );
    setBusyIds((previous) => {
      const next = new Set(previous);
      for (const id of activeTriggerIds) next.delete(id);
      return next;
    });

    const failures = results.filter(({ result }) => !result.ok);
    const disabled = results.length - failures.length;
    if (failures.length === 0) {
      toast.success(`Disabled ${disabled} trigger${disabled === 1 ? "" : "s"}`);
    } else {
      const firstError = failures.find(({ result }) => result.error)?.result.error;
      toast.error(
        `Disabled ${disabled} of ${results.length} triggers. ${failures.length} could not be disabled${firstError ? `: ${firstError}` : "."}`,
        { duration: Infinity },
      );
    }
    void refresh();
  }, [allProjects, gw, projectFlows, projectLinks, projectLinksReady, projectsEnabled, refresh]);

  // Build the chat URL for a flow. `autoStart` adds `&autoStart=1` so
  // the chat auto-sends a "start the flow" message once the agent is
  // ready -- used by the llm-stepped Run path. The session key is
  // deterministic per (workspace, flow path) so reopening a flow
  // resumes the same conversation instead of burning a fresh session.
  const openFlowChat = useCallback((f: FlowSummary, opts?: { autoStart?: boolean }) => {
    const slug = `${f.workspaceId}::${toWorkspaceRelative(f.path)}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 120);
    const sessionKey = `agent:main:aa:flow-edit-${slug}`;
    resetChat();
    const params = new URLSearchParams({
      flowEdit: toWorkspaceRelative(f.path),
      wsId: f.workspaceId,
      flowName: f.name,
    });
    if (opts?.autoStart) params.set("autoStart", "1");
    navigate(`/chat/${sessionKey.replaceAll(":", "/")}?${params}`);
  }, [navigate, resetChat]);

  const openFlowEditor = useCallback((f: FlowSummary) => openFlowChat(f), [openFlowChat]);

  /** The start itself. `fromPrompt` decides where a refusal goes: a toast
   *  dismisses itself and takes the only actionable text with it, and that
   *  text names the fields the operator has to fix. */
  const startRun = useCallback(async (
    f: FlowSummary,
    input: Record<string, unknown>,
    fromPrompt: boolean,
  ) => {
    const id = `run:${flowKey(f)}`;
    markBusy(id, true);
    try {
      const res = await gw.request("flow.runs.start", {
        workspaceId: f.workspaceId,
        flowName: f.name,
        input,
        agentId: "main",
        triggeredBy: { kind: "manual", ref: "flow-library-run" },
      });
      if (!res.ok) {
        const message = errorMessage(res.error);
        if (fromPrompt) {
          setInputPrompt((prev) => (prev ? { ...prev, refusal: message ?? "The run was refused." } : prev));
          return;
        }
        toast.error(message ?? "No accepted build found for this flow");
        return;
      }
      const payload = res.payload as { run?: { id?: string } } | undefined;
      const runId = payload?.run?.id;
      setInputPrompt(null);
      toast.success("Flow run started");
      void refresh();
      void refreshBuilds();
      if (runId) navigate(`/manage/flows/${runId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to start flow run";
      if (fromPrompt) {
        setInputPrompt((prev) => (prev ? { ...prev, refusal: message } : prev));
        return;
      }
      toast.error(message);
    } finally {
      markBusy(id, false);
    }
  }, [gw, markBusy, navigate, refresh, refreshBuilds]);

  const onRunLatestBuild = useCallback(async (f: FlowSummary) => {
    // llm-stepped flows have no compiled artifact and no spawned run
    // path -- they run inline inside a chat session via flow_step. Open
    // the flow's chat and tag the URL with autoStart=1 so the agent
    // immediately fires flow_step instead of waiting for the operator
    // to type. agent + state-machine flows go through flow.runs.start.
    if (f.shape === "llm-stepped") {
      toast.info("llm-stepped flow — starting in chat");
      openFlowChat(f, { autoStart: true });
      return;
    }
    // A build with declared Entry Point inputs is asked for, not guessed at:
    // `input: {}` is what #582 refuses, and before #582 it produced a green run
    // that did nothing. A build with none keeps the one click it always had.
    const build = latestBuilds.get(`${f.workspaceId}::${f.name}`);
    // Built before the schema column existed: its manifest says it has an Entry
    // Point but the row has no schema, so starting it would run the trigger
    // branch and report success having done nothing.
    if (build && buildPredatesInputSchema(build)) {
      toast.error(REBUILD_FOR_INPUTS_MESSAGE, { duration: 12_000 });
      return;
    }
    const schema = build?.entryPointInputSchema;
    const fields = readEntryPointFields(schema);
    if (fields) {
      setInputPrompt({ flow: f, fields, schema, refusal: null });
      return;
    }
    await startRun(f, {}, false);
  }, [latestBuilds, openFlowChat, startRun]);

  // Bubble count up for the page title without mutating parent state during
  // render.
  useEffect(() => {
    onCountChange?.(projectFlows.length);
  }, [onCountChange, projectFlows.length]);

  const totalTriggers = projectFlows.reduce((n, f) => n + f.triggers.length, 0);
  const activeTriggers = projectFlows.reduce(
    (n, f) => n + f.triggers.filter((t) => t.state === "active").length,
    0,
  );

  return (
    <>
      <div className="py-3 flex items-center gap-3 flex-wrap">
        <div className="text-xs text-muted-foreground whitespace-nowrap tabular-nums">
          <span className="text-foreground font-semibold">{activeTriggers}</span> active
          <span className="mx-1.5 text-border">·</span>
          {totalTriggers} total
        </div>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => setKillConfirm(true)}
          disabled={activeTriggers === 0 || !projectScopeAuthoritative}
          title={selectedProjectScope
            ? !projectScopeAuthoritative
              ? projectLinksReady
                ? "Project membership is unavailable"
                : "Loading project membership"
              : "Disable every active trigger in the selected project"
            : "Disable every active trigger across all projects"}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-destructive text-destructive-foreground text-sm font-semibold hover:bg-destructive/90 transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <ShieldAlert className="h-4 w-4" strokeWidth={2.25} />
          Disable all
        </button>
        <button
          type="button"
          onClick={() => void refresh()}
          aria-label="Refresh"
          disabled={loading}
          className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {error && (
        <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {selectedProjectScope && !projectLinksReady && (
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          Loading flows for this project…
        </div>
      )}

      {selectedProjectScope && projectLinksReady && projectLinks === null && (
        <div role="status" className="py-16 text-center text-sm text-muted-foreground">
          Project membership is unavailable. Flow actions are blocked until it can be loaded.
        </div>
      )}

      {projectScopeAuthoritative && !loading && filtered.length === 0 && (
        <div className="py-16 text-center text-sm text-muted-foreground">
          {query ? "No flows match your search." : "No flows defined in any workspace yet."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-muted/50 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="text-left px-4 py-3 w-8"></th>
                <th className="text-left px-4 py-3">Flow</th>
                <th className="text-left px-4 py-3">Workspace</th>
                <th className="text-left px-4 py-3">Triggers</th>
                <th className="text-left px-4 py-3">Build</th>
                <th className="text-left px-4 py-3">Steps</th>
                <th className="w-10 px-2 py-3"></th>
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
                    onToggleTrigger={onToggleTrigger}
                    onTestFire={onTestFire}
                    busyIds={busyIds}
                    latestBuild={latestBuilds.get(key)}
                    allProjects={allProjects}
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
            <div className="mt-3 overflow-x-auto rounded-xl border bg-card opacity-80">
              <table className="w-full min-w-[720px] text-sm">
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
                        onToggleTrigger={onToggleTrigger}
                        onTestFire={onTestFire}
                        busyIds={busyIds}
                        latestBuild={latestBuilds.get(key)}
                        allProjects={allProjects}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {inputPrompt && (
        <EntryPointInputDialog
          open
          flowName={inputPrompt.flow.name}
          fields={inputPrompt.fields}
          schema={inputPrompt.schema}
          busy={busyIds.has(`run:${flowKey(inputPrompt.flow)}`)}
          refusal={inputPrompt.refusal}
          onCancel={() => setInputPrompt(null)}
          onSubmit={(input) => void startRun(inputPrompt.flow, input, true)}
        />
      )}

      <AlertDialog open={killConfirm} onOpenChange={setKillConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {projectsEnabled && !allProjects
                ? "Disable all triggers in this project?"
                : "Disable all triggers?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              This will disable {activeTriggers} active trigger subscription
              {activeTriggers === 1 ? "" : "s"} {projectsEnabled && !allProjects
                ? "in the selected project. Triggers in other projects stay active."
                : "across all projects."}{" "}
              Flow files are untouched; you can re-enable individual triggers or restart the
              runtime to reload declared states.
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
  onToggleTrigger: (t: FlowTriggerSummary) => void | Promise<void>;
  onTestFire: (t: FlowTriggerSummary) => void | Promise<void>;
  busyIds: Set<string>;
  latestBuild?: FlowBuildSummary;
  allProjects: boolean;
}

function FlowRow({
  flow,
  rowKey,
  open,
  onToggle,
  onEdit,
  onRunLatestBuild,
  onToggleTrigger,
  onTestFire,
  busyIds,
  latestBuild,
  allProjects,
}: FlowRowProps) {
  const [tab, setTab] = useState<"details" | "projects">("details");
  const hasDownstream = flow.steps.some(
    (s) => s.runFlows.length + s.runSkills.length + s.runJobs.length > 0,
  );
  const flowBusyKey = `${flow.workspaceId}::${flow.name}`;
  const running = busyIds.has(`run:${flowBusyKey}`);
  // Stops a context-menu-dismissing click from also toggling the accordion.
  const menuClosedAtRef = useRef(0);
  // Right-click menu duplicating the prominent inline Run/Edit buttons,
  // which stay where they are.
  const rowActions: RowAction[] = [
    { key: "run", label: running ? "Running..." : "Run latest build", icon: Play, disabled: running, onSelect: onRunLatestBuild },
    { key: "edit", label: "Edit flow", icon: Pencil, onSelect: onEdit },
  ];
  return (
    <>
      <RowActionsContextMenu
        items={rowActions}
        onOpenChange={(o) => { if (!o) menuClosedAtRef.current = Date.now(); }}
      >
      <tr
        data-flow-row={rowKey}
        className={`border-t border-border ${open ? "bg-muted/30" : ""} hover:bg-muted/40 transition-colors cursor-pointer`}
        onClick={() => { if (Date.now() - menuClosedAtRef.current < 200) return; onToggle(); }}
      >
        <td className="px-4 py-4 text-brand-icon">
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </td>
        <td className="px-4 py-4">
          <div className="flex items-center gap-2 max-w-[280px]">
            <span className="text-[15px] font-bold text-foreground truncate leading-tight">{flow.name}</span>
            <ShapeBadge shape={flow.shape} className="shrink-0" />
          </div>
          {flow.description ? (
            <div className="text-[12px] leading-snug text-muted-foreground truncate max-w-[280px] mt-0.5">
              {flow.description}
            </div>
          ) : (
            <Link
              to={workspaceFolderHref(flow.workspaceId, flow.path)}
              onClick={(e) => e.stopPropagation()}
              className="text-[12px] leading-snug text-brand-icon hover:underline truncate max-w-[280px] block font-mono mt-0.5"
              title={toWorkspaceRelative(flow.path)}
            >
              {flow.path.split(/[\\/]/).slice(-3).join("/")}
            </Link>
          )}
        </td>
        <td className="px-4 py-4">
          <Link
            to={`/workspaces/${encodeURIComponent(flow.workspaceId)}`}
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center px-3 py-0.5 rounded-full border border-border text-[12px] font-semibold text-foreground bg-transparent hover:border-brand-icon/40 transition-colors max-w-[180px] truncate"
            title={`Open ${flow.workspaceName}`}
          >
            {flow.workspaceName}
          </Link>
        </td>
        <td className="px-4 py-4">
          {flow.triggers.length === 0 ? (
            <span className="text-[12px] text-muted-foreground">none</span>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {flow.triggers.map((t) => (
                <Badge
                  key={t.subscriptionId}
                  variant="outline"
                  className={`${STATE_CLASS[t.state]} text-[12px] px-2.5 py-0.5`}
                >
                  {t.type}
                  {t.state !== "active" ? ` · ${t.state}` : ""}
                </Badge>
              ))}
              {flow.unregisteredTriggerCount > 0 && (
                <Badge
                  variant="outline"
                  className="bg-destructive/12 text-destructive border-destructive/30 text-[12px] px-2.5 py-0.5"
                >
                  +{flow.unregisteredTriggerCount} unregistered
                </Badge>
              )}
            </div>
          )}
        </td>
        <td className="px-4 py-4">
          <BuildCell
            build={latestBuild}
            hasTriggers={flow.triggers.length > 0}
            shape={flow.shape}
          />
        </td>
        <td className="px-4 py-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-flex items-center justify-center min-w-[28px] h-6 px-2 rounded-full bg-muted text-foreground text-[12px] font-bold tabular-nums">
              {flow.stepCount}
            </span>
            {hasDownstream && (
              <span className="text-[11px] text-muted-foreground/70">+refs</span>
            )}
          </span>
        </td>
        <td className="px-4 py-4 text-right whitespace-nowrap">
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              disabled={running}
              onClick={(e) => { e.stopPropagation(); onRunLatestBuild(); }}
              title="Run latest accepted build"
              aria-label="Run latest accepted build"
              className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20 transition-colors disabled:opacity-50"
            >
              <Play className={`h-4 w-4 ${running ? "animate-pulse" : ""}`} strokeWidth={2.25} />
            </button>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onEdit(); }}
              title="Edit flow"
              aria-label="Edit flow"
              className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-brand-icon/10 text-brand-icon hover:bg-brand-icon/20 transition-colors"
            >
              <Pencil className="h-4 w-4" strokeWidth={2.25} />
            </button>
          </div>
        </td>
      </tr>
      </RowActionsContextMenu>
      {open && (
        <tr className="border-t border-border bg-muted/20">
          <td></td>
          <td colSpan={6} className="px-4 py-5">
            <div className="rounded-lg border border-border bg-card p-5 shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.10)] space-y-4">
              <div className="flex gap-1 border-b border-border pb-2">
                <Button size="sm" variant={tab === "details" ? "secondary" : "ghost"} onClick={() => setTab("details")}>Details</Button>
                <Button size="sm" variant={tab === "projects" ? "secondary" : "ghost"} onClick={() => setTab("projects")}>Projects</Button>
              </div>
              {tab === "projects" ? (
                <EntityProjectsTab entityType="flow" entityId={rowKey} entityLabel={`flow '${flow.name}'`} />
              ) : (
                <>
              <MetaStrip workspaceId={flow.workspaceId} flowPath={flow.path} build={latestBuild} />
              {flow.parseError && (
                <div className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/12 px-3 py-2.5 text-[12px] text-destructive">
                  <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" strokeWidth={2.25} />
                  <span><span className="font-semibold">Parse error:</span> {flow.parseError}</span>
                </div>
              )}
              {!latestBuild && flow.triggers.length > 0 && flow.shape === "state-machine" && (
                <div className="flex items-start gap-2 rounded-xl border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-3 py-2.5 text-[12px] text-[hsl(var(--status-warn))]">
                  <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" strokeWidth={2.25} />
                  <span>No accepted build yet. Compile and accept the flow before triggers will execute.</span>
                </div>
              )}
              <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <div className="space-y-4 min-w-0">
                  {flow.triggers.length > 0 && (
                    <TriggersBlock
                      workspaceId={flow.workspaceId}
                      triggers={flow.triggers}
                      busyIds={busyIds}
                      onToggleTrigger={onToggleTrigger}
                      onTestFire={onTestFire}
                      shape={flow.shape}
                      allProjects={allProjects}
                    />
                  )}
                  {latestBuild && (
                    <BuildBlock build={latestBuild} />
                  )}
                </div>
                <div className="min-w-0">
                  {flow.steps.length > 0 && (
                    <StepsBlock steps={flow.steps} workspaceId={flow.workspaceId} />
                  )}
                </div>
              </div>
                </>
              )}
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
  hasTriggers,
  shape,
}: {
  build?: FlowBuildSummary;
  hasTriggers: boolean;
  shape: FlowShape;
}) {
  if (!build) {
    // Only state-machine flows compile to a build artifact; agent and
    // llm-stepped flows run on the agent runtime directly, so flagging
    // them as "needs build" is misleading.
    if (hasTriggers && shape === "state-machine") {
      return (
        <Badge
          variant="outline"
          className="bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))] border-[hsl(var(--status-warn)/0.3)] text-[11px] px-1.5 py-0 gap-1"
          title="Triggers will not fire until a build is accepted"
        >
          <AlertTriangle className="h-3 w-3" />
          needs build
        </Badge>
      );
    }
    return <span className="text-[12px] text-muted-foreground">—</span>;
  }
  return (
    <div className="leading-tight">
      <Badge variant="outline" className="bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] border-[hsl(var(--status-done)/0.3)] text-[11px] px-1.5 py-0">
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
      <div className="text-[10px] uppercase tracking-[0.08em] text-muted-foreground/80 mb-1.5 font-medium">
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

function BuildBlock({ build }: { build?: FlowBuildSummary }) {
  if (!build) return null;
  const report = isRecord(build.compileReport) ? build.compileReport : {};
  const runtimeCalls = Array.isArray(report.runtimeCalls)
    ? report.runtimeCalls.filter((value): value is string => typeof value === "string")
    : [];
  const artifactCmd = build.artifact
    ? [build.artifact.command, ...(build.artifact.args ?? [])].filter(Boolean).join(" ")
    : null;
  const notes: Array<{ label: string; value: string }> = [];
  if (typeof report.sourceGaps === "string") notes.push({ label: "Source gaps", value: report.sourceGaps });
  if (typeof report.assumptions === "string") notes.push({ label: "Assumptions", value: report.assumptions });
  if (typeof report.secondSweep === "string") notes.push({ label: "Second sweep", value: report.secondSweep });

  return (
    <DetailBlock label="Build">
      <div className="space-y-1.5">
        <div className="flex items-center gap-2 flex-wrap font-mono text-[11px] min-w-0">
          <span className="text-muted-foreground/70">id</span>
          <span className="truncate min-w-0 max-w-full" title={build.id}>{build.id}</span>
          {artifactCmd && (
            <>
              <span className="text-border">·</span>
              <span className="text-muted-foreground/70">artifact</span>
              <span className="truncate min-w-0 max-w-full" title={artifactCmd}>{artifactCmd}</span>
            </>
          )}
        </div>
        {runtimeCalls.length > 0 && (
          <div className="flex items-center gap-1 flex-wrap">
            <span className="text-[11px] text-muted-foreground/70 mr-1">runtime calls</span>
            {runtimeCalls.map((call) => (
              <Badge key={call} variant="outline" className="text-[10px] px-1.5 py-0 font-mono">
                {call}
              </Badge>
            ))}
          </div>
        )}
        {notes.length > 0 && (
          <dl className="text-[11px] grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
            {notes.map((n) => (
              <KV key={n.label} label={n.label}>{n.value}</KV>
            ))}
          </dl>
        )}
      </div>
    </DetailBlock>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function TriggersBlock({
  workspaceId,
  triggers,
  busyIds,
  onToggleTrigger,
  onTestFire,
  shape,
  allProjects,
}: {
  workspaceId: string;
  triggers: FlowTriggerSummary[];
  busyIds: Set<string>;
  onToggleTrigger: (t: FlowTriggerSummary) => void | Promise<void>;
  onTestFire: (t: FlowTriggerSummary) => void | Promise<void>;
  shape: FlowShape;
  allProjects: boolean;
}) {
  // llm-stepped flows can't be fired from a trigger -- they need a driver
  // session to run flow_step against, which a cron/event handler doesn't
  // have. Disable test-fire with a clear tooltip rather than producing the
  // backend's misleading "no accepted build" error.
  const triggersUnfireable = shape === "llm-stepped";
  return (
    <DetailBlock label="Triggers">
      <div className="space-y-1.5">
        {triggers.map((t) => {
          const busy = busyIds.has(t.subscriptionId);
          const active = t.state === "active";
          const providerLink = triggerProviderLink(t, workspaceId, allProjects);
          return (
            <div
              key={t.subscriptionId}
              className="rounded border border-border/60 bg-background/50"
            >
              <div className="flex items-center gap-3 px-2.5 py-1.5">
                <Badge
                  variant="outline"
                  className={`${STATE_CLASS[t.state]} text-[11px] px-1.5 py-0 font-mono shrink-0`}
                >
                  {t.state}
                </Badge>
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-foreground truncate">{describeTrigger(t)}</div>
                  <div className="text-[11px] text-muted-foreground truncate">
                    {providerLink && (
                      <>
                        <Link
                          to={providerLink.href}
                          className="text-primary underline-offset-2 hover:underline"
                          title={providerLink.title}
                        >
                          {providerLink.label}
                        </Link>
                        <span className="mx-1.5 text-border">·</span>
                      </>
                    )}
                    <span className="tabular-nums">{t.fireCount}</span> fire{t.fireCount === 1 ? "" : "s"}
                    {t.lastFiredAt && (
                      <>
                        <span className="mx-1.5 text-border">·</span>
                        last {formatRelative(t.lastFiredAt)}
                      </>
                    )}
                    {t.nextFireAt && (
                      <>
                        <span className="mx-1.5 text-border">·</span>
                        next {formatRelative(t.nextFireAt)}
                      </>
                    )}
                  </div>
                </div>
                <div className="shrink-0 flex items-center gap-2">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    disabled={busy || triggersUnfireable}
                    onClick={() => void onTestFire(t)}
                    title={triggersUnfireable
                      ? "llm-stepped flows need a chat session to drive them; triggers can't fire them directly"
                      : "Test fire"}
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
              {t.lastError && (
                <div className="border-t border-rose-500/20 bg-rose-500/8 px-2.5 py-1.5 text-[11px] text-rose-700 flex items-start gap-1.5">
                  <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
                  <span className="min-w-0 break-words">{t.lastError}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </DetailBlock>
  );
}

function MetaStrip({
  workspaceId,
  flowPath,
  build,
}: {
  workspaceId: string;
  flowPath: string;
  build?: FlowBuildSummary;
}) {
  const rel = toWorkspaceRelative(flowPath);
  return (
    <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px] text-muted-foreground">
      <Link
        to={workspaceFolderHref(workspaceId, flowPath)}
        className="font-mono hover:text-primary hover:underline underline-offset-2 truncate min-w-0 max-w-full"
        title={rel}
      >
        {rel}
      </Link>
      {build && (
        <>
          <span className="text-border">·</span>
          <span>
            Built <span className="text-foreground">{formatRelative(Date.parse(build.createdAt))}</span>
          </span>
          {build.sourceHash && (
            <>
              <span className="text-border">·</span>
              <span className="font-mono">
                <span className="text-muted-foreground/70">source </span>
                <span className="text-foreground">{build.sourceHash.slice(0, 10)}</span>
              </span>
            </>
          )}
        </>
      )}
    </div>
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
                      ? "bg-brand-icon/12 text-brand-icon border-brand-icon/30 text-[10px] px-1 py-0"
                      : r.kind === "flow"
                        ? "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))] border-[hsl(var(--status-running)/0.3)] text-[10px] px-1 py-0"
                        : "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))] border-[hsl(var(--status-warn)/0.3)] text-[10px] px-1 py-0";
                    // Cross-flow refs assume the same workspace; library deep-link auto-expands the row.
                    const href = r.kind === "flow"
                      ? `/manage/flows/library?flow=${encodeURIComponent(r.name)}&ws=${encodeURIComponent(workspaceId)}`
                      : r.kind === "job"
                        ? "/jobs"
                        : "/admin/skills";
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
