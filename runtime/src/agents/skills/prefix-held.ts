/**
 * The skills an agent's prompt prefix already holds.
 *
 * A search leaves these out and `skills_load` skips them: the body is in every
 * turn already, so a row or a second copy only spends tokens on what the agent
 * has. This used to be a name pattern (`nano-*`, operator ruling 2026-09-16);
 * it is the agent's own force-loaded set now, so a skill that left the prefix
 * is findable and a nano skill another role does not force-load is too
 * (private-repo/1p/plans/hydrated-context-search/, "Everything searchable").
 *
 * The set is the one `visibility-resolve.ts` hands the prompt builder:
 * `getEffectiveSkillsConfig` over the agent's persisted prompt config, or the
 * role defaults when there is none or it cannot be read. What a turn adds on
 * top (a live voice call, a skill pinned with `persistent`) is session state,
 * not the agent's list, and the hydration record covers it.
 *
 * A chat on a coding harness has no such prefix (`harness-chat.ts`), so it
 * holds nothing here and a load gives it the agent's always-on skills.
 *
 * Takes the same arguments as `resolveEffectiveHintedSkills`, its neighbour
 * in prompt-config, and is injected the same way.
 */

import { isAgentJailed } from "../policy/local-resource-principal.js";
import {
  getDefaultConfig,
  getEffectiveSkillsConfig,
  getPromptConfigCached,
  type PromptConfig,
} from "../prompt-config/config.js";
import { resolveRoleHint } from "../prompt-config/roles.js";
import { isHarnessChat, skillsNotForChat } from "./harness-chat.js";

/** Resolves the skills this agent's prefix holds; the shape the tools and the search are given. */
export type ResolvePrefixHeldSkills = (
  agentId: string,
  workspaceDir?: string,
  /** The chat asking; without it, the agent's Arc chats are meant. */
  sessionKey?: string,
) => Promise<ReadonlySet<string>>;

const NOTHING_HELD: ReadonlySet<string> = new Set();

/**
 * The prompt config the agent's prompt is built from: the workspace's stored
 * one through the builder's own cache, or the role's defaults when there is
 * none or it cannot be read, as the hint resolver reads it.
 */
export async function readPromptConfigFor(agentId: string, workspaceDir?: string): Promise<PromptConfig> {
  const role = resolveRoleHint(agentId);
  if (workspaceDir) {
    try {
      return await getPromptConfigCached(workspaceDir, role);
    } catch {
      // An unreadable config is the role's defaults.
    }
  }
  return getDefaultConfig(role);
}

/**
 * The agent's effective force-loaded skill names. An unknown caller (no agent
 * id) holds nothing, so nothing is left out for it, and neither does a chat on
 * a coding harness.
 */
export async function resolvePrefixHeldSkills(
  agentId: string | undefined,
  workspaceDir?: string,
  sessionKey?: string,
): Promise<ReadonlySet<string>> {
  if (!agentId || isHarnessChat(sessionKey)) {
    return NOTHING_HELD;
  }
  // The prompt builder's own question, asked the same way: a jailed agent's
  // prefix is the sandbox kernel, not the nano stack.
  const isSandbox = isAgentJailed(agentId);
  const config = await readPromptConfigFor(agentId, workspaceDir);
  return new Set(getEffectiveSkillsConfig(config, agentId, isSandbox).forceLoaded);
}

/** What a skill search leaves out for this chat: what its prefix holds, and what its kind of chat is not given. */
export async function resolveSkillsLeftOutOfSearch(
  agentId: string | undefined,
  workspaceDir?: string,
  sessionKey?: string,
): Promise<ReadonlySet<string>> {
  const held = await resolvePrefixHeldSkills(agentId, workspaceDir, sessionKey);
  return new Set([...held, ...skillsNotForChat(sessionKey)]);
}
