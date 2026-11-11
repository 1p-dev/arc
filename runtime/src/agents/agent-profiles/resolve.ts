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
 *
 * This is on every prompt build, so a row that cannot be read is no row: the
 * agent is answered by the inference, and the failure is logged.
 */

import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { guessAgentProfileId, reservedAgentProfile } from "./guess.js";
import { readAgentProfileRow } from "./store.js";
import { AGENT_PROFILES, type AgentProfileId, type PromptBlocks } from "./table.js";

const log = createSubsystemLogger("agent-profiles");

/** How long one failure is not said again, and how many different ones are remembered. */
const READ_FAILURE_LOG_EVERY_MS = 10 * 60_000;
const READ_FAILURES_REMEMBERED = 16;

// When each failure was last said, by its message. The read is made for every
// agent on every turn, so a failure that lasts is said once an interval, and a
// different one (a table gone after the database was only busy) is said when
// it first happens: since profiles are chosen, a failed read gives an agent
// the wider prompt of its inferred profile, which nobody should learn from the
// first line of a long-running process alone.
const readFailureLoggedAt = new Map<string, number>();

function logReadFailure(agentId: string, error: unknown): void {
  const reason = formatErrorMessage(error);
  const now = Date.now();
  const last = readFailureLoggedAt.get(reason);
  if (last !== undefined && now - last < READ_FAILURE_LOG_EVERY_MS) {
    return;
  }
  if (last === undefined && readFailureLoggedAt.size >= READ_FAILURES_REMEMBERED) {
    readFailureLoggedAt.delete(readFailureLoggedAt.keys().next().value as string);
  }
  readFailureLoggedAt.set(reason, now);
  log.warn(
    `the chosen profiles could not be read from 1p.db, so each agent is given the profile it is worked out to have (agent ${agentId}): ${reason}`,
  );
}

/**
 * The profile somebody chose for an agent, if anybody did.
 *
 * 1p.db failing (a first boot whose migration threw part way leaves a
 * connection with no `agent_profiles` table) must not cost a turn its prompt:
 * the hook that asks is caught above it, and the turn would run with no Player
 * One prompt at all. So a read that throws answers as an agent with no row
 * does, which is what every agent was before profiles were stored.
 */
function chosenAgentProfile(agentId: string): AgentProfileId | undefined {
  try {
    const row = readAgentProfileRow(agentId);
    return row?.provenance === "chosen" ? row.profile : undefined;
  } catch (error) {
    logReadFailure(agentId, error);
    return undefined;
  }
}

/** An agent's profile. One primary-key read of 1p.db and, without a chosen row, two map lookups. */
export function resolveAgentProfileId(agentId: string): AgentProfileId {
  return reservedAgentProfile(agentId) ?? chosenAgentProfile(agentId) ?? guessAgentProfileId(agentId);
}

/** The base prompt blocks an agent's profile allows. */
export function resolveAgentPromptBlocks(agentId: string): PromptBlocks {
  return AGENT_PROFILES[resolveAgentProfileId(agentId)].blocks;
}
