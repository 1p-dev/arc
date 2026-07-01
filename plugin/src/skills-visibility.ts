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
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";
import type { PromptConfig } from "./prompt-config.js";
import { getEffectiveSkillsConfig } from "./prompt-config.js";
import { getSearchIndex, discoverWorkspaceSkills, type SearchableSkill } from "./skills-sync.js";
import { resolveAgentSkillRole } from "./agent-role.js";
import { readFileCached } from "./file-cache.js";
import { getStateDir } from "./tools/debug-utils.js";
import { getCustomSkillsDir } from "./openclaw-paths.js";
import { hasActiveVoiceCall, VOICE_SKILL } from "./voice-sessions.js";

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
// Per-session loaded skills (SessionEntry.loadedSkills — G1 fork extension)
// ---------------------------------------------------------------------------

function storePathForAgent(agentId: string): string {
  return path.join(getStateDir(), "agents", agentId, "sessions", "sessions.json");
}

/**
 * Read loaded skill names for a session from SessionEntry. Sync, since
 * loadSessionStore is sync. Returns an empty array when the session has
 * no entry yet or has not loaded any skills via skills_load(persistent: true).
 *
 * Cached read-only view for the same reason as getLoadedTools: the old
 * skipCache full parse of a multi-MB sessions.json per turn defended against
 * a stale mtime-tick window that the store cache's size check + in-process
 * write-through already close. Array copied before return (shared entries).
 */
export function getLoadedSkills(agentId: string, sessionKey: string): string[] {
  if (!agentId || !sessionKey) return [];
  try {
    const entry = SessionStore.get(storePathForAgent(agentId), sessionKey);
    return [...(entry?.loadedSkills ?? [])];
  } catch {
    return [];
  }
}

/**
 * Add a skill name to the session's loadedSkills array. Atomic via
 * updateSessionStore's file lock. Idempotent (re-adding is a no-op).
 * Returns "added" when newly added, "present" when it was already there, and
 * "no-entry" when the session has no store entry yet (the caller can retry
 * once the entry exists -- e.g. a fresh voice session whose transcript the
 * warm-up run is still creating).
 */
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

/**
 * Remove a skill name from the session's loadedSkills array. Atomic, idempotent
 * (removing an absent skill is a no-op). The counterpart to loadSkill -- voice
 * unpins channel-voice on call end so the session returns to its normal skill
 * set once replies are written text again.
 */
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
      loadedSkills: existing.loadedSkills.filter((n) => n !== skillName),
      updatedAt: Date.now(),
    };
  });
  return removed;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

// Per-workspace cache of discovered workspace-local skills, stat-validated on
// <workspace>/skills/ (mtime+size). resolveSkillVisibility runs on every prompt
// build, and discoverWorkspaceSkills walks the workspace tree + parses each
// SKILL.md's frontmatter -- without this, every turn for every agent would pay
// a full filesystem scan. The common case (no <workspace>/skills/ dir, e.g.
// non-forged agents) costs a single fs.stat that ENOENTs; forged agents only
// re-scan when their skills dir actually changes (a forge install / sweep bumps
// the dir mtime). Force-loaded bodies are still stat-cached per-file downstream
// via readFileCached, so an in-place SKILL.md edit still takes effect there.
const workspaceSkillsCache = new Map<string, { mtimeMs: number; size: number; skills: SearchableSkill[] }>();
async function discoverWorkspaceSkillsCached(workspaceDir: string): Promise<SearchableSkill[]> {
  const skillsRoot = path.join(workspaceDir, "skills");
  let mtimeMs: number;
  let size: number;
  try {
    const st = await fs.stat(skillsRoot);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    return []; // no skills dir -> nothing to merge (cheap path for non-forged agents)
  }
  const cached = workspaceSkillsCache.get(workspaceDir);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.skills;
  const skills = await discoverWorkspaceSkills(workspaceDir);
  workspaceSkillsCache.set(workspaceDir, { mtimeMs, size, skills });
  return skills;
}

/**
 * Resolve which skills go into each tier for a given agent and config.
 *
 * @param config - The agent's prompt config
 * @param agentId - The agent's identifier (used for role defaults)
 * @param sessionKey - The current session key (for runtime promotions)
 * @param workspaceDir - The agent's workspace dir. When set, the agent's own
 *   `<workspace>/skills/` is checked FIRST for force-loaded bodies and merged
 *   over the global index for hinted metadata, so forge-installed pack skills
 *   (which live in the workspace, not the global dir) resolve from the agent's
 *   own copy. Pass it from the caller (prompt-builder already computes it).
 */
export async function resolveSkillVisibility(
  config: PromptConfig,
  agentId: string,
  sessionKey: string,
  workspaceDir?: string,
): Promise<ResolvedSkillVisibility> {
  // Route sandboxed agents through the sandbox-aware defaults so they
  // force-load only `sandbox-agent-core` (never the nano-skill stack +
  // nano-agent-security) and see no hints.
  let isSandbox = false;
  try {
    const { isAgentSandboxed } = await import("./agent-sandbox.js");
    isSandbox = isAgentSandboxed(agentId);
  } catch { /* fall through */ }
  const effective = getEffectiveSkillsConfig(config, agentId, isSandbox);
  // Non-sandbox agents see the global skill index with their workspace skills
  // merged on top; sandboxed (jailed) agents see ONLY their workspace skills.
  let allSkills = getSearchIndex();
  if (isSandbox) {
    // Jailed agents discover ONLY their own workspace skills -- never the global
    // catalogue. The catalogue isn't loadable from a jail (skills_load isn't in
    // the sandbox floor) and rendering its names/descriptions into a
    // customer-facing prompt leaks the platform's skill taxonomy. Their
    // force-loaded core skills (sandbox-agent-core, ...) are resolved separately
    // via candidatePaths below, so this does not affect them.
    allSkills = [];
    if (workspaceDir) {
      try {
        allSkills = await discoverWorkspaceSkillsCached(workspaceDir);
      } catch { /* workspace scan is best-effort */ }
    }
  } else if (workspaceDir) {
    // Merge the agent's own workspace skills over the global index so a
    // forge-installed pack skill (which lives in <workspace>/skills/ after the
    // forge->workspace migration, not the global dir) resolves its hinted
    // metadata from the agent's own copy instead of rendering blank. Workspace
    // wins on name collisions; best-effort (missing/empty workspace -> no-op).
    try {
      const local = await discoverWorkspaceSkillsCached(workspaceDir);
      if (local.length > 0) {
        const localNames = new Set(local.map((s) => s.name));
        allSkills = [...local, ...allSkills.filter((s) => !localNames.has(s.name))];
      }
    } catch { /* workspace scan is best-effort */ }
  }
  const skillsDir = path.join(os.homedir(), ".openclaw", "skills");
  // Role-specific skills dir (e.g. ~/.openclaw/skills-main/) is checked
  // before the universal dir so role-targeted force-loaded skills resolve
  // correctly. `null` for unresolved agents -- those fall back to universal.
  const agentRole = resolveAgentSkillRole(agentId);
  const roleSkillsDir = agentRole ? path.join(os.homedir(), ".openclaw", `skills-${agentRole}`) : null;

  // Collect per-session loaded skills from SessionEntry.loadedSkills.
  // Names only -- content is resolved fresh each turn through the
  // stat-validated file cache (file-cache.ts), so SKILL.md edits still
  // take effect immediately without paying a full read per turn.
  const loadedSessionSkills = getLoadedSkills(agentId, sessionKey);

  // A live voice call force-loads the speech skill, derived from the live call
  // registry (the single source of truth for "in voice mode") -- re-checked
  // every turn, so it can never get stuck on or off the way a persisted pin
  // could. The voice-bot drives the registry on connect/disconnect.
  const voiceForced = hasActiveVoiceCall(sessionKey) ? [VOICE_SKILL] : [];

  // Build force-loaded set (config + per-session loaded + live voice). `nano-*`
  // skills ALWAYS render first -- the operating loop, tool naming, boundaries,
  // etc. set up the agent's operating model before any domain skill.
  // Within the nano block the order is whatever the config specified (role
  // defaults put identity and loop first). Per-session-loaded nano-skills
  // join the block in load order. Everything else renders after.
  const merged = [...effective.forceLoaded, ...loadedSessionSkills, ...voiceForced];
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
  const customSkillsDir = getCustomSkillsDir();
  const forceLoaded: ResolvedSkillVisibility["forceLoaded"] = [];
  for (const name of forceLoadedNames) {
    // Resolution order mirrors skills_load / searchSkills: role > custom >
    // universal. custom-skills MUST be here -- the v0.2.65 migration moved forge
    // pack skills (which forged agents force-load) out of the global dir into
    // custom-skills; without this candidate their force-loaded bodies silently
    // vanish from the prompt. (Workspace-local force-load comes with the
    // forge->workspace change; see planning/forge-skills-workspace-migration.)
    const candidatePaths: string[] = [];
    // Agent's own workspace first -- a forge-installed pack skill lives in
    // <workspace>/skills/ and must win over any same-named global/role copy.
    if (workspaceDir) candidatePaths.push(path.join(workspaceDir, "skills", name, "SKILL.md"));
    if (roleSkillsDir) candidatePaths.push(path.join(roleSkillsDir, name, "SKILL.md"));
    candidatePaths.push(path.join(customSkillsDir, name, "SKILL.md"));
    candidatePaths.push(path.join(skillsDir, name, "SKILL.md"));

    for (const skillPath of candidatePaths) {
      const content = await readFileCached(skillPath);
      if (content !== null) {
        forceLoaded.push({ name, content, path: skillPath });
        break;
      }
      // null -> missing/unreadable; try next candidate. If neither hits,
      // skip silently (skill isn't on disk for this agent).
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
export async function readSkillContent(skillName: string, workspaceDir?: string): Promise<string | null> {
  // Check universal skills dir first, then role-specific dirs (main, sandbox,
  // worker). Skills that live in skills-agent/<role>/ sync to
  // ~/.openclaw/skills-<role>/ and won't be found via the universal path.
  const candidates = [
    // Agent's own workspace wins, mirroring resolveSkillVisibility / resolveSkill.
    ...(workspaceDir ? [path.join(workspaceDir, "skills", skillName, "SKILL.md")] : []),
    path.join(os.homedir(), ".openclaw", "skills-main", skillName, "SKILL.md"),
    path.join(os.homedir(), ".openclaw", "skills-sandbox", skillName, "SKILL.md"),
    path.join(os.homedir(), ".openclaw", "skills-worker", skillName, "SKILL.md"),
    // custom-skills before universal: forge packs + operator customs live here.
    path.join(getCustomSkillsDir(), skillName, "SKILL.md"),
    path.join(os.homedir(), ".openclaw", "skills", skillName, "SKILL.md"),
  ];
  for (const p of candidates) {
    const content = await readFileCached(p);
    if (content !== null) {
      return content;
    }
  }
  return null;
}
