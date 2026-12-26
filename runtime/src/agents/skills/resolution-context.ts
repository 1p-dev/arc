/**
 * The context a skill lookup runs in, and the project it names.
 *
 * A leaf on purpose: the precedence chain (`resolution.ts`) and the project
 * skill scope (`project-skill-scope.ts`) both read the active project, and the
 * scope is read by the chain, so the active project lives below both of them
 * rather than in either. `resolution.ts` re-exports both names for the modules
 * that already import them from there.
 */

import { PASSTHROUGH_AGENT_ID, getSessionProjectId } from "../../projects/store.js";
import type { AgentSkillRole } from "./agent-skill-role.js";

export interface SkillResolutionContext {
  /** Live chat identity. The project is resolved from this on every call. */
  sessionKey?: string;
  /** Explicit project identity for non-chat runtimes such as Flowdown runs. */
  projectId?: string;
  workspaceDir?: string;
  agentId?: string;
  /** Sandboxed agents are deliberately limited to their workspace skills. */
  sandbox?: boolean;
  /**
   * The role whose `skills-<role>` tree to read, for an agent that is not
   * registered yet (provisioning checks the names it is about to persist).
   * A registered agent's role is read from its registration instead.
   */
  role?: AgentSkillRole;
}

/**
 * Resolve the project attached to this execution context. Project state is
 * deliberately read live rather than captured when a tool is registered, so
 * moving an existing chat takes effect on its next tool call or prompt build.
 */
export function resolveActiveProjectId(context: SkillResolutionContext): string | undefined {
  if (context.sandbox || context.agentId === PASSTHROUGH_AGENT_ID) {
    return undefined;
  }
  if (context.projectId?.trim()) {
    return context.projectId.trim();
  }
  if (!context.sessionKey?.trim()) {
    return undefined;
  }
  try {
    return getSessionProjectId(context.sessionKey.trim());
  } catch {
    return undefined;
  }
}
