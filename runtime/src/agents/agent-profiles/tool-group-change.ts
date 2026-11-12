/**
 * The profile row follows the Tools tab.
 *
 * An agent's row of `agent_profiles` is written when it is registered
 * (`agent-record/settle.ts`). The one thing that changes what an agent is
 * afterwards is the operator giving it another tool group, on its Tools tab
 * or by approving a permission request, so that change is recorded here: the
 * profile of the group the operator chose, as a chosen row. Clearing the
 * override takes the choice back, and the row is again what the agent is
 * worked out to be, as a guessed one. The exception is an agent whose chosen
 * profile narrows its group, the coding profile today: clearing its override
 * stores the one its creation stored and keeps the row
 * (`profileToolOverrideOfChosenRow`), so a reset returns a coding agent to the
 * coding profile's tools instead of making it a plain worker for good.
 *
 * The row is the agent's profile (`resolve.ts`) and is not refreshed from the
 * facts, so this is what keeps it in step with the Tools tab. An agent whose
 * profile was chosen at creation (a coding agent) and whose group the
 * operator then changes has the new group's profile.
 *
 * A save that keeps the group records nothing: a coding agent whose operator
 * gives one tool back is still a coding agent.
 *
 * Neither function throws. The tool change is stored by then. A row that could
 * not be written leaves the one the agent had, which still decides its
 * profile, and the failure is logged; the boot's fill names a guessed row that
 * then differs from the facts (`fill.ts`).
 */

import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ToolGroup } from "../tools/policy/agent-groups.js";
import { planProfiledCreation, type ProfiledCreationPlan } from "./creation.js";
import { guessAgentProfile, guessWorkerKind, profileOfToolGroup, reservedAgentProfile } from "./guess.js";
import { readAgentProfileRow, recordChosenAgentProfile, recordGuessedAgentProfile } from "./store.js";
import type { WorkerKindId } from "./worker-kinds.js";

const log = createSubsystemLogger("agent-profiles");

/**
 * The tool override a reset on the Tools tab stores for an agent whose row is
 * a chosen profile whose creation narrows its group, the coding profile
 * today: the one its creation stored (`planProfiledCreation`). Undefined for
 * every other agent, whose reset removes its override; the other profiles
 * take their group's tools as they are, so that already lands on them. Throws
 * when the row cannot be read, so that a reset never widens an agent on a
 * guess.
 */
export function profileToolOverrideOfChosenRow(agentId: string): ProfiledCreationPlan["toolConfig"] | undefined {
  const row = readAgentProfileRow(agentId);
  if (row?.provenance !== "chosen" || (row.profile !== "worker" && row.profile !== "coding")) {
    return undefined;
  }
  const { toolConfig } = planProfiledCreation({ profile: row.profile, deny: [] });
  return toolConfig.deny.length > 0 ? toolConfig : undefined;
}

/**
 * The operator moved the agent to `group`: its row is that group's profile,
 * chosen. A worker keeps the kind its row records (`workerKindOf`). Not for a
 * reserved system agent, whose profile is its id's.
 *
 * A jailed agent has its row written too, whether its own block or the
 * instance's default jails it. The jail is read before any row (`resolve.ts`),
 * so the agent is `public` while it is jailed whatever the row says; the row
 * is what it is once the jail is lifted. Leaving the row out would keep it
 * behind the Tools tab for good, since a row is not refreshed from the facts:
 * an agent sandboxed, moved to Support and unsandboxed would keep its old
 * profile, and teams would take a customer-facing agent.
 */
export async function recordProfileOfChosenToolGroup(agentId: string, group: ToolGroup): Promise<void> {
  try {
    if (reservedAgentProfile(agentId)) {
      return;
    }
    const profile = profileOfToolGroup(group);
    await recordChosenAgentProfile({
      agentId,
      profile,
      ...(profile === "worker" ? { workerKind: workerKindOf(agentId) } : {}),
    });
  } catch (error) {
    log.warn(
      `the profile of the ${group} tool group chosen for agent ${agentId} could not be recorded in 1p.db: ${formatErrorMessage(error)}`,
    );
  }
}

/**
 * The operator cleared the agent's tool override: its row is what the agent is
 * worked out to be without one, guessed, over a row that was chosen. A worker
 * keeps the kind its row records.
 */
export async function recordProfileWithoutToolOverride(agentId: string): Promise<void> {
  try {
    const guess = guessAgentProfile(agentId);
    await recordGuessedAgentProfile({
      agentId,
      ...guess,
      ...(guess.profile === "worker" ? { workerKind: workerKindOf(agentId) } : {}),
    });
  } catch (error) {
    log.warn(
      `the profile of agent ${agentId} without its tool override could not be recorded in 1p.db: ${formatErrorMessage(error)}`,
    );
  }
}

/**
 * The kind a worker's row records, which an agent from before kinds were
 * declared got from the words on its card; for an agent whose row records
 * none, the kind its id or its card's domain declares (`guess.ts`).
 */
function workerKindOf(agentId: string): WorkerKindId {
  return readAgentProfileRow(agentId)?.workerKind ?? guessWorkerKind(agentId);
}
