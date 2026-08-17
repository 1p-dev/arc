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
import {
  discoverProjectSkills,
  discoverWorkspaceSkills,
  getSearchIndex,
  type SearchableSkill,
} from "./skills-sync.js";
import { readFileCached } from "./file-cache.js";
import { getCustomSkillsDir } from "./openclaw-paths.js";
import { hasActiveVoiceCall, VOICE_SKILL } from "./voice-sessions.js";
import { shouldUseSpeakBackMode, SPEAK_BACK_SKILL } from "./conversation-modes.js";
import { getLoadedSkills } from "./session-skill-state.js";
import {
  catalogSkillMeta,
  resolveActiveProjectId,
  resolveSkillWithContext,
  type SkillResolutionContext,
} from "./skill-resolution.js";
import { readProjectSkillsConfig } from "./projects.js";
export { getLoadedSkills, loadSkill, unloadSkill } from "./session-skill-state.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ResolvedSkillVisibility {
  /** Skills with full SKILL.md content to inject into the prompt. */
  forceLoaded: Array<{
    name: string;
    content: string;
    path: string;
    promptScope?: PromptSkillScope;
  }>;
  /** Skills to show as name + description hints. */
  hinted: Array<{
    name: string;
    description: string;
    path: string;
    emoji?: string;
    promptScope?: PromptSkillScope;
  }>;
  /** Skills not in the prompt, discoverable via skills_search. */
  discoverable: Array<{ name: string; description: string }>;
}

/** Where a rendered skill may be reused in the base-prompt cache. */
export type PromptSkillScope = "shared" | "role" | "agent";

function promptScopeForResolvedSource(source: string): PromptSkillScope {
  if (source === "workspace") return "agent";
  if (source.startsWith("project/") || source.startsWith("global/")) return "role";
  return "shared";
}

function promptScopeForSearchEntry(entry: SearchableSkill): PromptSkillScope {
  if (entry.isWorkspaceLocal) return "agent";
  if (entry.isProjectLocal || entry.role) return "role";
  return "shared";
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
  const resolutionContext: SkillResolutionContext = isSandbox
    ? { workspaceDir, agentId }
    : { sessionKey, workspaceDir, agentId };
  const activeProjectId = isSandbox ? undefined : resolveActiveProjectId(resolutionContext);
  const [projectSkills, projectConfig] = activeProjectId
    ? await Promise.all([
        discoverProjectSkills(resolutionContext),
        readProjectSkillsConfig(activeProjectId).catch(() => ({
          version: 1 as const,
          forceLoaded: [],
          hinted: [],
        })),
      ])
    : [[], { version: 1 as const, forceLoaded: [], hinted: [] }];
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
  if (projectSkills.length > 0) {
    const projectNames = new Set(projectSkills.map((skill) => skill.name));
    allSkills = [...projectSkills, ...allSkills.filter((skill) => !projectNames.has(skill.name))];
  }
  const skillsDir = path.join(os.homedir(), ".openclaw", "skills");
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
  const modeForced = shouldUseSpeakBackMode(agentId, sessionKey) ? [SPEAK_BACK_SKILL] : [];

  // Build the force-loaded set (config + per-session loaded + live modes).
  // Keep nano entries ahead of non-nano entries here; the prompt renderer then
  // partitions that stable order into shared, role and agent cache scopes.
  // Per-session-loaded nano-skills join the nano block in load order.
  const merged = [
    ...effective.forceLoaded,
    ...projectConfig.forceLoaded,
    ...loadedSessionSkills,
    ...voiceForced,
    ...modeForced,
  ];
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
  const hintedNames = new Set(
    [...effective.hinted, ...projectConfig.hinted].filter((n) => !forceLoadedNames.has(n)),
  );

  // Resolve force-loaded: read SKILL.md content. Role-specific dir wins
  // over universal -- matches the resolution order used by skills_load
  // and searchSkills.
  const forceLoaded: ResolvedSkillVisibility["forceLoaded"] = [];
  for (const name of forceLoadedNames) {
    const resolved = await resolveSkillWithContext(name, resolutionContext);
    if (resolved) {
      forceLoaded.push({
        name,
        content: resolved.content,
        path: resolved.skillFile,
        promptScope: promptScopeForResolvedSource(resolved.source),
      });
    }
  }

  // Resolve hinted: get metadata from search index
  const hinted: ResolvedSkillVisibility["hinted"] = [];
  for (const name of hintedNames) {
    const entry = allSkills.find((s) => s.name === name);
    if (entry) {
      if (!entry.description) console.log(`[skills-visibility] WARN: skill "${name}" in index but no description`);
      hinted.push({
        name: entry.name,
        description: entry.description,
        path: entry.path,
        emoji: entry.emoji,
        promptScope: promptScopeForSearchEntry(entry),
      });
    } else {
      // Not in the search index (children are excluded by design). The
      // catalog carries every source, so resolve the metadata there and warn
      // only on a genuine absence.
      const meta = await catalogSkillMeta(name);
      if (meta) {
        hinted.push({
          name,
          description: meta.description,
          path: meta.path,
          emoji: meta.emoji,
          promptScope: "shared",
        });
      } else {
        console.log(`[skills-visibility] WARN: skill "${name}" not in search index (${allSkills.length} indexed)`);
        hinted.push({
          name,
          description: "",
          path: path.join(skillsDir, name, "SKILL.md"),
          promptScope: "shared",
        });
      }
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
export async function readSkillContent(
  skillName: string,
  workspaceDir?: string,
  context?: SkillResolutionContext,
): Promise<string | null> {
  if (context) {
    const resolved = await resolveSkillWithContext(skillName, { ...context, workspaceDir });
    return resolved?.content ?? null;
  }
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
