/**
 * Which profile an agent has. In this order:
 *
 *  1. a reserved system agent's (`engram`, `passthrough`), by its id;
 *  2. `public`, when the agent is jailed;
 *  3. its row of `agent_profiles` in 1p.db, chosen or guessed (`row.ts`), when
 *     the row names a profile this image knows; a guessed `public` row is no
 *     row, and a chosen one stands;
 *  4. otherwise what it is worked out to be (`guessAgentProfileId`, guess.ts).
 *
 * The jail is read first, and live (`isAgentJailed`, which counts the
 * instance's default jail and fails closed while the registrations cannot be
 * read): a jailed agent's profile is `public` whatever its row says, as its
 * skills and tools are already the jail's (`getEffectiveSkillsConfig` and
 * `getEffectiveToolsConfig` in prompt-config/config.ts). So a row never has to
 * record the instance's default jail, and none does: the inference a row is
 * written from reads the agent's own sandbox block and leaves the default out
 * (`guess.ts`). An agent its own block jails is recorded `public`, since that
 * is what it is.
 *
 * Every agent has its row from the moment it is registered
 * (`agent-record/settle.ts`), and the boot's fill writes the row of one that
 * has none (`fill.ts`). A guessed row is written once and is not refreshed
 * from the facts. It changes when the agent goes through the door again: a
 * creation, a delete, a group change on its Tools tab (`tool-group-change.ts`).
 * Step 4 is the answer for an agent whose row is not written yet or could not
 * be written, and the one the fill then writes.
 *
 * This is on every prompt build, so a row that cannot be read is no row: the
 * agent is answered by the inference, and the failure is logged.
 */

import { isAgentJailed } from "../policy/local-resource-principal.js";
import { REGISTRY_PROBE_AGENT_ID } from "../tools/registry/probe-context.js";
import { guessAgentProfileId, reservedAgentProfile } from "./guess.js";
import { agentProfileOfRow, profileOfRow, type StoredProfileRow } from "./row.js";
import { AGENT_PROFILES, type AgentProfileId, type PromptBlocks } from "./table.js";

/** An agent's profile. A map lookup for the jail, one primary-key read of 1p.db and, without a row that decides, the inference. */
export function resolveAgentProfileId(agentId: string): AgentProfileId {
  return resolveInOrder(agentId, () => agentProfileOfRow(agentId));
}

/**
 * The profile an agent has when `row` is its row, or when it has none: the
 * same order, for the boot's fill, which reads every row at once.
 */
export function resolveAgentProfileIdFromRow(agentId: string, row: StoredProfileRow | undefined): AgentProfileId {
  return resolveInOrder(agentId, () => (row ? profileOfRow(row) : undefined));
}

/** The base prompt blocks an agent's profile allows. */
export function resolveAgentPromptBlocks(agentId: string): PromptBlocks {
  return AGENT_PROFILES[resolveAgentProfileId(agentId)].blocks;
}

/**
 * Whether this agent's profile always force-loads the named baseline nano-skill,
 * so a tool schema need not repeat sentences the base prompt already carries on
 * every turn. Absent, probe, or unresolvable agent ids answer false so catalogue
 * probes and profiles without that skill (coding, harness, public) keep the full
 * self-contained tool text.
 */
export function agentProfileForceLoadsSkill(agentId: string | undefined, skill: string): boolean {
  if (!agentId || agentId === REGISTRY_PROBE_AGENT_ID) {
    return false;
  }
  try {
    return AGENT_PROFILES[resolveAgentProfileId(agentId)].forceLoadedSkills.includes(skill);
  } catch {
    return false;
  }
}

function resolveInOrder(agentId: string, rowProfile: () => AgentProfileId | undefined): AgentProfileId {
  return (
    reservedAgentProfile(agentId) ??
    (isAgentJailed(agentId) ? "public" : undefined) ??
    rowProfile() ??
    guessAgentProfileId(agentId)
  );
}
