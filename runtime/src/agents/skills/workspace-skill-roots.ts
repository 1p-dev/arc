/**
 * The skill trees a workspace carries for the agent that runs in it, relative
 * to the workspace root and spelt with `/`.
 *
 * `skills/` is Player One's own and `.agents/skills/` is the shared Agent
 * Skills location other harnesses read too. The loader reads both into the
 * agent's skill list (`workspace.ts`), the watcher watches both
 * (`refresh.ts`), and a jailed agent may not change either
 * (`workspaces/tools/shared.ts`). All three read the names from here, so a root
 * the loader starts reading is one the jail covers too.
 *
 * A leaf on purpose: the workspace file tools import it, and the skill loader's
 * own modules are heavier than a list of two names should cost them.
 */

/** Player One's workspace skill root. */
export const WORKSPACE_SKILLS_DIR = "skills";

/** The shared Agent Skills root inside a workspace. */
export const WORKSPACE_AGENTS_SKILLS_DIR = ".agents/skills";

/** Every skill root a workspace carries. */
export const WORKSPACE_SKILL_ROOTS = [WORKSPACE_SKILLS_DIR, WORKSPACE_AGENTS_SKILLS_DIR] as const;
