/**
 * The profile row follows the Tools tab.
 *
 * An agent's row of `agent_profiles` is written when it is registered
 * (`agent-record/settle.ts`). The one thing that changes what an agent is
 * afterwards is the operator giving it another tool group, on its Tools tab
 * or by approving a permission request, so that change is recorded here: the
 * profile of the group the operator chose, as a chosen row. Clearing the
 * override takes the choice back, and the row is again what the agent is
 * worked out to be, as a guessed one.
 *
 * Today the inference reads the stored group first, so the row says what the
 * resolver would have answered anyway, with one exception: an agent whose
 * profile was chosen at creation (a coding agent) and whose group the operator
 * then changes has the new group's profile, where it kept the old one. When
 * the rows become the authority and are no longer refreshed from the facts,
 * this is what keeps a row in step with the Tools tab.
 *
 * A save that keeps the group records nothing: a coding agent whose operator
 * gives one tool back is still a coding agent.
 *
 * Neither function throws. The tool change is stored by then, and a row that
 * could not be written is what the resolver answers without: the inference.
 */

import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAgentJailedByItsOwnBlock } from "../policy/local-resource-principal.js";
import type { ToolGroup } from "../tools/policy/agent-groups.js";
import { guessAgentProfile, guessWorkerKind, profileOfToolGroup, reservedAgentProfile } from "./guess.js";
import { recordChosenAgentProfile, recordGuessedAgentProfile } from "./store.js";

const log = createSubsystemLogger("agent-profiles");

/**
 * The operator moved the agent to `group`: its row is that group's profile,
 * chosen. A worker keeps the kind it is worked out to have. Not for a reserved
 * system agent, whose profile is its id's, nor for one its own sandbox block
 * jails, whose profile is the jail's whatever group is stored for it.
 *
 * An agent jailed only by the instance's default has its row written: the row
 * records what the agent is without the default (`guess.ts`), and resolves to
 * `public` while the default stands, since the jail is read first
 * (`resolve.ts`). Leaving it out would leave the row behind the Tools tab
 * once the default is turned off.
 */
export async function recordProfileOfChosenToolGroup(agentId: string, group: ToolGroup): Promise<void> {
  try {
    if (reservedAgentProfile(agentId) || isAgentJailedByItsOwnBlock(agentId)) {
      return;
    }
    const profile = profileOfToolGroup(group);
    const workerKind = profile === "worker" ? guessWorkerKind(agentId) : undefined;
    await recordChosenAgentProfile({ agentId, profile, ...(workerKind ? { workerKind } : {}) });
  } catch (error) {
    log.warn(
      `the profile of the ${group} tool group chosen for agent ${agentId} could not be recorded in 1p.db: ${formatErrorMessage(error)}`,
    );
  }
}

/**
 * The operator cleared the agent's tool override: its row is what the agent is
 * worked out to be without one, guessed, over a row that was chosen.
 */
export async function recordProfileWithoutToolOverride(agentId: string): Promise<void> {
  try {
    await recordGuessedAgentProfile({ agentId, ...guessAgentProfile(agentId) });
  } catch (error) {
    log.warn(
      `the profile of agent ${agentId} without its tool override could not be recorded in 1p.db: ${formatErrorMessage(error)}`,
    );
  }
}
