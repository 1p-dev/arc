/**
 * Skills a new chat starts with: `sessionOverrides.skills` on the first send.
 *
 * A surface that opens a chat for one job (the judgement-provider notice, for
 * example) names the skill that job needs, and the runtime pins it into the
 * session's `loadedSkills` before the first turn runs. The prompt builder then
 * force-loads its body from turn one, exactly as if the agent had called
 * `skills_load` with `persistent`, so the agent neither has to be told to load
 * it nor can forget to. Nothing of it shows in the transcript.
 *
 * Names only: the skill still resolves through the agent's own visibility each
 * turn, so a name the agent cannot see resolves nothing and is reported as a
 * force-load miss, never as a way past a jail.
 */
import { isSkillName } from "../agents/skills/skill-name.js";

/** A start is one job; a handful of skills covers it, and the prompt pays for each one every turn. */
export const MAX_START_SKILLS = 8;

export type StartSkillsRead = { ok: true; value?: string[] } | { ok: false; message: string };

/** Validate `sessionOverrides.skills` at the boundary: an array of skill names, de-duplicated, at most eight. */
export function readStartSkills(raw: unknown): StartSkillsRead {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "sessionOverrides.skills must be an array of skill names" };
  }
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !isSkillName(item.trim())) {
      return { ok: false, message: "sessionOverrides.skills must contain only skill names" };
    }
    const name = item.trim();
    if (!names.includes(name)) {
      names.push(name);
    }
  }
  if (names.length > MAX_START_SKILLS) {
    return { ok: false, message: `sessionOverrides.skills may name at most ${MAX_START_SKILLS} skills` };
  }
  return names.length > 0 ? { ok: true, value: names } : { ok: true };
}

/** The session's loaded skills with `skills` pinned after them, in order and without repeats. */
export function pinStartSkills(loaded: readonly string[] | undefined, skills: readonly string[]): string[] {
  const next = [...(loaded ?? [])];
  for (const name of skills) {
    if (!next.includes(name)) {
      next.push(name);
    }
  }
  return next;
}
