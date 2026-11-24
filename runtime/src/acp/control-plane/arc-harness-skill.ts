/**
 * The `arc-harness` skill as a harness in an arc is given it on its first
 * prompt or in its hand-over: the skill's body and its notes, from the loader
 * context_search inlines skills with (`search/hydrate/skill.runtime.ts`), so
 * the text is never copied and a note on the skill reaches every harness. It
 * resolves for the harness's own agent and its workspace, as that search does,
 * so the agent's own notes and a workspace copy of the skill come with it.
 *
 * It is carried rather than named by a path: a harness on a paired computer
 * cannot read the gateway's disk (T-7b503022539d), so the source line, which
 * names the file there, is left out too.
 */

import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";

const log = createSubsystemLogger("mcp");

export const ARC_HARNESS_SKILL = "arc-harness";

/**
 * The skill's text with its notes, resolved for the harness's own agent; undefined when it does not resolve or
 * cannot be read, which leaves the session the words a harness outside an arc is told rather than fail its start.
 */
export async function loadArcHarnessSkill(sessionKey: string): Promise<string | undefined> {
  try {
    const { loadSkillBody } = await import("../../search/hydrate/skill.runtime.js");
    const agentId = resolveAgentIdFromSessionKey(sessionKey);
    const loaded = await loadSkillBody(
      { agentId, sessionKey, workspaceDir: resolveAgentWorkspaceDir(loadConfig(), agentId) },
      ARC_HARNESS_SKILL,
      { omitSource: true },
    );
    if (!loaded) {
      log.warn(`evt=arc_harness_skill_missing session=${sessionKey}`);
    }
    return loaded?.body.trim() || undefined;
  } catch (error) {
    log.warn(`evt=arc_harness_skill_failed session=${sessionKey} error=${formatErrorMessage(error)}`);
    return undefined;
  }
}
