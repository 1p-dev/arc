/**
 * Which of a session's loaded skills the system prompt carries.
 *
 * A pin, a `persistent` load and a start's skills all go to `loadedSkills`, and
 * the prompt rebuilds each one every turn, so it survives a compaction. A skill
 * the chat already holds in full from a tool result (`skills_load`, a hydrated
 * search, a tool's guide) is not rebuilt as well: the hydration record says it
 * is in the window, the same record `skills_load` reads before it loads
 * anything (`search/hydrate/record.ts`), and a compaction empties it, so the
 * next turn carries the skill again. One signal, so the text is never in the
 * window twice.
 *
 * Cache cost, accepted (operator, 2026-11-11: a pin must never re-send a skill
 * the chat already holds). The prompt moves when a pinned skill leaves it
 * because the chat took the text by a load, and when it returns after a
 * compaction, which moves the cached prefix anyway; each is a deliberate skill
 * event, and the usual flows make the prompt change less: a skill loaded by
 * hand and then pinned is never added to it, and a pinned skill loaded in the
 * same run never joins it until a compaction.
 *
 * Two callers ask it: the prompt build, of the row as it is now, and
 * `skills_load`, of the row its run started with, which is the row the run's
 * prompt was built from. A skill pinned during a run is not in that run's
 * prompt, so a load of it in the same run delivers, and the next run's prompt
 * leaves it out because the load recorded it. An agent whose prompt does not
 * carry loaded skills at all (`promptCarriesLoadedSkills`) has none carried,
 * and neither has a chat on a coding harness (`harness-chat.ts`).
 */
import type { SkillWindowRow } from "../../config/sessions/types.js";
import { promptCarriedSkills } from "../../search/hydrate/record.js";
import { readSkillWindowRow } from "../../sessions/session-skill-state.js";
import { promptCarriesLoadedSkills } from "../prompt-config/config.js";
import { isHarnessChat } from "./harness-chat.js";
import { readPromptConfigFor } from "./prefix-held.js";
import { skillNamesNow } from "./renamed-skills.js";
import { resolveSkillWithContext } from "./resolution.js";

/** The calling agent and its chat, and the workspace its skills resolve in. */
export type PromptCarriedContext = {
  agentId: string;
  sessionKey: string;
  workspaceDir?: string;
};

/** Of `loaded`, those the prompt carries for the window `row` describes. */
export async function promptCarriedFor(
  ctx: PromptCarriedContext,
  row: SkillWindowRow | undefined,
  loaded: readonly string[],
): Promise<string[]> {
  if (loaded.length === 0) {
    return [];
  }
  const [{ skillsWindowHolds }, { currentSkillDigest }] = await Promise.all([
    import("../../search/hydrate/record.runtime.js"),
    import("../../search/hydrate/skill.runtime.js"),
  ]);
  const held = await skillsWindowHolds(row, loaded, { currentSkillDigest: (name) => currentSkillDigest(ctx, name) });
  return promptCarriedSkills(loaded, held);
}

/** For the prompt build: of `loaded`, those this turn's prompt carries, read from the row now. */
export function livePromptCarried(ctx: PromptCarriedContext): (loaded: readonly string[]) => Promise<string[]> {
  return async (loaded) => await promptCarriedFor(ctx, readSkillWindowRow(ctx.agentId, ctx.sessionKey), loaded);
}

/**
 * For `skills_load`: the skills the prompt of the run being built now carries,
 * worked out at once from the row as it stands and asked for later. Taking the
 * row at the run's start is the point: a skill pinned since is not in this
 * run's prompt, and a compaction since has emptied the record without changing
 * that prompt. The digests are compared now too, so a skill edited later in the
 * run is still the one the prompt holds. A failed read carries nothing, which
 * lets the load deliver.
 */
export function promptCarriedAtStart(ctx: PromptCarriedContext): () => Promise<ReadonlySet<string>> {
  const row = readSkillWindowRow(ctx.agentId, ctx.sessionKey);
  const none: ReadonlySet<string> = new Set();
  if (!row?.loadedSkills?.length || isHarnessChat(ctx.sessionKey)) {
    return async () => none;
  }
  const carried = (async (): Promise<ReadonlySet<string>> => {
    const config = await readPromptConfigFor(ctx.agentId, ctx.workspaceDir);
    if (!promptCarriesLoadedSkills(config)) {
      return none;
    }
    // As the prompt gives them: a retired name held is its successor (`skillNamesNow`).
    const context = { sessionKey: ctx.sessionKey, workspaceDir: ctx.workspaceDir, agentId: ctx.agentId };
    const held = await skillNamesNow(row.loadedSkills ?? [], async (name) =>
      Boolean(await resolveSkillWithContext(name, context)),
    );
    return new Set(await promptCarriedFor(ctx, row, held));
  })().catch(() => none);
  return () => carried;
}
