/**
 * The per-agent `preloadSkills` list in `plugin-state.json` under the state
 * dir, kept beside the agent's profile for callers that still read it from
 * there (the boot hydration seeds profiles from it). The file is shared with
 * the agent title, ownership, tool-config and usage caches; its one owner
 * lands with the agent-registry move (chunk 13), which is where this writer
 * joins the rest.
 */

import fs from "node:fs/promises";
import { playerOneStatePath } from "../../canon/paths.js";

export const PLUGIN_STATE_BASENAME = "plugin-state.json";

/** Persist preloadSkills for an agent to plugin-state.json. */
export async function persistPreloadSkills(agentId: string, skills: string[]): Promise<void> {
  const pluginStatePath = playerOneStatePath(PLUGIN_STATE_BASENAME);
  let pluginState: Record<string, unknown> = {};
  try {
    pluginState = JSON.parse(await fs.readFile(pluginStatePath, "utf-8"));
  } catch {
    /* first write */
  }
  if (!pluginState.preloadSkills) {
    pluginState.preloadSkills = {};
  }
  (pluginState.preloadSkills as Record<string, string[]>)[agentId] = skills;
  await fs.writeFile(pluginStatePath, JSON.stringify(pluginState, null, 2) + "\n", "utf-8");
}
