/**
 * Tiered skill visibility resolution.
 *
 * Given a PromptConfig and an agent's identity, resolves which skills
 * should be force-loaded (full content), hinted (name + description),
 * or discoverable (search-only).
 *
 * Used by the before_prompt_build hook to inject skill content into the prompt.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import type { PromptConfig } from "./prompt-config.js";
import { getEffectiveSkillsConfig } from "./prompt-config.js";
import { getSearchIndex, type SearchableSkill } from "./skills-sync.js";
import { resolveAgentSkillRole } from "./agent-role.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ResolvedSkillVisibility {
  /** Skills with full SKILL.md content to inject into the prompt. */
  forceLoaded: Array<{ name: string; content: string; path: string }>;
  /** Skills to show as name + description hints. */
  hinted: Array<{ name: string; description: string; path: string; emoji?: string }>;
  /** Skills not in the prompt, discoverable via skills_search. */
  discoverable: Array<{ name: string; description: string }>;
}

// ---------------------------------------------------------------------------
// Runtime promotion map (agent self-promotion mid-session)
// ---------------------------------------------------------------------------

interface PromotionStore {
  /** Map<sessionKey, Map<skillName, skillContent>> */
  map: Map<string, Map<string, string>>;
}

const promotionStore: PromotionStore = ((globalThis as any).__skillPromotions ??= { map: new Map() });

/** Promote a skill to force-loaded for the current session. */
export function promoteSkill(sessionKey: string, skillName: string, content: string): void {
  if (!promotionStore.map.has(sessionKey)) {
    promotionStore.map.set(sessionKey, new Map());
  }
  promotionStore.map.get(sessionKey)!.set(skillName, content);
}

/** Get all promoted skills for a session. */
export function getPromotedSkills(sessionKey: string): Map<string, string> {
  return promotionStore.map.get(sessionKey) ?? new Map();
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve which skills go into each tier for a given agent and config.
 *
 * @param config - The agent's prompt config
 * @param agentId - The agent's identifier (used for role defaults)
 * @param sessionKey - The current session key (for runtime promotions)
 */
export async function resolveSkillVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
): Promise<ResolvedSkillVisibility> {
  // Route sandboxed agents through the sandbox-aware defaults so they
  // force-load only `sandbox-agent-core` (never the nano-skill stack +
  // agent-security) and see no hints.
  let isSandbox = false;
  try {
    const { isAgentSandboxed } = await import("./agent-sandbox.js");
    isSandbox = isAgentSandboxed(agentId);
  } catch { /* fall through */ }
  const effective = getEffectiveSkillsConfig(config, agentId, isSandbox);
  const allSkills = getSearchIndex();
  const skillsDir = path.join(os.homedir(), ".openclaw", "skills");
  // Role-specific skills dir (e.g. ~/.openclaw/skills-main/) is checked
  // before the universal dir so role-targeted force-loaded skills resolve
  // correctly. `null` for unresolved agents -- those fall back to universal.
  const agentRole = resolveAgentSkillRole(agentId);
  const roleSkillsDir = agentRole ? path.join(os.homedir(), ".openclaw", `skills-${agentRole}`) : null;

  // Collect runtime promotions
  const promoted = getPromotedSkills(sessionKey);

  // Build force-loaded set (config + promotions). `nano-*` skills ALWAYS
  // render first -- the operating loop, tool naming, boundaries, etc. set
  // up the agent's operating model before any domain skill. Within the
  // nano block the order is whatever the config specified (role defaults
  // put identity and loop first). Promoted nano-skills join the block in
  // promotion order. Everything else renders after.
  const merged = [...effective.forceLoaded, ...promoted.keys()];
  const seen = new Set<string>();
  const deduped = merged.filter((n) => {
    if (seen.has(n)) return false;
    seen.add(n);
    return true;
  });
  const isNano = (n: string): boolean => n.startsWith("nano-");
  const nanos = deduped.filter(isNano);
  const rest = deduped.filter((n) => !isNano(n));
  const ordered = [...nanos, ...rest];
  const forceLoadedNames = new Set(ordered);
  const hintedNames = new Set(effective.hinted.filter((n) => !forceLoadedNames.has(n)));

  // Resolve force-loaded: read SKILL.md content. Role-specific dir wins
  // over universal -- matches the resolution order used by skills_load
  // and searchSkills.
  const forceLoaded: ResolvedSkillVisibility["forceLoaded"] = [];
  for (const name of forceLoadedNames) {
    // Check promotion map first (already has content)
    const promotedContent = promoted.get(name);
    if (promotedContent) {
      forceLoaded.push({ name, content: promotedContent, path: path.join(skillsDir, name, "SKILL.md") });
      continue;
    }
    // Try role-specific dir first, then universal.
    const candidatePaths: string[] = [];
    if (roleSkillsDir) candidatePaths.push(path.join(roleSkillsDir, name, "SKILL.md"));
    candidatePaths.push(path.join(skillsDir, name, "SKILL.md"));

    let loaded = false;
    for (const skillPath of candidatePaths) {
      try {
        const content = await fs.readFile(skillPath, "utf-8");
        forceLoaded.push({ name, content, path: skillPath });
        loaded = true;
        break;
      } catch {
        // try next candidate
      }
    }
    // If neither hit, skip silently (skill isn't on disk for this agent)
    if (!loaded) {
      // no-op -- intentional silent skip
    }
  }

  // Resolve hinted: get metadata from search index
  const hinted: ResolvedSkillVisibility["hinted"] = [];
  for (const name of hintedNames) {
    const entry = allSkills.find((s) => s.name === name);
    if (entry) {
      if (!entry.description) console.log(`[skills-visibility] WARN: skill "${name}" in index but no description`);
      hinted.push({ name: entry.name, description: entry.description, path: entry.path, emoji: entry.emoji });
    } else {
      console.log(`[skills-visibility] WARN: skill "${name}" not in search index (${allSkills.length} indexed)`);
      hinted.push({ name, description: "", path: path.join(skillsDir, name, "SKILL.md") });
    }
  }

  // Everything else is discoverable
  const usedNames = new Set([...forceLoadedNames, ...hintedNames]);
  const discoverable = allSkills
    .filter((s) => !usedNames.has(s.name))
    .map((s) => ({ name: s.name, description: s.description }));

  return { forceLoaded, hinted, discoverable };
}

/**
 * Read a single skill's SKILL.md content from disk.
 * Used by skills_load(persistent: true).
 */
export async function readSkillContent(skillName: string): Promise<string | null> {
  // Check universal skills dir first, then role-specific dirs (main, sandbox,
  // worker). Skills that live in skills-agent/<role>/ sync to
  // ~/.openclaw/skills-<role>/ and won't be found via the universal path.
  const candidates = [
    path.join(os.homedir(), ".openclaw", "skills", skillName, "SKILL.md"),
    path.join(os.homedir(), ".openclaw", "skills-main", skillName, "SKILL.md"),
    path.join(os.homedir(), ".openclaw", "skills-sandbox", skillName, "SKILL.md"),
    path.join(os.homedir(), ".openclaw", "skills-worker", skillName, "SKILL.md"),
  ];
  for (const p of candidates) {
    try {
      return await fs.readFile(p, "utf-8");
    } catch {
      // try next
    }
  }
  return null;
}
