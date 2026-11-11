/**
 * Which profile an agent has: the one somebody chose for it, or, when nobody
 * has, the one it is worked out to have today.
 *
 * A chosen profile is a `chosen` row of `agent_profiles` in 1p.db (`store.ts`),
 * and it decides. A `guessed` row does not: it is the boot's record of the
 * inference's own answer (`guess.ts`, `fill.ts`), so an agent without a chosen
 * row is answered by the inference itself, as it was before profiles were
 * stored. The reserved system agents' profiles are fixed by their id, whatever
 * a row says.
 */

import { guessAgentProfileId, reservedAgentProfile } from "./guess.js";
import { readAgentProfileRow } from "./store.js";
import { AGENT_PROFILES, type AgentProfileId, type PromptBlocks } from "./table.js";

/** The profile somebody chose for an agent, if anybody did. */
function chosenAgentProfile(agentId: string): AgentProfileId | undefined {
  const row = readAgentProfileRow(agentId);
  return row?.provenance === "chosen" ? row.profile : undefined;
}

/** An agent's profile. One primary-key read of 1p.db and, without a chosen row, two map lookups. */
export function resolveAgentProfileId(agentId: string): AgentProfileId {
  return reservedAgentProfile(agentId) ?? chosenAgentProfile(agentId) ?? guessAgentProfileId(agentId);
}

/** The base prompt blocks an agent's profile allows. */
export function resolveAgentPromptBlocks(agentId: string): PromptBlocks {
  return AGENT_PROFILES[resolveAgentProfileId(agentId)].blocks;
}
