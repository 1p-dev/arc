import { CommandLane } from "../process/lanes.js";

export const AGENT_LANE_NESTED = CommandLane.Nested;
export const AGENT_LANE_SUBAGENT = CommandLane.Subagent;
export const AGENT_LANE_ENGRAM = CommandLane.Engram;
export const UNBOUNDED_AGENT_RUN_TIMEOUT_MS = Number.POSITIVE_INFINITY;

export function resolveAgentLaneDefaultTimeoutSeconds(lane?: string): number | undefined {
  const trimmed = lane?.trim();
  return trimmed === AGENT_LANE_SUBAGENT ? 0 : undefined;
}

export function resolveEmbeddedAgentRunTimeoutMs(
  lane: string | undefined,
  timeoutMs: number,
  agentId: string | undefined,
): number {
  return lane?.trim() === AGENT_LANE_ENGRAM && agentId === "engram"
    ? UNBOUNDED_AGENT_RUN_TIMEOUT_MS
    : timeoutMs;
}

export function isAgentRunTimeoutUnbounded(timeoutMs: number): boolean {
  return timeoutMs === UNBOUNDED_AGENT_RUN_TIMEOUT_MS;
}

export function resolveNestedAgentLane(lane?: string): string {
  const trimmed = lane?.trim();
  // Nested agent runs should not inherit the cron execution lane. Cron jobs
  // already occupy that lane while they dispatch inner work.
  if (!trimmed || trimmed === "cron") {
    return AGENT_LANE_NESTED;
  }
  return trimmed;
}
