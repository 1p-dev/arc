import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import {
  projectSkillScope,
  resolveScopeSkillLibraryDirs,
  type ProjectSkillScope,
} from "../agents/skills/project-skill-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { PASSTHROUGH_AGENT_ID } from "./types.js";

export type SessionProjectSkillsContext = {
  /**
   * The session's project skill scope. Its key stamps the native snapshot and
   * keys its staleness; its ids pick the snapshot version.
   */
  scope: ProjectSkillScope;
  /** Every layer's searchable library root, nearest first, for `projectSkillsDirs`. */
  skillsDirs: string[];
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
  const libraries = scope.layers.length > 0 ? resolveScopeSkillLibraryDirs(scope) : null;
  return libraries ? { scope, skillsDirs: libraries.map((library) => library.dir) } : null;
}
