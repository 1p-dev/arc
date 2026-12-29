import type { FlowRunStatus } from "@flowdown/types.js";

export const STATUS_CLASS: Record<FlowRunStatus, string> = {
  running:        "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))] border-[hsl(var(--status-running)/0.3)]",
  suspended:      "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))] border-[hsl(var(--status-warn)/0.3)]",
  awaiting_child: "bg-brand-icon/[0.12] text-brand-icon border-brand-icon/30",
  completed:      "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))] border-[hsl(var(--status-done)/0.3)]",
  failed:         "bg-rose-500/[0.12] text-[hsl(var(--tone-danger-fg))] border-rose-500/30",
  stopped:        "bg-slate-500/15 text-slate-700 border-slate-500/30",
  cancelled:      "bg-slate-500/[0.12] text-muted-foreground border-slate-500/30",
};

export const ACTIVE_FLOW_STATUSES: FlowRunStatus[] = ["running", "suspended", "awaiting_child"];

export const COMPLETED_FLOW_STATUSES: FlowRunStatus[] = ["completed", "stopped", "cancelled"];
