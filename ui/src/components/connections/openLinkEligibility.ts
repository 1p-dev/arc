import { a2aRefusalSentence } from "@/lib/a2a-refusals";
import { agentRunsLocally } from "@/lib/agent-detail-policy";
import type { AgentEntry } from "@/monitors/agents";

/**
 * Whether this instance may open a publication, and what to say when it may not.
 *
 * `agentRunsLocally` first and never `!isRemoteAgent`: a roster row whose
 * execution kind has not arrived is undescribed rather than local, and offering
 * to put an agent we cannot say we host in front of the public is exactly the
 * mistake that predicate exists to prevent
 * (`.local/orchestration/2026-09-20-a2a-sharing/lanes/roster-truth.md`).
 *
 * The sandbox question is asked of the roster here and asked again by the
 * runtime on every request. This copy decides only what the page offers; it
 * decides nothing about what is admitted.
 */
export function openLinkEligibility(
  roster: readonly AgentEntry[],
  hostAgentId: string,
): { allowed: boolean; reason: string | null } {
  const agent = roster.find((entry) => entry.id === hostAgentId);
  if (!agent) {
    return {
      allowed: false,
      reason: "This agent is not in the roster here, so Player One cannot say whether it is safe to open.",
    };
  }
  if (!agentRunsLocally(agent)) {
    return {
      allowed: false,
      reason: "The roster has not said this agent runs here, so it cannot be opened to the public from here.",
    };
  }
  if (!agent.sandbox) {
    // The runtime's own refusal, said before the click instead of after it, so
    // a person who ignores the disabled control and reaches the server anyway
    // reads the same sentence twice rather than two different ones.
    return { allowed: false, reason: a2aRefusalSentence("not_sandboxed", "") };
  }
  return { allowed: true, reason: null };
}
