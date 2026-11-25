/**
 * The `arc-worker` skill as a harness in an arc is given it on its first
 * prompt or in its hand-over: a harness is a worker there, and it takes no
 * pins, so its role skill travels in its instructions (arc skills redesign,
 * 24 Nov 2026: arc-worker replaced arc-harness). The skill's body and its notes, from the loader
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

export const ARC_WORKER_SKILL = "arc-worker";

/**
 * The skill's text with its notes, resolved for the harness's own agent; undefined when it does not resolve or
 * cannot be read, which leaves the session the words a harness outside an arc is told rather than fail its start.
 */
export async function loadArcWorkerSkill(sessionKey: string): Promise<string | undefined> {
  try {
    const { loadSkillBody } = await import("../../search/hydrate/skill.runtime.js");
    const agentId = resolveAgentIdFromSessionKey(sessionKey);
    const loaded = await loadSkillBody(
      { agentId, sessionKey, workspaceDir: resolveAgentWorkspaceDir(loadConfig(), agentId) },
      ARC_WORKER_SKILL,
      { omitSource: true },
    );
    if (!loaded) {
      log.warn(`evt=arc_worker_skill_missing session=${sessionKey}`);
    }
    return loaded?.body.trim() || undefined;
  } catch (error) {
    log.warn(`evt=arc_worker_skill_failed session=${sessionKey} error=${formatErrorMessage(error)}`);
    return undefined;
  }
}
