import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, FolderOpen, Loader2, Pencil, Play, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useJobsApi } from "@/gateway/jobsApi";
import { FlowCanvas, type FlowCanvasHandle } from "@/components/flowdown/FlowCanvas";
import { FlowDetailPanel } from "@/components/flowdown/FlowDetailPanel";
import { FlowBreadcrumbs } from "@/components/flowdown/FlowBreadcrumbs";
import { useFlowdownFile } from "@/components/flowdown/useFlowdownFile";
import { useFlowdownLintAndCaps } from "@/components/flowdown/useFlowdownLintAndCaps";
import { panelCommandBus } from "@/components/flowdown/panelCommandBus";
import { flowdownContextBus } from "@/components/flowdown/flowdownContextBus";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { QuietScroller } from "@/components/QuietScroller";
import {
  useFlows,
  setTriggerState,
  testFireTrigger,
  type FlowTriggerSummary,
} from "@/hooks/useFlows";
import {
  useRightPanel,
  type FlowdownStackFrame,
  type PreviewMode,
} from "@/components/right-panel/RightPanelContext";
import type { FlowAssumption, FlowStep } from "@flowdown/types.js";
import "@/components/flowdown/flowdown.css";

// ---------------------------------------------------------------------------
// FlowdownPane -- visualiser + lint + detail panel host
// ---------------------------------------------------------------------------
//
// Renders a .flow.md file as a card-and-line graph. The selected step
// (stored in right-panel context) is the step that the currently-
// selected CARD belongs to. Card-level selection is a UI-only concern
// (local state); step-level selection is shared so the LLM, the bus,
// the engine, etc can all see which step the operator is focused on.

interface FlowdownPaneProps {
  frame: FlowdownStackFrame;
  mode: PreviewMode;
  onClose: () => void;
}

type InfoTab = "about" | "triggers" | "lint" | "requires";

const INFO_TAB_LABELS: Record<InfoTab, string> = {
  about: "About",
  triggers: "Triggers",
  lint: "Lint",
  requires: "Requires",
};

function FlowInfoTabs({
  active,
  onSelect,
  triggerCount,
  aggregateTriggerState,
  lintErrorCount,
  lintWarningCount,
  requiresMissing,
}: {
  active: InfoTab | null;
  onSelect: (tab: InfoTab) => void;
  triggerCount: number;
  aggregateTriggerState: "active" | "draft" | "disabled" | null;
  lintErrorCount: number;
  lintWarningCount: number;
  requiresMissing: number;
}) {
  const tabs: InfoTab[] = ["about", "triggers", "lint", "requires"];
  const badgeFor = (tab: InfoTab): { text: string; severity: "info" | "warn" | "error" } | null => {
    if (tab === "triggers") {
      if (triggerCount === 0) return null;
      const severity = aggregateTriggerState === "disabled"
        ? "warn"
        : aggregateTriggerState === "active"
          ? "info"
          : "info";
      return { text: String(triggerCount), severity };
    }
    if (tab === "lint") {
      const total = lintErrorCount + lintWarningCount;
      if (total === 0) return null;
      return { text: String(total), severity: lintErrorCount > 0 ? "error" : "warn" };
    }
    if (tab === "requires") {
      if (requiresMissing === 0) return null;
      return { text: String(requiresMissing), severity: "warn" };
    }
    return null;
  };
  return (
    <>
      {tabs.map((tab) => {
        const badge = badgeFor(tab);
        const isActive = active === tab;
        return (
          <button
            key={tab}
            type="button"
            className="fd-tb-tab"
            data-active={isActive ? "true" : "false"}
            onClick={() => onSelect(tab)}
            aria-pressed={isActive}
            title={INFO_TAB_LABELS[tab]}
          >
            {INFO_TAB_LABELS[tab]}
            {badge && (
              <span className="fd-tb-tab-badge" data-severity={badge.severity}>
                {badge.text}
              </span>
            )}
          </button>
        );
      })}
    </>
  );
}

// Short description for a live trigger subscription. Shown in the
// structured trigger list inside the info panel -- prefers concrete
// details (schedule / channel) over the raw type string.
function describeTrigger(t: FlowTriggerSummary): string {
  const raw = t.declaration;
  if (t.type === "cron") return `cron · ${(raw.schedule as string | undefined) ?? "—"}`;
  if (t.type === "poller") {
    const probe = (raw.probe as Record<string, unknown> | undefined)?.kind;
    return `poller${probe ? ` · ${probe}` : ""}`;
  }
  if (t.type === "event") {
    const filter = raw.filter as Record<string, unknown> | undefined;
    const channel = filter?.channel as string | undefined;
    const mtype = filter?.messageType as string | undefined;
    return `event${channel ? ` · ${channel}` : ""}${mtype ? ` · ${mtype}` : ""}`;
  }
  return t.type;
}

// Remove any fenced ```json ... ``` block from trigger prose. The
// structured trigger list already renders the declaration, so the
// raw JSON is duplication noise; what remains is the author's
// human-written context ("Fires every weekday at 9am to ...").
function stripFencedJson(text: string): string {
  return text
    .replace(/```json[^`]*```/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Workspace explorer URL helpers used by the info panel.
// `workspaceFolderHref` opens the explorer at the file's containing folder
// (no preview). `workspaceFileHref` also passes `?file=<path>` so the
// explorer auto-opens the file in its preview pane on load.
function workspaceFolderHref(workspaceId: string, relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  const dir = i > 0 ? norm.slice(0, i) : "";
  const params = dir ? `?path=${encodeURIComponent(dir)}` : "";
  return `/workspaces/${encodeURIComponent(workspaceId)}${params}`;
}
function workspaceFileHref(workspaceId: string, relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  return `/workspaces/${encodeURIComponent(workspaceId)}?file=${encodeURIComponent(norm)}`;
}

function formatRel(ms: number | undefined | null): string {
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

export default function FlowdownPane({ frame, mode, onClose }: FlowdownPaneProps) {
  const {
    flowdownTarget,
    popFlowdownSubflow,
    pushFlowdownSubflow,
    setFlowdownSelectedStep,
    setFlowdownFlowName,
    setFlowdownShape,
  } = useRightPanel();

  const navigate = useNavigate();
  const gateway = useGateway();
  const jobsApi = useJobsApi();
  const canvasRef = useRef<FlowCanvasHandle>(null);
  const [zoom, setZoom] = useState(1);
  const [assumptionsOpen, setAssumptionsOpen] = useState(false);
  const [questionsOpen, setQuestionsOpen] = useState(true);
  const [activeInfoTab, setActiveInfoTab] = useState<InfoTab | null>(null);
  const [fileRevision, setFileRevision] = useState(0);
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);

  const { parsedFlow, flowGraph, rawContent, loading, error, diff, refresh } = useFlowdownFile(
    frame.workspaceId,
    frame.path,
  );

  // Live trigger subs for this flow. useFlows fetches all flows but is
  // cheap (single runtime call walking parsed files); filtering locally
  // avoids adding a bespoke hook. Used both for the info icon's state
  // dot and for the structured trigger list inside the info panel.
  const { flows: allFlows, refresh: refreshFlows } = useFlows();
  const flowTriggers = useMemo<FlowTriggerSummary[]>(() => {
    if (!parsedFlow) return [];
    const match = allFlows.find(
      (f) => f.workspaceId === frame.workspaceId && f.name === parsedFlow.name,
    );
    return match?.triggers ?? [];
  }, [allFlows, frame.workspaceId, parsedFlow]);

  // Aggregate trigger state powers the icon dot colour.
  //   "active"   -- at least one trigger active
  //   "draft"    -- no active, at least one draft
  //   "disabled" -- all disabled
  //   null       -- no registered triggers for this flow
  const aggregateTriggerState = useMemo<"active" | "draft" | "disabled" | null>(() => {
    if (flowTriggers.length === 0) return null;
    if (flowTriggers.some((t) => t.state === "active")) return "active";
    if (flowTriggers.some((t) => t.state === "draft")) return "draft";
    return "disabled";
  }, [flowTriggers]);

  const [triggerBusyIds, setTriggerBusyIds] = useState<Set<string>>(new Set());
  const markTriggerBusy = useCallback((id: string, busy: boolean) => {
    setTriggerBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id); else next.delete(id);
      return next;
    });
  }, []);
  const onToggleTrigger = useCallback(async (t: FlowTriggerSummary) => {
    const target = t.state === "active" ? "disabled" : "active";
    markTriggerBusy(t.subscriptionId, true);
    const res = await setTriggerState(gateway, t.subscriptionId, target);
    markTriggerBusy(t.subscriptionId, false);
    if (res.ok) {
      toast.success(target === "active" ? "Trigger enabled" : "Trigger disabled");
      void refreshFlows();
    } else {
      toast.error(res.error ?? "Failed to change state");
    }
  }, [gateway, markTriggerBusy, refreshFlows]);
  const onTestFireTrigger = useCallback(async (t: FlowTriggerSummary) => {
    markTriggerBusy(t.subscriptionId, true);
    const res = await testFireTrigger(gateway, t.subscriptionId);
    markTriggerBusy(t.subscriptionId, false);
    if (res.ok) {
      toast.success("Test fire dispatched");
      void refreshFlows();
    } else {
      toast.error(res.error ?? "Failed to test-fire");
    }
  }, [gateway, markTriggerBusy, refreshFlows]);

  // ---- Lint + capability check ----
  useEffect(() => {
    if (parsedFlow) setFileRevision((r) => r + 1);
  }, [parsedFlow]);

  const { lint, capabilities } = useFlowdownLintAndCaps(
    frame.workspaceId,
    frame.path,
    fileRevision,
  );

  // Flat list of lint issues (errors + warnings) for the info-panel
  // banner. Keeps the step context so operators can see "which step
  // is broken" at a glance without expanding per-card details.
  const lintIssues = useMemo<{ rule: string; message: string; status: "error" | "warning"; step?: string | null; line?: number | null }[]>(() => {
    if (!lint) return [];
    const out: { rule: string; message: string; status: "error" | "warning"; step?: string | null; line?: number | null }[] = [];
    const push = (r: { rule: string; message: string; status: string; step?: string | null; line?: number | null }) => {
      if (r.status !== "error" && r.status !== "warning") return;
      out.push({
        rule: r.rule,
        message: r.message,
        status: r.status as "error" | "warning",
        step: r.step,
        line: r.line,
      });
    };
    for (const r of lint.pass1.results) push(r);
    for (const r of lint.pass2.results) push(r);
    return out;
  }, [lint]);

  const lintErrorCount = lintIssues.filter((i) => i.status === "error").length;
  const lintWarningCount = lintIssues.filter((i) => i.status === "warning").length;

  const lintByStep = useMemo(() => {
    const map = new Map<string, { rule: string; message: string; fix?: string | null }[]>();
    if (!lint) return map;
    const push = (entry: { step?: string | null; rule: string; message: string; fix?: string | null; status: string }) => {
      if (entry.status !== "error" && entry.status !== "warning") return;
      if (!entry.step) return;
      const existing = map.get(entry.step) ?? [];
      existing.push({ rule: entry.rule, message: entry.message, fix: entry.fix });
      map.set(entry.step, existing);
    };
    for (const r of lint.pass1.results) push(r);
    for (const r of lint.pass2.results) push(r);
    return map;
  }, [lint]);

  const q1Questions = useMemo(() => {
    if (!lint) return [];
    const out: { step: string; message: string }[] = [];
    for (const r of lint.pass2.results) {
      if (r.rule === "Q1" && r.status === "warning" && r.step) {
        out.push({ step: r.step, message: r.message });
      }
    }
    return out;
  }, [lint]);

  const requireAvailability = useMemo(() => {
    const map = new Map<string, boolean>();
    if (!capabilities) return map;
    for (const entry of capabilities.declared) map.set(entry.id, entry.available);
    return map;
  }, [capabilities]);

  const unusedRequires = useMemo(() => {
    const set = new Set<string>();
    if (!lint || !parsedFlow) return set;
    for (const r of lint.pass1.results) {
      if (r.rule === "C1" && (r.status === "warning" || r.status === "error")) {
        const msg = r.message.toLowerCase();
        for (const req of parsedFlow.requires) {
          if (msg.includes(req.name.toLowerCase()) || msg.includes(req.id.toLowerCase())) {
            set.add(req.id);
          }
        }
      }
    }
    return set;
  }, [lint, parsedFlow]);

  // Keep the frame's flowName in sync with the parsed flow header
  useEffect(() => {
    if (!parsedFlow?.name) return;
    if (parsedFlow.name === frame.flowName) return;
    setFlowdownFlowName(parsedFlow.name);
  }, [parsedFlow?.name, frame.flowName, setFlowdownFlowName]);

  // Keep the frame's v6 shape in sync (drives the breadcrumb shape badge). Source
  // it from the flow registry entry, which carries the canonical shape.
  useEffect(() => {
    if (!parsedFlow?.name) return;
    const match = allFlows.find(
      (f) => f.workspaceId === frame.workspaceId && f.name === parsedFlow.name,
    );
    const shape = match?.shape ?? null;
    if (shape === frame.shape) return;
    setFlowdownShape(shape);
  }, [allFlows, frame.workspaceId, frame.shape, parsedFlow?.name, setFlowdownShape]);

  const stack = useMemo(() => flowdownTarget?.stack ?? [frame], [flowdownTarget?.stack, frame]);

  // ---- Selection ----
  // Clicking a card selects it AND selects its owning step at the context
  // level. Clicking empty canvas deselects both. Clicking the same card
  // is a no-op (the canvas handles panning).
  const handleSelectCard = useCallback(
    (cardId: string | null) => {
      setSelectedCardId(cardId);
      if (!cardId) {
        setFlowdownSelectedStep(null);
        return;
      }
      const card = flowGraph?.cardById.get(cardId);
      if (card) setFlowdownSelectedStep(card.stepName);
    },
    [flowGraph, setFlowdownSelectedStep],
  );

  // Resolve the step the detail panel should show. If a card is selected,
  // use that card's step; else fall back to whatever frame.selectedStep
  // has (e.g. set by the LLM's focus_step command).
  const selectedStep: FlowStep | null = useMemo(() => {
    if (!parsedFlow) return null;
    const name = selectedCardId
      ? flowGraph?.cardById.get(selectedCardId)?.stepName
      : frame.selectedStep;
    if (!name) return null;
    return parsedFlow.steps.find((s) => s.name === name) ?? null;
  }, [parsedFlow, flowGraph, selectedCardId, frame.selectedStep]);

  // Drop card selection if it points at a step that no longer exists
  // (e.g. LLM deleted the step).
  useEffect(() => {
    if (!selectedCardId || !flowGraph) return;
    if (!flowGraph.cardById.has(selectedCardId)) setSelectedCardId(null);
  }, [flowGraph, selectedCardId]);

  // ---- Publish state to context bus (LLM visibility) ----
  useEffect(() => {
    if (!parsedFlow) return;

    const issuesByStep: Record<string, Array<{ rule: string; message: string }>> = {};
    lintByStep.forEach((entries, stepName) => {
      issuesByStep[stepName] = entries.map((e) => ({ rule: e.rule, message: e.message }));
    });

    const flowLevel: Array<{ rule: string; message: string }> = [];
    if (lint) {
      for (const r of lint.pass1.results) {
        if ((r.status === "error" || r.status === "warning") && !r.step) {
          flowLevel.push({ rule: r.rule, message: r.message });
        }
      }
      for (const r of lint.pass2.results) {
        if ((r.status === "error" || r.status === "warning") && !r.step) {
          flowLevel.push({ rule: r.rule, message: r.message });
        }
      }
    }

    flowdownContextBus.publish({
      flowName: parsedFlow.name || frame.flowName,
      flowPath: frame.path,
      workspaceId: frame.workspaceId,
      parentFlows: stack.slice(0, -1).map((f) => f.flowName),
      selectedStep: selectedStep?.name ?? null,
      capabilities: capabilities
        ? {
            ready: capabilities.ready,
            missing: capabilities.missing,
            declared: capabilities.declared.map((d) => ({
              id: d.id,
              available: d.available,
              description: d.description,
            })),
            implicit: capabilities.implicit.map((d) => ({
              id: d.id,
              available: d.available,
              description: d.description,
            })),
          }
        : null,
      lint: lint
        ? {
            result: lint.result,
            errors: lint.errors,
            warnings: lint.warnings,
            issuesByStep,
            flowLevel,
          }
        : null,
    });
  }, [
    parsedFlow,
    frame.flowName,
    frame.path,
    frame.workspaceId,
    selectedStep,
    stack,
    capabilities,
    lint,
    lintByStep,
  ]);

  useEffect(() => () => flowdownContextBus.clear(), []);

  // ---- Sub-flow navigation via flowdown.resolveFlow ----
  const handleRunFlow = useCallback(
    async (flowName: string) => {
      try {
        const res = await gateway.request("flowdown.resolveFlow", {
          workspaceId: frame.workspaceId,
          name: flowName,
        });
        if (!res.ok) {
          const payload = res.payload as { message?: string } | undefined;
          toast.error(payload?.message ?? `Could not find flow "${flowName}" in the workspace.`);
          return;
        }
        const { path } = res.payload as { path: string };
        pushFlowdownSubflow({ workspaceId: frame.workspaceId, path }, flowName);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : `Failed to resolve flow "${flowName}"`);
      }
    },
    [gateway, frame.workspaceId, pushFlowdownSubflow],
  );

  // ---- Navigate to a step by name (GOTO chip click, LLM focus_step) ----
  const navigateToStep = useCallback(
    (stepName: string) => {
      if (!flowGraph) return;
      const group = flowGraph.stepByName.get(stepName.toLowerCase().trim());
      if (!group?.entryId) return;
      setSelectedCardId(group.entryId);
      setFlowdownSelectedStep(group.stepName);
      requestAnimationFrame(() => canvasRef.current?.panToCard(group.entryId!));
    },
    [flowGraph, setFlowdownSelectedStep],
  );

  const handleJumpToFrame = useCallback(
    (index: number) => {
      const currentLen = stack.length;
      const pops = currentLen - 1 - index;
      for (let i = 0; i < pops; i++) popFlowdownSubflow();
    },
    [stack.length, popFlowdownSubflow],
  );

  // ---- Escape = clear card selection, else pop sub-flow ----
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (selectedCardId) {
        handleSelectCard(null);
      } else if (stack.length > 1) {
        popFlowdownSubflow();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [selectedCardId, stack.length, handleSelectCard, popFlowdownSubflow]);

  // ---- LLM command bus ----
  useEffect(() => {
    const unsub = panelCommandBus.subscribe((cmd) => {
      if (cmd.kind !== "flowdown") return;
      const canvas = canvasRef.current;
      switch (cmd.type) {
        case "focus_step":
          navigateToStep(cmd.stepName);
          break;
        case "zoom_fit":
          canvas?.zoomToFit();
          break;
        case "zoom_in":
          canvas?.zoomIn();
          break;
        case "zoom_out":
          canvas?.zoomOut();
          break;
        case "reset_view":
          canvas?.resetView();
          break;
        case "clear_selection":
          handleSelectCard(null);
          break;
      }
    });
    return unsub;
  }, [navigateToStep, handleSelectCard]);

  // ---- Save step body (editor commit) ----
  const handleSaveStepBody = useCallback(
    async (stepName: string, newBody: string) => {
      if (!parsedFlow) throw new Error("Flow not loaded yet");
      if (rawContent == null) throw new Error("File content not loaded yet");
      const step = parsedFlow.steps.find((s) => s.name === stepName);
      if (!step) throw new Error(`Step "${stepName}" not found in parsed flow`);

      const lines = rawContent.replace(/\r\n/g, "\n").split("\n");
      const before = lines.slice(0, step.lineStart - 1);
      const after = lines.slice(step.lineEnd);
      const nextLines = [...before, ...newBody.split("\n"), ...after];
      const nextContent = nextLines.join("\n");

      const contentBase64 = btoa(unescape(encodeURIComponent(nextContent)));
      await jobsApi.uploadNamedWorkspaceFile(
        frame.workspaceId,
        frame.path,
        contentBase64,
        true,
      );
    },
    [parsedFlow, rawContent, jobsApi, frame.workspaceId, frame.path],
  );

  // ---- Diff → card-id flash mapping ----
  const recentlyChanged = useMemo(() => {
    if (!diff || !flowGraph) return undefined;
    // Promote step-level diff to card-level by flashing every card of
    // added / changed / removed steps.
    const added = new Set<string>();
    const changed = new Set<string>();
    const removed = new Set<string>();
    for (const g of flowGraph.stepGroups) {
      const byName = g.stepName;
      if (diff.added.has(byName)) g.cardIds.forEach((id) => added.add(id));
      else if (diff.changed.has(byName)) g.cardIds.forEach((id) => changed.add(id));
      else if (diff.removed.has(byName)) g.cardIds.forEach((id) => removed.add(id));
    }
    return { added, changed, removed };
  }, [diff, flowGraph]);

  return (
    <div className="relative h-full min-h-0 w-full" data-flowdown-pane>
      <FlowBreadcrumbs
        stack={stack}
        onPop={popFlowdownSubflow}
        onJumpToFrame={handleJumpToFrame}
        onZoomIn={() => canvasRef.current?.zoomIn()}
        onZoomOut={() => canvasRef.current?.zoomOut()}
        onZoomFit={() => canvasRef.current?.zoomToFit()}
        onRefresh={refresh}
        onClose={onClose}
        zoomPercent={Math.round(zoom * 100)}
        isWide={mode === "wide"}
        tabs={flowGraph && parsedFlow ? (
          <FlowInfoTabs
            active={activeInfoTab}
            onSelect={(tab) => setActiveInfoTab((cur) => (cur === tab ? null : tab))}
            triggerCount={flowTriggers.length}
            aggregateTriggerState={aggregateTriggerState}
            lintErrorCount={lintErrorCount}
            lintWarningCount={lintWarningCount}
            requiresMissing={capabilities ? capabilities.missing : 0}
          />
        ) : undefined}
      />

      {loading && !flowGraph && (
        <div className="fd-overlay">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      )}

      {error && !flowGraph && (
        <div className="fd-overlay">
          <div className="fd-error">
            <strong>Failed to load flow.</strong>
            <br />
            {error}
          </div>
        </div>
      )}

      {flowGraph && parsedFlow && (
        <>
          {activeInfoTab && (
          <div className="fd-flow-info" data-tab={activeInfoTab}>
            <QuietScroller frameClassName="flex-auto" className="fd-flow-info-scroll">
            <button
              type="button"
              className="fd-flow-info-folder"
              onClick={() => navigate(workspaceFolderHref(frame.workspaceId, frame.path))}
              aria-label="Open in workspace files"
              title="Open containing folder in workspace files"
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              className="fd-flow-info-edit"
              onClick={() => navigate(workspaceFileHref(frame.workspaceId, frame.path))}
              aria-label="Edit flow source"
              title="Open FLOW.md in workspace viewer"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              className="fd-flow-info-close"
              onClick={() => setActiveInfoTab(null)}
              aria-label="Collapse flow info"
            >
              <X className="h-4 w-4" />
            </button>
            {activeInfoTab === "about" && (
              <>
                <h2>{parsedFlow.name}</h2>
                {parsedFlow.description && <p>{parsedFlow.description}</p>}
                {parsedFlow.descriptionLong && (
                  <div className="fd-flow-info-long">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{parsedFlow.descriptionLong}</ReactMarkdown>
                  </div>
                )}
                {!parsedFlow.description && !parsedFlow.descriptionLong && (
                  <p className="fd-flow-info-empty">No description on this flow yet.</p>
                )}
              </>
            )}
            {activeInfoTab === "lint" && (
              <>
                <h2>Lint</h2>
                {lintIssues.length > 0 ? (
                  <div className="fd-flow-info-lint" data-severity={lintErrorCount > 0 ? "error" : "warning"}>
                    <div className="fd-flow-info-lint-head">
                      {lintErrorCount > 0 && (
                        <span className="fd-flow-info-lint-count fd-flow-info-lint-count--error">
                          {lintErrorCount} error{lintErrorCount === 1 ? "" : "s"}
                        </span>
                      )}
                      {lintWarningCount > 0 && (
                        <span className="fd-flow-info-lint-count fd-flow-info-lint-count--warning">
                          {lintWarningCount} warning{lintWarningCount === 1 ? "" : "s"}
                        </span>
                      )}
                    </div>
                    <ul className="fd-flow-info-lint-list">
                      {lintIssues.slice(0, 6).map((i, idx) => (
                        <li
                          key={`${i.rule}:${i.step ?? ""}:${i.line ?? idx}`}
                          className="fd-flow-info-lint-item"
                          data-status={i.status}
                        >
                          <span className="fd-flow-info-lint-rule">{i.rule}</span>
                          <span className="fd-flow-info-lint-msg">
                            {i.message}
                            {i.step ? ` (${i.step})` : ""}
                            {i.line ? ` · line ${i.line}` : ""}
                          </span>
                        </li>
                      ))}
                      {lintIssues.length > 6 && (
                        <li className="fd-flow-info-lint-more">
                          …and {lintIssues.length - 6} more
                        </li>
                      )}
                    </ul>
                  </div>
                ) : (
                  <p className="fd-flow-info-empty">No lint issues.</p>
                )}
              </>
            )}
            {activeInfoTab === "triggers" && (
              <>
                <h2>Triggers</h2>
                {flowTriggers.length > 0 && (
                  <div className="fd-flow-info-trigger-list">
                    {flowTriggers.map((t) => {
                      const busy = triggerBusyIds.has(t.subscriptionId);
                      const active = t.state === "active";
                      return (
                        <div
                          key={t.subscriptionId}
                          className="fd-flow-info-trigger-row"
                          data-state={t.state}
                        >
                          <span
                            className="fd-flow-info-trigger-dot"
                            data-state={t.state}
                            title={t.state}
                            aria-label={t.state}
                          />
                          <div className="fd-flow-info-trigger-body">
                            <div className="fd-flow-info-trigger-kind">
                              {describeTrigger(t)}
                              {t.lastError && (
                                <span
                                  className="fd-flow-info-trigger-err"
                                  title={t.lastError}
                                >
                                  !
                                </span>
                              )}
                            </div>
                            <div className="fd-flow-info-trigger-meta">
                              {t.fireCount} fire{t.fireCount === 1 ? "" : "s"}
                              {t.lastFiredAt ? ` · last ${formatRel(t.lastFiredAt)}` : ""}
                              {t.nextFireAt ? ` · next ${formatRel(t.nextFireAt)}` : ""}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="fd-flow-info-trigger-action"
                            disabled={busy}
                            onClick={() => void onTestFireTrigger(t)}
                            title="Test fire"
                            aria-label="Test fire trigger"
                          >
                            <Play className="h-3 w-3" />
                          </button>
                          <Switch
                            checked={active}
                            disabled={busy}
                            onCheckedChange={() => void onToggleTrigger(t)}
                            aria-label={active ? "Disable trigger" : "Enable trigger"}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
                {(() => {
                  // Strip the fenced JSON when the structured list is
                  // already rendering it. Skip the whole block if nothing
                  // meaningful remains.
                  const prose = parsedFlow.trigger
                    ? (flowTriggers.length > 0
                        ? stripFencedJson(parsedFlow.trigger)
                        : parsedFlow.trigger)
                    : "";
                  if (!prose) return null;
                  return (
                    <div className="fd-flow-info-trigger">
                      <b>Trigger:</b>
                      <div className="fd-flow-info-trigger-md">
                        <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{prose}</ReactMarkdown>
                      </div>
                    </div>
                  );
                })()}
                {flowTriggers.length === 0 && !parsedFlow.trigger && (
                  <p className="fd-flow-info-empty">No triggers declared on this flow.</p>
                )}
              </>
            )}
            {activeInfoTab === "requires" && (
              <>
                <h2>Requires</h2>
                {capabilities && (
                  <div
                    className="fd-ready"
                    data-ready={capabilities.ready}
                    title={
                      capabilities.ready
                        ? "All declared and implicit capabilities are available."
                        : `${capabilities.missing} ${capabilities.missing === 1 ? "capability" : "capabilities"} missing`
                    }
                  >
                    {capabilities.ready ? "✓ Ready" : `⚠ ${capabilities.missing} missing`}
                  </div>
                )}
                {parsedFlow.requires.length > 0 && (
                  <div className="fd-requires">
                    <div className="fd-requires-label">Requires</div>
                    <div className="fd-requires-list">
                      {parsedFlow.requires.map((req) => {
                        const available = requireAvailability.get(req.id);
                        const unused = unusedRequires.has(req.id);
                        return (
                          <span
                            key={req.id}
                            className="fd-req"
                            data-kind={req.kind}
                            data-available={available === undefined ? "unknown" : String(available)}
                            data-unused={unused ? "true" : "false"}
                            title={[
                              req.description,
                              available === true ? "Available" : available === false ? "Not available" : "Availability unknown",
                              unused ? "Declared but never used (C1)" : null,
                            ].filter(Boolean).join("\n")}
                          >
                            <span className="fd-req-kind">{req.kind}:</span>
                            {req.name}
                            {available === true && <span className="fd-req-state">✓</span>}
                            {available === false && <span className="fd-req-state">✗</span>}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}
                {parsedFlow.assumptions.length > 0 && (
                  <div className="fd-assumptions">
                    <div
                      className="fd-assumptions-header"
                      onClick={() => setAssumptionsOpen((o) => !o)}
                    >
                      {assumptionsOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
                      Assumptions ({parsedFlow.assumptions.length})
                    </div>
                    {assumptionsOpen && (
                      <div className="fd-assumptions-list">
                        {parsedFlow.assumptions.map((a: FlowAssumption) => (
                          <div key={a.term} className="fd-assumption">
                            <span className="fd-assumption-term">{a.term}</span>
                            <span className="fd-assumption-meaning">→ {a.meaning}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {!capabilities && parsedFlow.requires.length === 0 && parsedFlow.assumptions.length === 0 && (
                  <p className="fd-flow-info-empty">No requirements declared.</p>
                )}
              </>
            )}
            </QuietScroller>
          </div>
          )}

          {q1Questions.length > 0 && questionsOpen && (
            <div className="fd-questions">
              <div className="fd-questions-head">
                Questions
                <span className="fd-questions-count">{q1Questions.length}</span>
                <button
                  type="button"
                  className="fd-questions-toggle"
                  onClick={() => setQuestionsOpen(false)}
                  aria-label="Close questions panel"
                  title="Close"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              <QuietScroller frameClassName="flex-auto" className="fd-questions-list">
                {q1Questions.map((q, i) => (
                  <div key={`${q.step}-${i}`} className="fd-question">
                    <div
                      className="fd-question-step"
                      onClick={() => navigateToStep(q.step)}
                      title="Go to step"
                    >
                      {q.step}
                    </div>
                    <div className="fd-question-text">{q.message}</div>
                  </div>
                ))}
              </QuietScroller>
            </div>
          )}
          {q1Questions.length > 0 && !questionsOpen && (
            <button
              type="button"
              className="fd-questions fd-questions-pill"
              onClick={() => setQuestionsOpen(true)}
              style={{ width: "auto", padding: 0, cursor: "pointer" }}
              title="Show questions"
            >
              <div className="fd-questions-head" style={{ borderBottom: "none" }}>
                Questions <span className="fd-questions-count">{q1Questions.length}</span>
              </div>
            </button>
          )}

          <FlowCanvas
            ref={canvasRef}
            graph={flowGraph}
            selectedCardId={selectedCardId}
            onSelectCard={handleSelectCard}
            onRunFlow={handleRunFlow}
            onNavigateStep={navigateToStep}
            onZoomChange={setZoom}
            recentlyChanged={recentlyChanged}
          />

          {selectedStep && (
            <FlowDetailPanel
              step={selectedStep}
              cardsForStep={flowGraph?.cards.filter(
                (c) => c.stepName === selectedStep.name,
              )}
              selectedCardId={selectedCardId}
              onClose={() => handleSelectCard(null)}
              onSaveStepBody={handleSaveStepBody}
              onInnerClick={(target) => {
                if (target.kind === "goto") navigateToStep(target.stepName);
                else if (target.kind === "runflow") handleRunFlow(target.flowName);
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
