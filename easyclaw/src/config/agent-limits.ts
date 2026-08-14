import type { OpenClawConfig } from "./types.js";

export const DEFAULT_AGENT_MAX_CONCURRENT = 6;
// Width of the subagent command lane. Excess runs queue rather than fail, so
// this sets throughput, not capacity: a wide tree still completes, just more
// serially. Raised from 8 to 15 alongside the depth and fan-out defaults.
export const DEFAULT_SUBAGENT_MAX_CONCURRENT = 15;
// Default nesting depth for spawned subagents. At this depth a subagent becomes
// a leaf (cannot spawn further) -- the loop-guard that bounds spawn recursion.
// Raised from 1 to 3 so spawned helpers can themselves spawn a bounded tree (the
// "spawning is for all agents" decision), then to 8 for deeper orchestration.
// Recursion still terminates, and DEFAULT_SUBAGENT_MAX_CONCURRENT remains the
// throttle on how much of any tree runs at once.
export const DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH = 8;

// Maximum active children one requester session may hold at a time. Bounds
// fan-out per agent; the global subagent lane still caps concurrent execution.
export const DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT = 12;

export function resolveAgentMaxConcurrent(cfg?: OpenClawConfig): number {
  const raw = cfg?.agents?.defaults?.maxConcurrent;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.floor(raw));
  }
  return DEFAULT_AGENT_MAX_CONCURRENT;
}

export function resolveSubagentMaxConcurrent(cfg?: OpenClawConfig): number {
  const raw = cfg?.agents?.defaults?.subagents?.maxConcurrent;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.floor(raw));
  }
  return DEFAULT_SUBAGENT_MAX_CONCURRENT;
}
