/**
 * The sections of plugin-state.json that are keyed by agent id, in one list,
 * for the callers that take an agent out of several of them at once: the one
 * removal of a deleted agent's stored record (`remove.ts`), the settling of a
 * newly registered agent, which clears what an earlier agent of its id left
 * (`settle.ts`), and the one-time clear of entries that deletes before those
 * left behind (`migrations/2026-11-11-stranded-plugin-state-entries.ts`).
 *
 * Each section's module still owns its key, its shape and its cache. What is
 * here is the fact that there are five of them, which is the fact the teardown
 * got wrong: it removed one, at a path the file had not been at since the
 * plugin moved into core, and nothing removed the owner, the title or the
 * usage count at all.
 *
 * Entries are taken out of the RAW document, not out of a section's parsed
 * map: an entry this build cannot parse is still about that agent, and the
 * other agents' entries are written back exactly as they were found.
 */
import { PRELOAD_SKILLS_STATE_KEY } from "../registry/preload-skills.js";
import { AGENT_TITLE_STATE_KEY, loadAgentTitleCache } from "../registry/title.js";
import { AGENT_OWNER_STATE_KEY, loadAgentOwnershipCache } from "../sandbox/ownership.js";
import { adoptToolConfigFrom, TOOL_CONFIG_STATE_KEY } from "../tools/registry/agent-tool-config.js";
import { AGENT_USAGE_STATE_KEY } from "../usage/rpc.js";
import type { PluginState } from "./plugin-state-file.js";

type AgentKeyedSection = {
  key: string;
  /** Brings the section's in-memory cache in line with a document just written. */
  adopt?: (state: PluginState) => void;
};

/** The stored tool override: an operator's tool group and denied tools for the agent. */
export const TOOL_OVERRIDE_SECTION: AgentKeyedSection = { key: TOOL_CONFIG_STATE_KEY, adopt: adoptToolConfigFrom };

/** Owner, title, preload list and usage count: nothing an agent's tools are resolved from. */
export const DESCRIPTIVE_SECTIONS: readonly AgentKeyedSection[] = [
  { key: AGENT_OWNER_STATE_KEY, adopt: loadAgentOwnershipCache },
  { key: AGENT_TITLE_STATE_KEY, adopt: loadAgentTitleCache },
  { key: PRELOAD_SKILLS_STATE_KEY },
  { key: AGENT_USAGE_STATE_KEY },
];

export const AGENT_KEYED_SECTIONS: readonly AgentKeyedSection[] = [TOOL_OVERRIDE_SECTION, ...DESCRIPTIVE_SECTIONS];

/**
 * The sections `agent_create` writes for the agent it is making before it
 * registers it, by the name a creation calls each. An entry in one of them is
 * then the new agent's own and not an earlier agent's (`settle.ts`).
 */
export const SECTIONS_WRITTEN_AT_CREATION = {
  owner: AGENT_OWNER_STATE_KEY,
  title: AGENT_TITLE_STATE_KEY,
  preloadSkills: PRELOAD_SKILLS_STATE_KEY,
} as const;

export type SectionWrittenAtCreation = keyof typeof SECTIONS_WRITTEN_AT_CREATION;

function agentKeyedMap(state: PluginState, key: string): Record<string, unknown> | undefined {
  const section = state[key];
  // Checked on this line: a non-null, non-array object is a map of entries.
  return section && typeof section === "object" && !Array.isArray(section)
    ? (section as Record<string, unknown>)
    : undefined;
}

/** Every agent id the given sections of the document hold an entry for. */
export function agentIdsInPluginState(state: PluginState, sections: readonly AgentKeyedSection[]): string[] {
  return [...new Set(sections.flatMap((section) => Object.keys(agentKeyedMap(state, section.key) ?? {})))];
}

/**
 * Take the entries of every agent `gone` names out of the given sections of
 * the document, in place. Answers how many entries each section lost, leaving
 * out the sections that lost none. For use inside one update of the file.
 */
export function forgetAgentsInPluginState(
  state: PluginState,
  sections: readonly AgentKeyedSection[],
  gone: (agentId: string) => boolean,
): Record<string, number> {
  const removed: Record<string, number> = {};
  for (const { key } of sections) {
    const map = agentKeyedMap(state, key);
    const ids = Object.keys(map ?? {}).filter(gone);
    for (const agentId of ids) {
      delete map?.[agentId];
    }
    if (ids.length > 0) {
      removed[key] = ids.length;
    }
  }
  return removed;
}

/** After that update has been written: each section's cache answers from the document as it now is. */
export function adoptPluginStateSections(state: PluginState, sections: readonly AgentKeyedSection[]): void {
  for (const section of sections) {
    section.adopt?.(state);
  }
}
