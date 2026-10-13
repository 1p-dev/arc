import { useRef } from "react";

import { STREAM_COUNT } from "./streamFades";

/**
 * How many schools the swarm shows for a run that has taken `steps` steps:
 * one as the run starts, one more with each step (a thought, a tool call, a
 * skill or toolset loading, a progress note), up to `max` (operator ruling,
 * 2026-10-13: "when it starts it starts with 1, then as new things happen,
 * new strands appear, up to 4"; the same on a phone).
 */
export function strandsForSteps(steps: number, max: number = STREAM_COUNT): number {
  const cap = Math.max(1, Math.min(STREAM_COUNT, Math.floor(max)));
  return Math.max(1, Math.min(cap, 1 + Math.max(0, Math.floor(steps))));
}

export type RunStrands = { active: boolean; strands: number };

/**
 * The next latched count. Within a run the count only grows: the reply's steps
 * are re-derived from its parts, and when the streamed overlay gives way to
 * the durable row the parts can briefly hold fewer steps, which must not take
 * a school away mid-run. A new run starts again from one.
 */
export function nextRunStrands(prev: RunStrands, active: boolean, steps: number, max: number = STREAM_COUNT): RunStrands {
  const now = strandsForSteps(steps, max);
  if (!active) return { active: false, strands: now };
  const cap = Math.max(1, Math.min(STREAM_COUNT, Math.floor(max)));
  return { active: true, strands: Math.min(cap, prev.active ? Math.max(prev.strands, now) : now) };
}

/** The latched count for the run under way; see nextRunStrands. */
export function useRunStrands(active: boolean, steps: number, max: number = STREAM_COUNT): number {
  const ref = useRef<RunStrands>({ active: false, strands: 1 });
  ref.current = nextRunStrands(ref.current, active, steps, max);
  return ref.current.strands;
}
