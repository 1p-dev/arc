import { resolveStorePath, SessionStore } from "../config/sessions.js";
import type { SessionEntry, SkillWindowRow } from "../config/sessions/types.js";

/** The agent's session store, by the one resolver every reader of it uses. */
function storePathForAgent(agentId: string): string {
  return resolveStorePath(undefined, { agentId });
}

export function getLoadedSkills(agentId: string, sessionKey: string): string[] {
  if (!agentId || !sessionKey) {
    return [];
  }
  try {
    const entry = SessionStore.get(storePathForAgent(agentId), sessionKey);
    return [...(entry?.loadedSkills ?? [])];
  } catch {
    return [];
  }
}

/**
 * What the skill question reads of the session row now, copied, so a later
 * write cannot change it: the loaded skills and the hydration record. A
 * `skills_load` takes it when its run starts, to know what that run's prompt
 * carries, since the prompt was built from the row as it stood then.
 */
export function readSkillWindowRow(agentId: string, sessionKey: string): SkillWindowRow | undefined {
  if (!agentId || !sessionKey) {
    return undefined;
  }
  try {
    const entry = SessionStore.get(storePathForAgent(agentId), sessionKey);
    if (!entry) {
      return undefined;
    }
    return {
      loadedSkills: [...(entry.loadedSkills ?? [])],
      ...(entry.compactionCount !== undefined ? { compactionCount: entry.compactionCount } : {}),
      ...(entry.hydrated ? { hydrated: { ...entry.hydrated, skills: { ...entry.hydrated.skills } } } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Keep a skill loaded for the session. `replaces` names it by an older name
 * the session holds it under (a retired skill whose successor this is), which
 * gives way to it, so the session holds it once; the skill counts as present
 * then, since the session held it already.
 */
export async function loadSkill(
  agentId: string,
  sessionKey: string,
  skillName: string,
  replaces: readonly string[] = [],
): Promise<"added" | "present" | "no-entry"> {
  if (!agentId || !sessionKey || !skillName) {
    return "no-entry";
  }
  let result: "added" | "present" | "no-entry" = "no-entry";
  await SessionStore.update(storePathForAgent(agentId), sessionKey, async (existing) => {
    const held = existing.loadedSkills ?? [];
    const kept = held.filter((name) => name === skillName || !replaces.includes(name));
    if (held.includes(skillName) && kept.length === held.length) {
      result = "present";
      return null;
    }
    result = held.includes(skillName) || kept.length < held.length ? "present" : "added";
    return { loadedSkills: kept.includes(skillName) ? kept : [...kept, skillName], updatedAt: Date.now() };
  });
  return result;
}

export async function unloadSkill(agentId: string, sessionKey: string, skillName: string): Promise<boolean> {
  if (!agentId || !sessionKey || !skillName) {
    return false;
  }
  let removed = false;
  await SessionStore.update(storePathForAgent(agentId), sessionKey, async (existing) => {
    if (!existing.loadedSkills?.length || !existing.loadedSkills.includes(skillName)) {
      return null;
    }
    removed = true;
    return {
      loadedSkills: existing.loadedSkills.filter((name) => name !== skillName),
      updatedAt: Date.now(),
    };
  });
  return removed;
}

export type ClearedSessionSkillState = {
  changed: boolean;
  loadedSkills: string[];
  hadSkillsSnapshot: boolean;
};

/** Clear name-only loaded skills and the native snapshot after a project move. */
export async function clearSessionSkillStateForProjectChange(
  agentId: string,
  sessionKey: string,
): Promise<ClearedSessionSkillState> {
  const result: ClearedSessionSkillState = {
    changed: false,
    loadedSkills: [],
    hadSkillsSnapshot: false,
  };
  if (!agentId || !sessionKey) {
    return result;
  }

  // The partial-update path is the store's intentional-shrink path: it
  // persists with allowLoadStateShrink, so the clobber guard does not merge
  // the live load state back in. Through the full-value path (mutate) it did,
  // and the chat kept its old project's skills loaded while this reported
  // changed: true (#650). A field patched to undefined is dropped on write.
  await SessionStore.update(storePathForAgent(agentId), sessionKey, async (existing) => {
    const record = existing as Record<string, unknown>;
    const loadedSkills = Array.isArray(record.loadedSkills)
      ? record.loadedSkills.filter((value): value is string => typeof value === "string")
      : [];
    const hadSkillsSnapshot = "skillsSnapshot" in record;
    if (loadedSkills.length === 0 && !hadSkillsSnapshot) {
      return null;
    }

    result.changed = true;
    result.loadedSkills = loadedSkills;
    result.hadSkillsSnapshot = hadSkillsSnapshot;
    return {
      loadedSkills: undefined,
      skillsSnapshot: undefined,
      // Who pinned each skill goes with the skills, so a skill loaded again
      // later is not shown as pinned by someone who did not pin it.
      ...(Array.isArray(existing.pins) ? { pins: existing.pins.filter((pin) => pin.kind !== "skill") } : {}),
      updatedAt: Date.now(),
    } as unknown as Partial<SessionEntry>;
  });
  return result;
}
