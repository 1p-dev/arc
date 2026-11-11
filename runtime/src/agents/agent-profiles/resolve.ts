/**
 * Which profile an agent has: the one somebody chose for it, or, when nobody
 * has, the one it is worked out to have today.
 *
 * A chosen profile is a `chosen` row of `agent_profiles` in 1p.db (`store.ts`,
 * read through `chosen.ts`), and it decides. A `guessed` row does not: it is
 * the boot's record of the inference's own answer (`guess.ts`, `fill.ts`), so
 * an agent without a chosen row is answered by the inference itself, as it was
 * before profiles were stored. The reserved system agents' profiles are fixed
 * by their id, whatever a row says.
 *
 * This is on every prompt build, so a row that cannot be read is no row: the
 * agent is answered by the inference, and the failure is logged.
 */

import { chosenAgentProfile } from "./chosen.js";
import { guessAgentProfileId, reservedAgentProfile } from "./guess.js";
import { AGENT_PROFILES, type AgentProfileId, type PromptBlocks } from "./table.js";

/** An agent's profile. One primary-key read of 1p.db and, without a chosen row, two map lookups. */
export function resolveAgentProfileId(agentId: string): AgentProfileId {
  return reservedAgentProfile(agentId) ?? chosenAgentProfile(agentId) ?? guessAgentProfileId(agentId);
}

/** The base prompt blocks an agent's profile allows. */
export function resolveAgentPromptBlocks(agentId: string): PromptBlocks {
  return AGENT_PROFILES[resolveAgentProfileId(agentId)].blocks;
}
