/**
 * Thin wrapper for the runtime's `skills_load` tool.
 *
 * The tool lives in `runtime/src/agents/skills/tools/load.ts`. What stays here
 * are the two policies the runtime may not import: the note homes
 * (`skill-notes.ts`, chunk 08) and the hint defaults (`prompt-config.ts`,
 * chunk 13), plus the bundle roots. Signature unchanged.
 */

import { resolveEffectiveHintedSkills } from "../../prompt-config/config.js";
import { isHarnessChat } from "../harness-chat.js";
import { limitSkillNoteForLoad, readSkillNoteSources } from "../notes.js";
import { resolvePrefixHeldSkills } from "../prefix-held.js";
import { promptCarriedAtStart } from "../prompt-carried.js";
import { createSkillsLoadTool as createWithDeps, type SkillNoteSources } from "./load.js";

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
 * None for a chat on a coding harness: a compaction there does not empty the
 * record, so it cannot say what the harness still holds.
 */
async function hydratedSkills(ctx: {
  agentId: string;
  sessionKey: string;
  workspaceDir?: string;
}): Promise<ReadonlySet<string>> {
  if (isHarnessChat(ctx.sessionKey)) {
    return new Set();
  }
  const [{ readAlreadyHave }, { currentSkillDigest }] = await Promise.all([
    import("../../../search/hydrate/record.runtime.js"),
    import("../../../search/hydrate/skill.runtime.js"),
  ]);
  const have = await readAlreadyHave(ctx, { currentSkillDigest: (name) => currentSkillDigest(ctx, name) });
  return have.skills;
}

/**
 * Attach the tools loaded skills declare, through the hydrated search's gated
 * attach: the same gates and store write as `tools_load`. Loaded only when a
 * load has a skill that declares tools.
 */
async function attachDeclaredTools(
  ctx: { agentId: string; sessionKey: string; senderIsOwner?: boolean },
  names: readonly string[],
) {
  const { attachTools } = await import("../../../search/hydrate/attach.runtime.js");
  return attachTools(ctx, names);
}

/**
 * Record the skills a load put in this chat in the hydration record, with the
 * digest the search keeps (`skill.runtime.ts`), so a changed skill reads as
 * not had.
 */
async function recordLoaded(
  ctx: { agentId: string; sessionKey: string },
  loaded: ReadonlyArray<{ name: string; content: string; notes: SkillNoteSources | null }>,
) {
  const [{ recordHydrated }, { digestOfSkill }] = await Promise.all([
    import("../../../search/hydrate/record.runtime.js"),
    import("../../../search/hydrate/skill.runtime.js"),
  ]);
  const none: SkillNoteSources = { shared: null, user: null, project: null };
  const skills = Object.fromEntries(loaded.map((s) => [s.name, digestOfSkill(s.content, s.notes ?? none)]));
  await recordHydrated(ctx, { skills });
}

export function createSkillsLoadTool(
  bundledRoots: BundledRootsFn,
  workspaceDir?: string,
  agentId?: string,
  registrationSessionKey?: string,
  opts?: { sandbox?: boolean; senderIsOwner?: boolean },
) {
  return createWithDeps(
    {
      resolveEffectiveHintedSkills,
      resolvePrefixHeldSkills,
      hydratedSkills,
      promptCarriedAtStart,
      attachDeclaredTools,
      recordLoaded,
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
