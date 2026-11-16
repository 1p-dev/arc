/**
 * The per-agent `preloadSkills` list in `plugin-state.json` under the state
 * dir, kept beside the agent's profile for callers that still read it from
 * there (the boot hydration seeds profiles from it). The file is shared with
 * the agent title, ownership, tool-config and usage sections, and is read and
 * written through its one owner (`agent-record/plugin-state-file.ts`).
 */

import { updatePluginStateFile } from "../agent-record/plugin-state-file.js";

/** This section's key in plugin-state.json. */
export const PRELOAD_SKILLS_STATE_KEY = "preloadSkills";

/** Persist preloadSkills for an agent to plugin-state.json. */
export async function persistPreloadSkills(agentId: string, skills: string[]): Promise<void> {
  await updatePluginStateFile((pluginState) => {
    const stored = pluginState[PRELOAD_SKILLS_STATE_KEY];
    const map: Record<string, unknown> =
      stored && typeof stored === "object" && !Array.isArray(stored) ? { ...stored } : {};
    map[agentId] = skills;
    pluginState[PRELOAD_SKILLS_STATE_KEY] = map;
  });
}
