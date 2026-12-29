import type { FlowShape } from "@flowdown/types.js";

// v6 multi-shape flows. The badge tells operators at a glance which kind of
// flow they're looking at: a compiled state machine, an LLM-driven agent, or a
// step-harnessed LLM. See private-repo/1p/plans/flowdown-v6/PLAN.md.

export const SHAPE_LABEL: Record<FlowShape, string> = {
  "state-machine": "state machine",
  "agent": "agent",
  "llm-stepped": "llm-stepped",
};

export const SHAPE_CLASS: Record<FlowShape, string> = {
  "state-machine": "bg-[hsl(var(--status-running)/0.10)] text-[hsl(var(--status-running))] border-[hsl(var(--status-running)/0.3)]",
  "agent": "bg-brand-icon/[0.12] text-brand-icon border-brand-icon/30",
  "llm-stepped": "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))] border-[hsl(var(--status-warn)/0.3)]",
};

export function shapeLabel(shape: FlowShape | null | undefined): string {
  return SHAPE_LABEL[(shape ?? "state-machine") as FlowShape] ?? "state machine";
}

export function shapeClass(shape: FlowShape | null | undefined): string {
  return SHAPE_CLASS[(shape ?? "state-machine") as FlowShape] ?? SHAPE_CLASS["state-machine"];
}
