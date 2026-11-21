/**
 * Give the harness agents an instance already has the agents page's
 * "Harnesses" tag, once (`agents/agent-harness/tag.ts`).
 *
 * WHY. From this build every harness agent is tagged as it is made: the seeded
 * `claude` and `codex` when they are first seeded, every other one when it is
 * created. Those made before this build have no tag, so the page shows them
 * apart from the rest.
 *
 * WHAT IT DOES. Every agent with a row of `agent_harness` (1p.db) that does
 * not carry the tag gets it beside its other tags, through the tag store. An
 * agent whose tags cannot be written is said once
 * (`evt=harness_agent_tag_skipped`) and left as it is: one bad row never
 * fails the pass for every agent.
 *
 * WHAT IT DOES NOT. Run again: a person who takes the tag off afterwards keeps
 * it off. Take any tag away.
 *
 * The tags live in the orchestration store, outside the runner's `1p.db`
 * transaction, so each agent's tags are written in their own transaction
 * (`setAgentTags`); a pass after an interrupted one tags only the agents still
 * without it.
 */

import { listAgentHarnesses } from "../agents/agent-harness/store.js";
import { giveHarnessAgentTag, HARNESS_AGENT_TAG, hasHarnessAgentTag } from "../agents/agent-harness/tag.js";
import { getAgentTags } from "../agents/tags/store.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { PlayerOneMigration } from "./types.js";

export const HARNESS_AGENT_TAG_ID = "2026-11-21-harness-agent-tag";

/** The stable name of the line that says how many harness agents were tagged. */
export const HARNESS_AGENT_TAG_EVENT = "harness_agent_tag";

/** The stable name of the line for one harness agent whose tags could not be written. */
export const HARNESS_AGENT_TAG_SKIPPED_EVENT = "harness_agent_tag_skipped";

/** The harness agents without the tag. */
function untaggedHarnessAgents(): string[] {
  return listAgentHarnesses()
    .map((row) => row.agentId)
    .filter((agentId) => !hasHarnessAgentTag(getAgentTags(agentId)));
}

export const migration: PlayerOneMigration = {
  id: HARNESS_AGENT_TAG_ID,
  introducedIn: "4.0.38",
  kind: "boot-once",
  run: ({ log }) => {
    let given = 0;
    for (const agentId of untaggedHarnessAgents()) {
      try {
        if (giveHarnessAgentTag(agentId)) {
          given += 1;
        }
      } catch (error) {
        log.warn(
          `evt=${HARNESS_AGENT_TAG_SKIPPED_EVENT} agent=${agentId}: its tags could not be written, so it goes without the ${HARNESS_AGENT_TAG} tag (${formatErrorMessage(error).slice(0, 120)})`,
        );
      }
    }
    log.info(
      `evt=${HARNESS_AGENT_TAG_EVENT} tagged=${given}: each harness agent made before this build is tagged ${HARNESS_AGENT_TAG}`,
    );
  },
  verify: () => untaggedHarnessAgents().length === 0,
};
