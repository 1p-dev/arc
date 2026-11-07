/**
 * Thin wrapper for the runtime's `skills_load` tool.
 *
 * The tool lives in `runtime/src/agents/skills/tools/load.ts`. What stays here
 * are the two policies the runtime may not import: the note homes
 * (`skill-notes.ts`, chunk 08) and the hint defaults (`prompt-config.ts`,
 * chunk 13), plus the bundle roots. Signature unchanged.
 */

import { resolveEffectiveHintedSkills } from "../../prompt-config/config.js";
import { limitSkillNoteForLoad, readSkillNoteSources } from "../notes.js";
import { resolvePrefixHeldSkills } from "../prefix-held.js";
import { createSkillsLoadTool as createWithDeps } from "./load.js";

export { classifySkillChangeRoute, type SkillChangeRoute } from "./load.js";

/**
 * Where the plugin's own BUNDLED skill content sits. INJECTED, because only
 * the plugin can answer it: `__dirname` means the plugin root inside the built
 * bundle and something else anywhere else. `plugin/src/skills-sync.ts` is the
 * 62-line wrapper that computes it, and it stays in the plugin for exactly
 * that reason (chunk 23).
 */
export type BundledRootsFn = () => string[];

/**
 * The skills the hydrated search inlined into this chat's window, unchanged
 * since: read from the session's hydration record, loaded only when asked.
 */
async function hydratedSkills(ctx: { agentId: string; sessionKey: string; workspaceDir?: string }) {
  const [{ readAlreadyHave }, { currentSkillDigest }] = await Promise.all([
    import("../../../search/hydrate/record.runtime.js"),
    import("../../../search/hydrate/skill.runtime.js"),
  ]);
  const have = await readAlreadyHave(ctx, { currentSkillDigest: (name) => currentSkillDigest(ctx, name) });
  return have.skills;
}

export function createSkillsLoadTool(
  bundledRoots: BundledRootsFn,
  workspaceDir?: string,
  agentId?: string,
  registrationSessionKey?: string,
  opts?: { sandbox?: boolean },
) {
  return createWithDeps(
    {
      resolveEffectiveHintedSkills,
      resolvePrefixHeldSkills,
      hydratedSkills,
      readSkillNoteSources,
      // The plugin's default parameter narrows to the literal 4096; the seam
      // takes any limit, so widen it rather than loosen the seam's type.
      limitSkillNoteForLoad: (content: string, limitBytes?: number) =>
        limitSkillNoteForLoad(content, limitBytes as 4096 | undefined),
      bundledRoots,
    },
    workspaceDir,
    agentId,
    registrationSessionKey,
    opts,
  );
}
