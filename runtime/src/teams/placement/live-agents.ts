/**
 * The agents placement may choose, as this instance knows them now: one a
 * team may hold (registered, not a system, sandboxed or customer-facing agent:
 * `teams/eligibility.ts`), that runs here (`resolveA2aExecution` says local).
 * Its card is its name and, for `any`, its profile as `agents_list` shows it.
 *
 * Loaded only with the placement service (`placement.runtime.ts`).
 */

import { resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import { getAgentRegistryRecord } from "../../agents/agent-registry.js";
import type { HelperModelContext } from "../../agents/routing/helper-model.runtime.js";
import { loadConfig } from "../../config/config.js";
import { liveTeamAgentFacts, teamMemberAgentRefusal } from "../eligibility.js";
import type { PlacementAgentCard } from "./decide.js";

/** What placement knows of one agent: whether it may be chosen at all, and its card. */
export type PlacementAgent = { choosable: boolean; card: PlacementAgentCard };

/** The reader of agents for one call, the facts read once for it. */
export function liveAgents(ctx: HelperModelContext): (agentId: string) => PlacementAgent {
  const facts = liveTeamAgentFacts();
  const cfg = ctx.config ?? loadConfig();
  return (agentId) => {
    const choosable = teamMemberAgentRefusal(agentId, facts) === null && resolveA2aExecution(agentId).kind === "local";
    const record = choosable ? getAgentRegistryRecord(cfg, agentId) : null;
    if (!record) {
      return { choosable, card: {} };
    }
    const strengths = record.profile?.strengths?.trim();
    const description = record.profile?.description?.trim();
    const profile = [
      record.role ? `Role: ${record.role}.` : undefined,
      record.domain ? `Domain: ${record.domain}.` : undefined,
      strengths ? `Strengths: ${strengths}` : undefined,
      description && description !== strengths ? `Description: ${description}` : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    return { choosable, card: { name: record.name, ...(profile ? { profile } : {}) } };
  };
}
