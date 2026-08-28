import * as path from "path";
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";

import { getStateDir } from "openclaw/plugin-sdk/easy-paths";

function storePathForAgent(agentId: string): string {
  return path.join(getStateDir(), "agents", agentId, "sessions", "sessions.json");
}

export function getLoadedSkills(agentId: string, sessionKey: string): string[] {
  if (!agentId || !sessionKey) return [];
  try {
    const entry = SessionStore.get(storePathForAgent(agentId), sessionKey);
    return [...(entry?.loadedSkills ?? [])];
  } catch {
    return [];
  }
}

export async function loadSkill(
  agentId: string,
  sessionKey: string,
  skillName: string,
): Promise<"added" | "present" | "no-entry"> {
  if (!agentId || !sessionKey || !skillName) return "no-entry";
  let result: "added" | "present" | "no-entry" = "no-entry";
  await SessionStore.update(storePathForAgent(agentId), sessionKey, async (existing) => {
    const current = new Set(existing.loadedSkills ?? []);
    if (current.has(skillName)) {
      result = "present";
      return null;
    }
    result = "added";
    return { loadedSkills: [...(existing.loadedSkills ?? []), skillName], updatedAt: Date.now() };
  });
  return result;
}

export async function unloadSkill(
  agentId: string,
  sessionKey: string,
  skillName: string,
): Promise<boolean> {
  if (!agentId || !sessionKey || !skillName) return false;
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
  if (!agentId || !sessionKey) return result;

  await SessionStore.mutate(storePathForAgent(agentId), sessionKey, (existing) => {
    if (!existing) return undefined;
    const record = existing as Record<string, unknown>;
    const loadedSkills = Array.isArray(record.loadedSkills)
      ? record.loadedSkills.filter((value): value is string => typeof value === "string")
      : [];
    const hadSkillsSnapshot = "skillsSnapshot" in record;
    if (loadedSkills.length === 0 && !hadSkillsSnapshot) return undefined;

    result.changed = true;
    result.loadedSkills = loadedSkills;
    result.hadSkillsSnapshot = hadSkillsSnapshot;
    const next: Record<string, unknown> = { ...record, updatedAt: Date.now() };
    delete next.loadedSkills;
    delete next.skillsSnapshot;
    return next as never;
  });
  return result;
}
