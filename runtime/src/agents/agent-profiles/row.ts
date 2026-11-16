/**
 * An agent's profile as its row of `agent_profiles` in 1p.db says
 * (`store.ts`), whether somebody chose it or it was worked out when the agent
 * was registered (`guess.ts`). The row is the agent's profile: `resolve.ts`
 * answers with it after the reserved ids and the jail.
 *
 * Apart from `resolve.ts` so that the prompt-config readers can ask without
 * importing the inference and the registry behind it. The reserved system
 * agents have none: their profiles are fixed by their id, whatever a row says.
 *
 * A guessed `public` row is no row. The jail is read ahead of any row, so
 * such a row decides something only for an agent out of the jail, and a guess
 * must not keep that agent public: the row records a jail since lifted, or
 * the instance's default jail as a build before 2026-11-11 recorded it. A
 * chosen `public` row stands, jailed or not, since teams refuse an agent of
 * the public profile whether or not it is sandboxed (`teams/eligibility.ts`).
 * An agent of the `support` tool group is worked out `public` all the same.
 *
 * This is on every prompt build, so a row that cannot be read is no row, and
 * the failure is logged.
 */

import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../policy/system-agents.js";
import { type AgentProfileProvenance, readAgentProfileRow } from "./store.js";
import { AGENT_PROFILES, type AgentProfileDefinition, type AgentProfileId, isAgentProfileId } from "./table.js";

const log = createSubsystemLogger("agent-profiles");

/** How long one failure is not said again, and how many different ones are remembered. */
const READ_FAILURE_LOG_EVERY_MS = 10 * 60_000;
const READ_FAILURES_REMEMBERED = 16;

// When each failure was last said, by its message. The read is made for every
// agent on every turn, so a failure that lasts is said once an interval, and a
// different one (a table gone after the database was only busy) is said when
// it first happens: a failed read gives an agent the profile it is worked out
// to have, which for an agent created with a lean profile is a wider prompt,
// and nobody should learn that from the first line of a long-running process
// alone.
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
    `the profile rows could not be read from 1p.db, so each agent is given the profile it is worked out to have (agent ${agentId}): ${reason}`,
  );
}

/** A row as stored: its profile may be one this image does not know. */
export type StoredProfileRow = { readonly profile: string; readonly provenance: AgentProfileProvenance };

/** The profile a row gives its agent, or undefined when it gives none (an unknown profile, or a guessed `public`). */
export function profileOfRow(row: StoredProfileRow): AgentProfileId | undefined {
  if (!isAgentProfileId(row.profile)) {
    return undefined;
  }
  return row.provenance === "guessed" && row.profile === "public" ? undefined : row.profile;
}

/**
 * The profile an agent's row gives it, if it has a row that gives one.
 *
 * 1p.db failing (a first boot whose migration threw part way leaves a
 * connection with no `agent_profiles` table) must not cost a turn its prompt:
 * the hook that asks is caught above it, and the turn would run with no Player
 * One prompt at all. So a read that throws answers as an agent with no row
 * does.
 */
export function agentProfileOfRow(agentId: string): AgentProfileId | undefined {
  if (agentId === ENGRAM_AGENT_ID || agentId === PASSTHROUGH_AGENT_ID) {
    return undefined;
  }
  try {
    const row = readAgentProfileRow(agentId);
    return row ? profileOfRow(row) : undefined;
  } catch (error) {
    logReadFailure(agentId, error);
    return undefined;
  }
}

/**
 * The exact profile an agent's row names (`exact` in table.ts, the coding
 * profile), which is where that agent's skills and loaded tools are read
 * from. Undefined for every other agent, whose lists are looked up as they
 * were before profiles. Only a creator gives an exact profile: nothing an
 * agent is worked out to be is one. A row that cannot be read is no row, so
 * such an agent then carries the wider lists its id names while its
 * registered tool policy stays as narrow as it was made.
 */
export function exactAgentProfile(agentId: string): AgentProfileDefinition | undefined {
  const profile = agentProfileOfRow(agentId);
  return profile && AGENT_PROFILES[profile].exact ? AGENT_PROFILES[profile] : undefined;
}
