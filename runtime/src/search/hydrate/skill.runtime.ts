/**
 * The skill half of the hydrated context_search's deps: a skill as the result
 * inlines it, and the digest the record keeps for it
 * (private-repo/1p/plans/hydrated-context-search/sections/03-what-the-session-has.md).
 *
 * The skill resolves the way `skills_load` resolves it, workspace rescue
 * included, so a skill the search reports is a skill this loads (#711), and its
 * notes attach through the same function (`readAttachedNotes`, skill-body.ts):
 * shared, user and project, under the same load limit. The digest is over the
 * SKILL.md and those notes, so a changed note makes the skill a different one
 * to the record.
 *
 * A `*.runtime.ts` boundary, loaded only when a hydrated search runs.
 */

import { limitSkillNoteForLoad, readSkillNoteSources } from "../../agents/skills/notes.js";
import { readSkillLinks } from "../../agents/skills/pairings/links.js";
import { resolveSkillWithContext } from "../../agents/skills/resolution.js";
import { discoverWorkspaceSkills } from "../../agents/skills/sync.js";
import { formatSkillBody, readAttachedNotes, type SkillNoteSources } from "../../agents/skills/tools/skill-body.js";
import type { LoadedSkillBody } from "../context-search-hydrated.js";
import { contentDigest } from "./record.js";

/** The calling agent and its turn. */
export type SkillContext = {
  agentId: string;
  sessionKey?: string;
  workspaceDir?: string;
};

/** The digest the hydration record keeps for a skill: its SKILL.md and attached notes. */
export function digestOfSkill(content: string, notes: SkillNoteSources): string {
  return contentDigest(content, notes.shared, notes.user, notes.project);
}

/** The skill and the notes attached to it, or null when it does not resolve. */
async function resolveWithNotes(ctx: SkillContext, name: string) {
  const caller = { sessionKey: ctx.sessionKey ?? "", workspaceDir: ctx.workspaceDir, agentId: ctx.agentId };
  const hit = await resolveSkillWithContext(name, caller, { workspaceRescue: discoverWorkspaceSkills });
  if (!hit) {
    return null;
  }
  const notes = await readAttachedNotes(readSkillNoteSources, name, hit, { ...caller, sandbox: false });
  return { hit, notes };
}

/**
 * The skill as the result inlines it (`formatSkillBody`: source line, body
 * without frontmatter, then the attached notes), with the digest the record
 * keeps. Null when the skill does not resolve. `omitSource` leaves the source
 * line out, for a reader that cannot open the file it names.
 */
export async function loadSkillBody(
  ctx: SkillContext,
  name: string,
  options: { omitSource?: boolean } = {},
): Promise<LoadedSkillBody | null> {
  const found = await resolveWithNotes(ctx, name);
  if (!found) {
    return null;
  }
  const { hit, notes } = found;
  const body = formatSkillBody({
    // `formatNotesSection` asks for the default limit only; the notes module's
    // own parameter is typed to the literal default, so it is called without one.
    limitSkillNoteForLoad: (content) => limitSkillNoteForLoad(content),
    name,
    hit,
    notes,
    omitSource: options.omitSource,
  });
  const { tools } = readSkillLinks(hit.content);
  return { body, digest: digestOfSkill(hit.content, notes), ...(tools.length > 0 ? { tools } : {}) };
}

/** The digest a skill has now, or undefined when it does not resolve. */
export async function currentSkillDigest(ctx: SkillContext, name: string): Promise<string | undefined> {
  const found = await resolveWithNotes(ctx, name);
  return found ? digestOfSkill(found.hit.content, found.notes) : undefined;
}

/** Whether a skill by this name resolves for the caller, the way `skills_load` resolves it. */
export async function skillResolves(ctx: SkillContext, name: string): Promise<boolean> {
  const caller = { sessionKey: ctx.sessionKey ?? "", workspaceDir: ctx.workspaceDir, agentId: ctx.agentId };
  return (await resolveSkillWithContext(name, caller, { workspaceRescue: discoverWorkspaceSkills })) !== null;
}
