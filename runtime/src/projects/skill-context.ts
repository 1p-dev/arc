import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveProjectSkillLibraryRoot } from "./skills-store.js";
import { getSessionProjectId } from "./store.js";
import { PASSTHROUGH_AGENT_ID } from "./types.js";

export type SessionProjectSkillsContext = {
  projectId: string;
  skillsDir: string;
};

/**
 * Resolve the active project's searchable skill root for one live session.
 * Sandboxed and passthrough execution deliberately receives no project root.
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
  if (sandbox.sandboxed || sandbox.agentId === PASSTHROUGH_AGENT_ID) {
    return null;
  }
  try {
    const projectId = getSessionProjectId(sessionKey);
    return {
      projectId,
      skillsDir: resolveProjectSkillLibraryRoot(projectId, "skills"),
    };
  } catch {
    return null;
  }
}
