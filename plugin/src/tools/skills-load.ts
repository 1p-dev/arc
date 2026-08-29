/**
 * Thin wrapper for the gateway's `skills_load` tool.
 *
 * The tool lives in `easyclaw/src/agents/skills/tools/load.ts`. What stays here
 * are the two policies the gateway may not import: the note homes
 * (`skill-notes.ts`, chunk 08) and the hint defaults (`prompt-config.ts`,
 * chunk 13), plus the bundle roots. Signature unchanged.
 */

import { createSkillsLoadTool as createWithDeps } from "easy/plugin-sdk/easy-skills";
import { resolveEffectiveHintedSkills } from "easy/plugin-sdk/easy-prompt-config";
import { limitSkillNoteForLoad, readSkillNoteSources } from "easy/plugin-sdk/easy-memory";
import { bundledRoots } from "../skills-sync.js";

export { classifySkillChangeRoute, type SkillChangeRoute } from "easy/plugin-sdk/easy-skills";

export function createSkillsLoadTool(
  workspaceDir?: string,
  agentId?: string,
  registrationSessionKey?: string,
  opts?: { sandbox?: boolean },
) {
  return createWithDeps(
    {
      resolveEffectiveHintedSkills,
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
