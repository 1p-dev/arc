import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { projectSkillScope, type ProjectSkillScope } from "../agents/skills/project-skill-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveProjectSkillLibraryRoot } from "./skills-store.js";
import { PASSTHROUGH_AGENT_ID } from "./types.js";

export type SessionProjectSkillsContext = {
  /**
   * The session's project skill scope. Its key stamps the native snapshot and
   * keys its staleness; its ids pick the snapshot version.
   */
  scope: ProjectSkillScope;
  /**
   * The nearest layer's searchable library root. The native skill builder
   * reads one project library (`projectSkillsDir` in agents/skills/workspace.ts),
   * so it must be widened before the scope can carry a second layer.
   */
  skillsDir: string;
};

/**
 * Resolve the project skill scope of one live session for the native skill
 * builder. The jail is read here from the sandbox config; the scope decides
 * what a sandboxed or passthrough session receives, which is no project root.
 */
export function resolveSessionProjectSkillsContext(params: {
  cfg?: PlayerOneConfig;
  sessionKey?: string;
  agentId?: string;
}): SessionProjectSkillsContext | null {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || params.agentId === PASSTHROUGH_AGENT_ID) {
    return null;
  }
  const sandbox = resolveSandboxRuntimeStatus({ cfg: params.cfg, sessionKey });
  const scope = projectSkillScope({ sessionKey, agentId: sandbox.agentId, sandbox: sandbox.sandboxed });
  const nearest = scope.layers.at(0);
  if (!nearest) {
    return null;
  }
  try {
    return { scope, skillsDir: resolveProjectSkillLibraryRoot(nearest.projectId, "skills") };
  } catch {
    return null;
  }
}
