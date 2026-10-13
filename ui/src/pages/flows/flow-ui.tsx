// Small pieces the Flows pages share: the soft surface, the status glyph, the
// recent-runs bar, the trigger rows and the cancel confirmation. Surfaces are
// borderless (a white card on the page tone, the surface shadow); colour
// appears only where it means a state.

import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, Play } from "lucide-react";
import { RunBar } from "@/components/dashboard/RunTable";
import { RUN_TABLE_ROW_HOVER } from "@/components/dashboard/run-table-grid";
import type { RunOutcome } from "@/components/dashboard/run-rows";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { FlowSummary, FlowTriggerSummary } from "@/hooks/useFlows";
import { cn } from "@/lib/utils";
import { describeTrigger, type FlowHealth } from "./flow-model";
import { TONE_FILL, flowStatus, relativeTime, type GlyphTone } from "./flow-format";

// ---------------------------------------------------------------------------
// Surfaces
// ---------------------------------------------------------------------------

/** The soft card the flow page is built from: no border, the surface tier. */
export function FlowSurface({
  title,
  action,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cn("min-w-0 rounded-2xl bg-card p-4 shadow-surface sm:p-5", className)}>
      {title || action ? (
        <div className="mb-3 flex min-h-8 items-center gap-2">
          {title ? <h2 className="min-w-0 flex-1 text-sm font-semibold text-foreground">{title}</h2> : <span className="flex-1" />}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** The table container the lists share with the Dashboard's rows, without a border. */
export function FlowTableSurface({ label, children, footer }: { label: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-2xl bg-card shadow-surface">
      <ul aria-label={label}>{children}</ul>
      {footer}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

const GLYPH_TILE: Record<GlyphTone, string> = {
  danger: `${TONE_FILL.danger} text-[hsl(var(--tone-danger-fg))]`,
  warning: `${TONE_FILL.warning} text-[hsl(var(--tone-warning-fg))]`,
  running: `${TONE_FILL.running} text-[hsl(var(--tone-info-fg))]`,
  done: `${TONE_FILL.done} text-[hsl(var(--tone-success-fg))]`,
  muted: "bg-muted text-muted-foreground",
};

export function FlowStatusGlyph({ health, className }: { health: FlowHealth; className?: string }) {
  const { tone, icon: Icon, word } = flowStatus(health);
  return (
    <span
      role="img"
      aria-label={word}
      title={word}
      className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px]", GLYPH_TILE[tone], className)}
    >
      <Icon aria-hidden className="h-4 w-4" />
    </span>
  );
}

/** The last runs as one segment each, oldest first, or the running sweep. */
export function RecentRunsBar({
  outcomes,
  running,
  label,
}: {
  outcomes: RunOutcome[];
  running: boolean;
  label: string;
}) {
  if (running) {
    return (
      <div className="[--run-bar-tone:var(--status-running)]">
        <RunBar bar={{ shape: "sweep" }} label={label} valueText="Running" />
      </div>
    );
  }
  if (outcomes.length === 0) {
    return <div role="img" aria-label={`${label}: no runs yet`} className="h-1.5 rounded-full bg-muted" />;
  }
  const failed = outcomes.filter((outcome) => outcome === "failed").length;
  return (
    <RunBar
      bar={{ shape: "segments", outcomes }}
      label={label}
      valueText={failed ? `${failed} of the last ${outcomes.length} failed` : `the last ${outcomes.length} done`}
    />
  );
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

const TRIGGER_STATE: Record<FlowTriggerSummary["state"], { word: string; className: string; title: string }> = {
  active: { word: "On", className: `${TONE_FILL.done} text-[hsl(var(--tone-success-fg))]`, title: "This trigger starts the flow." },
  draft: {
    word: "Draft",
    className: `${TONE_FILL.warning} text-[hsl(var(--tone-warning-fg))]`,
    title: "Staged: it starts nothing until it is turned on.",
  },
  disabled: { word: "Off", className: "bg-muted text-muted-foreground", title: "It starts nothing until it is turned on." },
};

/** A trigger's state as a small tag. Off can be the operator's choice or the
 *  runtime's staging of an unbuilt trigger, so it stays neutral, not red. */
export function TriggerStateTag({ state }: { state: FlowTriggerSummary["state"] }) {
  const tag = TRIGGER_STATE[state];
  return (
    <span title={tag.title} className={cn("inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-semibold", tag.className)}>
      {tag.word}
    </span>
  );
}

export function TriggerRows({
  flow,
  busyIds,
  onToggle,
  onTestFire,
  providerLink,
  nowMs,
}: {
  flow: Pick<FlowSummary, "triggers" | "shape" | "workspaceId">;
  busyIds: Set<string>;
  onToggle: (trigger: FlowTriggerSummary) => void;
  onTestFire: (trigger: FlowTriggerSummary) => void;
  providerLink?: (trigger: FlowTriggerSummary) => { label: string; href: string; title: string } | null;
  nowMs: number;
}) {
  // An llm-stepped flow needs a chat to drive it, which a trigger does not have.
  const unfireable = flow.shape === "llm-stepped";
  return (
    <ul className="space-y-1">
      {flow.triggers.map((trigger) => {
        const busy = busyIds.has(trigger.subscriptionId);
        const active = trigger.state === "active";
        const words = describeTrigger(trigger);
        const provider = providerLink?.(trigger) ?? null;
        const facts = [
          `${trigger.fireCount} fire${trigger.fireCount === 1 ? "" : "s"}`,
          trigger.lastFiredAt ? `last ${relativeTime(trigger.lastFiredAt, nowMs)}` : null,
          active && trigger.nextFireAt ? `next ${relativeTime(trigger.nextFireAt, nowMs)}` : null,
        ].filter(Boolean);
        return (
          <li key={trigger.subscriptionId} className={cn("-mx-2 rounded-xl px-2 py-2 transition-colors", RUN_TABLE_ROW_HOVER)}>
            <div className="flex items-center gap-3">
              <TriggerStateTag state={trigger.state} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-foreground" title={words.detail ?? words.label}>{words.label}</div>
                <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                  {words.detail ? <span className="font-mono">{words.detail}</span> : null}
                  {words.detail ? <span aria-hidden>·</span> : null}
                  {provider ? (
                    <>
                      <Link to={provider.href} title={provider.title} className="text-foreground underline-offset-2 hover:underline">
                        {provider.label}
                      </Link>
                      <span aria-hidden>·</span>
                    </>
                  ) : null}
                  <span className="tabular-nums">{facts.join(" · ")}</span>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
                disabled={busy || unfireable}
                onClick={() => onTestFire(trigger)}
                title={unfireable ? "This flow runs in its chat, so a trigger cannot start it directly" : "Test fire"}
                aria-label="Test fire"
              >
                <Play aria-hidden className="h-3.5 w-3.5" />
              </Button>
              <Switch
                size="sm"
                checked={active}
                disabled={busy}
                onCheckedChange={() => onToggle(trigger)}
                aria-label={active ? "Turn trigger off" : "Turn trigger on"}
                title={active ? "Turn off" : "Turn on"}
              />
            </div>
            {trigger.lastError ? (
              <div className="mt-1.5 flex items-start gap-1.5 text-xs text-[hsl(var(--tone-danger-fg))]">
                <AlertTriangle aria-hidden className="mt-0.5 h-3 w-3 shrink-0" />
                <span className="min-w-0 break-words">{trigger.lastError}</span>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Cancel confirmation
// ---------------------------------------------------------------------------

export function CancelRunDialog({
  run,
  busy,
  onConfirm,
  onClose,
}: {
  run: { flowName: string; startedAt: string } | null;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <AlertDialog open={!!run} onOpenChange={(open) => { if (!open) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel this flow run?</AlertDialogTitle>
          <AlertDialogDescription>
            {run ? (
              <>
                <strong>{run.flowName}</strong> started {relativeTime(Date.parse(run.startedAt))}.{" "}
              </>
            ) : null}
            Cancelling cannot be undone, and it cancels any runs this one started.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep running</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} disabled={busy} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
            Cancel run
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
