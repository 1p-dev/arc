/**
 * Thin caller for gateway skill-visibility resolution.
 *
 * The decision -- what is force-loaded, hinted or merely discoverable, in what
 * order, and in which prompt cache scope -- lives in the gateway
 * (`easyclaw/src/agents/skills/visibility.ts`, reached through
 * `easy/plugin-sdk/easy-skills`). This file gathers the four things the gateway
 * cannot reach for itself and passes them in:
 *
 *   - the agent's resolved skills policy, from `prompt-config.ts`, which stays
 *     in the plugin until the operator rules on where that policy should live;
 *   - whether the agent is jailed;
 *   - the names a live mode force-loads this turn, from the voice-call and
 *     speak-back registries;
 *   - the search index and the workspace / project discovery functions, from
 *     `skills-sync.ts`.
 *
 * `resolveSkillVisibility` keeps its signature, so nothing that calls it had to
 * change.
 */

import type { PromptConfig } from "./prompt-config.js";
import { getEffectiveSkillsConfig } from "./prompt-config.js";
import {
  discoverProjectSkills,
  discoverWorkspaceSkills,
  getSearchIndex,
} from "./skills-sync.js";
import { hasActiveVoiceCall, VOICE_SKILL } from "./voice-sessions.js";
import { shouldUseSpeakBackMode, SPEAK_BACK_SKILL } from "./conversation-modes.js";
import {
  resolveSkillVisibilityFromInputs,
  type PromptSkillScope,
  type ResolvedSkillVisibility,
} from "easy/plugin-sdk/easy-skills";

export type { PromptSkillScope, ResolvedSkillVisibility };

/**
 * Resolve which skills go into each tier for a given agent and config.
 *
 * @param config - The agent's prompt config
 * @param agentId - The agent's identifier (used for role defaults)
 * @param sessionKey - The current session key (for runtime promotions)
 * @param workspaceDir - The agent's workspace dir
 */
export async function resolveSkillVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  workspaceDir?: string,
): Promise<ResolvedSkillVisibility> {
  // Route sandboxed agents through the sandbox-aware defaults so they
  // force-load only `sandbox-agent-core` (never the nano-skill stack +
  // nano-agent-security) and see no hints.
  let isSandbox = false;
  try {
    const { isAgentSandboxed } = await import("easy/plugin-sdk/easy-agents");
    isSandbox = isAgentSandboxed(agentId);
  } catch { /* fall through */ }

  // A live voice call force-loads the speech skill, derived from the live call
  // registry (the single source of truth for "in voice mode") -- re-checked
  // every turn, so it can never get stuck on or off the way a persisted pin
  // could. The voice-bot drives the registry on connect/disconnect.
  const voiceForced = hasActiveVoiceCall(sessionKey) ? [VOICE_SKILL] : [];
  const modeForced = shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_SKILL] : [];

  return await resolveSkillVisibilityFromInputs(
    {
      effective: getEffectiveSkillsConfig(config, agentId, isSandbox),
      isSandbox,
      modeForced: [...voiceForced, ...modeForced],
      searchIndex: getSearchIndex(),
      discoverWorkspaceSkills,
      discoverProjectSkills,
    },
    agentId,
    sessionKey,
    workspaceDir,
  );
}
