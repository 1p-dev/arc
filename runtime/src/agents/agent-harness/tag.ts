/**
 * The tag every harness agent carries on the agents page, which groups and
 * filters by tag (`agents/tags/store.ts`): "Harnesses", one for all of them,
 * since the provider badge already says which harness each one runs.
 *
 * GIVEN ONCE, as a harness agent is made: when a seeded one is first seeded
 * (`seed.ts`), when one is created (`registry/create.ts`), and to the harness
 * agents an instance had before this build, by a one-time step
 * (`migrations/2026-11-21-harness-agent-tag.ts`). Nothing gives it again, so a
 * person who takes it off an agent keeps it off, across restarts.
 */

import { getAgentTags, setAgentTags } from "../tags/store.js";

export const HARNESS_AGENT_TAG = "Harnesses";

export type HarnessAgentTagDeps = {
  getTags: (agentId: string) => string[];
  setTags: (agentId: string, tags: string[]) => unknown;
};

const TAG_STORE: HarnessAgentTagDeps = { getTags: getAgentTags, setTags: setAgentTags };

/** Whether the tags hold it, in any case, as the tag store compares them. */
export function hasHarnessAgentTag(tags: readonly string[]): boolean {
  const wanted = HARNESS_AGENT_TAG.toLocaleLowerCase();
  return tags.some((tag) => tag.trim().toLocaleLowerCase() === wanted);
}

/** Give the agent the tag beside the ones it has; true when it was given now. */
export function giveHarnessAgentTag(agentId: string, deps: HarnessAgentTagDeps = TAG_STORE): boolean {
  const tags = deps.getTags(agentId);
  if (hasHarnessAgentTag(tags)) {
    return false;
  }
  deps.setTags(agentId, [...tags, HARNESS_AGENT_TAG]);
  return true;
}
