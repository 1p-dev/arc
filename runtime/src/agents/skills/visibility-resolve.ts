/**
 * Thin caller for runtime skill-visibility resolution.
 *
 * The decision -- what is force-loaded, hinted or merely discoverable, in what
 * order, and in which prompt cache scope -- lives in the runtime
 * (`runtime/src/agents/skills/visibility.ts`, reached through
 * `player-one/plugin-sdk/player-one-skills`). This file gathers the four things the runtime
 * cannot reach for itself and passes them in:
 *
 *   - the agent's resolved skills policy, from prompt-config, which chunk 13
 *     moved to `runtime/src/agents/prompt-config/config.ts` and this file now
 *     reaches through `player-one/plugin-sdk/player-one-prompt-config`. Both halves of the
 *     decision are runtime-owned again, so nothing but this gathering step has
 *     to stay in the plugin;
 *   - whether the agent is jailed;
 *   - the names a live mode force-loads this turn, from the voice-call and
 *     speak-back registries, and from the store when the chat is one somebody
 *     on another instance started;
 *   - the search index and the workspace / project discovery functions, from
 *     `skills-sync.ts`.
 *
 * `resolveSkillVisibility` keeps its signature, so nothing that calls it had to
 * change.
 */

import { a2aHostedTurnForceLoadedSkills, resolveA2aHostedTurn } from "../../a2a/conversation/hosted-turn.js";
import { a2aOpenTurnForceLoadedSkills, resolveA2aOpenTurn } from "../../a2a/open/turn.js";
import { shouldUseSpeakBackMode, SPEAK_BACK_SKILL } from "../../voice/conversation-modes.js";
import { hasActiveRemoteLiveVoiceCall, hasActiveVoiceCall, VOICE_SKILL } from "../../voice/sessions.js";
import type { PromptConfig } from "../prompt-config/config.js";
import { getEffectiveSkillsConfig } from "../prompt-config/config.js";
import { livePromptCarried } from "./prompt-carried.js";
// These were reached through the plugin's `skills-sync.ts`, which only
// RE-EXPORTS them from the runtime; the tie was spurious, so they come from
// the runtime module directly and nothing has to be injected.
import { discoverProjectSkills, discoverWorkspaceSkills, getSearchIndex } from "./sync.js";
import { resolveSkillVisibilityFromInputs, type PromptSkillScope, type ResolvedSkillVisibility } from "./visibility.js";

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
    const { isAgentJailed } = await import("../policy/local-resource-principal.js");
    isSandbox = isAgentJailed(agentId);
  } catch {
    /* fall through */
  }

  // A live voice call force-loads the speech skill, derived from the live call
  // registry (the single source of truth for "in voice mode") -- re-checked
  // every turn, so it can never get stuck on or off the way a persisted pin
  // could. The voice-bot drives the registry on connect/disconnect. Not on a
  // remote live voice call (Fast voice): a provider's voice model does the
  // talking and nothing the agent writes is spoken; that call's own skill,
  // channel-remote-live-voice, is pinned in the session's loadedSkills.
  const voiceForced = hasActiveVoiceCall(sessionKey) && !hasActiveRemoteLiveVoiceCall(sessionKey) ? [VOICE_SKILL] : [];
  const modeForced = shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_SKILL] : [];
  // A chat somebody on another instance started: every reply in it is sent to
  // them, so the rules for that are in the prompt by the fact, the way the
  // speech rules are during a call. Loading them was the model's choice once,
  // and it made it in its first turn and not in the later ones.
  const hostedForced = a2aHostedTurnForceLoadedSkills(resolveA2aHostedTurn(sessionKey));

  // A conversation on a public link does not carry `sandbox-remember`: it
  // instructs the model to call a tool an open turn is not given. The same
  // fact the tool decider reads, so the prompt and the tool list agree.
  const effective = getEffectiveSkillsConfig(config, agentId, isSandbox);
  const forceLoaded = a2aOpenTurnForceLoadedSkills(resolveA2aOpenTurn(sessionKey), effective.forceLoaded);

  return await resolveSkillVisibilityFromInputs(
    {
      effective: { ...effective, forceLoaded },
      isSandbox,
      modeForced: [...voiceForced, ...modeForced, ...hostedForced],
      searchIndex: getSearchIndex(),
      discoverWorkspaceSkills,
      discoverProjectSkills,
      promptCarriedSkills: livePromptCarried({ agentId, sessionKey, workspaceDir }),
    },
    agentId,
    sessionKey,
    workspaceDir,
  );
}
