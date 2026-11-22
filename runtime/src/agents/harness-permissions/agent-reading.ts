/**
 * Whether an agent is a harness agent, for a rule that refuses one, when its
 * `agent_harness` row may not be readable (the security re-read of lane H,
 * 22 Nov 2026). `isHarnessAgent` answers an unreadable row as "ordinary",
 * which let a harness agent's non-ACP key and a `teammate` start through the
 * ordinary path while 1p.db was failing.
 *
 * With the row unreadable, what is known without it decides: a seeded harness
 * id (`claude`, `codex`) needs no read at all, and another agent counts when
 * its profile row says `harness`. An agent with neither stays ordinary, so a
 * database fault never refuses every agent. A seeded id whose row reads, and
 * says it is no harness agent (an ordinary agent that took the id before the
 * seed), stays ordinary.
 */

import { readHarnessAgentState } from "../agent-harness/execution-kind.js";
import { isSeededHarnessAgentId } from "../agent-harness/seeded.js";
import { agentProfileOfRow } from "../agent-profiles/row.js";

/** `unreadable`: the row could not be read, and the agent is one as far as can be told without it. */
export type HarnessAgentReading = "harness" | "ordinary" | "unreadable";

export type HarnessAgentReadingFacts = {
  state: (agentId: string) => "harness" | "ordinary" | "unreadable";
  profile: (agentId: string) => string | undefined;
};

const STORED_FACTS: HarnessAgentReadingFacts = {
  state: readHarnessAgentState,
  profile: agentProfileOfRow,
};

export function readHarnessAgentForRefusal(
  agentId: string,
  facts: HarnessAgentReadingFacts = STORED_FACTS,
): HarnessAgentReading {
  const state = facts.state(agentId);
  if (state !== "unreadable") {
    return state;
  }
  return isSeededHarnessAgentId(agentId) || facts.profile(agentId) === "harness" ? "unreadable" : "ordinary";
}
