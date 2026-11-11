/**
 * Which profile an agent has: the jail's, when it is jailed; else the one
 * somebody chose for it; else the one it is worked out to have today.
 *
 * The jail is read first, and live (`isAgentJailed`, which counts the
 * instance's default jail): a jailed agent's profile is `public` whatever its
 * row says, as its skills and tools are already the jail's
 * (`getEffectiveSkillsConfig` and `getEffectiveToolsConfig` in
 * prompt-config/config.ts). So a row never has to record the instance's
 * default jail, and none does: the inference a row is written from reads the
 * agent's own sandbox block and leaves the default out (`guess.ts`). An agent
 * its own block jails is recorded `public`, since that is what it is.
 *
 * A chosen profile is a `chosen` row of `agent_profiles` in 1p.db (`store.ts`,
 * read through `chosen.ts`), and it decides for an agent outside a jail. A
 * `guessed` row does not: it is the record of the inference's own answer
 * (`guess.ts`, `fill.ts`), so an agent without a chosen row is answered by the
 * inference itself, as it was before profiles were stored. The reserved system
 * agents' profiles are fixed by their id, whatever a row says.
 *
 * This is on every prompt build, so a row that cannot be read is no row: the
 * agent is answered by the inference, and the failure is logged.
 */

import { isAgentJailed } from "../policy/local-resource-principal.js";
import { chosenAgentProfile } from "./chosen.js";
import { guessAgentProfileId, reservedAgentProfile } from "./guess.js";
import { AGENT_PROFILES, type AgentProfileId, type PromptBlocks } from "./table.js";

/** An agent's profile. A map lookup for the jail, one primary-key read of 1p.db and, without a chosen row, the inference. */
export function resolveAgentProfileId(agentId: string): AgentProfileId {
  return (
    reservedAgentProfile(agentId) ??
    (isAgentJailed(agentId) ? "public" : undefined) ??
    chosenAgentProfile(agentId) ??
    guessAgentProfileId(agentId)
  );
}

/** The base prompt blocks an agent's profile allows. */
export function resolveAgentPromptBlocks(agentId: string): PromptBlocks {
  return AGENT_PROFILES[resolveAgentProfileId(agentId)].blocks;
}
