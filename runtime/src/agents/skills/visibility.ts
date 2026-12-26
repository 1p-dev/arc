/**
 * Tiered skill visibility resolution.
 *
 * Given an agent's resolved skills policy and the sources it can see, decides
 * which skills are force-loaded (full content), hinted (name + description) or
 * discoverable (search only). The prompt builder renders the result, so the
 * ORDER of `forceLoaded` is prompt byte order and the `promptScope` on each
 * entry is what splits the prompt into cache-reusable sections.
 *
 * The policy is an INPUT, not a lookup. `getEffectiveSkillsConfig` and the role
 * default tables live in the plugin's prompt-config, which is another chunk's
 * file and another chunk's decision, and the runtime never imports from the
 * plugin. So the caller resolves the policy and the live-mode force-loads and
 * hands them in; everything this module decides -- the merge, the order, the
 * scope and the jail -- is here, and is pure with respect to where its inputs
 * came from.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolvePlayerOneManagedSkillsDir } from "../../canon/paths.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import { getLoadedSkills } from "../../sessions/session-skill-state.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
// One definition of a searchable skill, owned by the module that builds the
// index. Re-exported so the seam's consumers keep binding it from one place.
import type { SearchableSkill } from "./sync.js";
export type { SearchableSkill };
import {
  NO_PROJECT_SKILL_SCOPE,
  projectSkillScope,
  readScopeVisibility,
  type ProjectSkillScope,
} from "./project-skill-scope.js";
import { skillNamesNow } from "./renamed-skills.js";
import { catalogSkillMeta, resolveSkillWithContext, type SkillResolutionContext } from "./resolution.js";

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

/**
 * Everything the resolver cannot reach for itself. The caller owns each of
 * these because each is another chunk's code or another module's state.
 */
export interface SkillVisibilityInputs {
  /** The agent's resolved policy, sandbox already applied. */
  effective: { forceLoaded: string[]; hinted: string[] };
  /** True when the agent is jailed. Decides the discovery scope. */
  isSandbox: boolean;
  /**
   * Names a live mode force-loads this turn, in the order they join the set:
   * a live voice call, then speak-back mode, then a chat somebody on another
   * instance started. Re-derived every turn by the caller from the owners of
   * those lifetimes, so a mode can never get stuck on or off the way a
   * persisted pin could.
   */
  modeForced: string[];
  /** The global search index. */
  searchIndex: SearchableSkill[];
  /** Workspace-local skills under `<workspaceDir>/skills/`. */
  discoverWorkspaceSkills: (workspaceDir: string) => Promise<SearchableSkill[]>;
  /** Searchable skills of the project skill scope. */
  discoverProjectSkills: (scope: ProjectSkillScope) => Promise<SearchableSkill[]>;
  /**
   * Of the session's loaded skills (a pin, a `persistent` load, a start's
   * skills), the ones this turn's prompt carries: the chat already holding a
   * skill's full text from a tool result since its last compaction is the
   * reason to leave it out, since the text would be in the window twice. The
   * answer is the hydration record's, the one `skills_load` reads
   * (`search/hydrate/record.runtime.ts`); a compaction empties it, and the
   * skill is carried again. Absent, every loaded skill is carried.
   */
  promptCarriedSkills?: (loaded: readonly string[]) => Promise<readonly string[]>;
}

function promptScopeForResolvedSource(source: string): PromptSkillScope {
  if (source === "workspace") {
    return "agent";
  }
  if (source.startsWith("project/") || source.startsWith("global/")) {
    return "role";
  }
  return "shared";
}

function promptScopeForSearchEntry(entry: SearchableSkill): PromptSkillScope {
  if (entry.isWorkspaceLocal) {
    return "agent";
  }
  if (entry.isProjectLocal || entry.role) {
    return "role";
  }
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
//
// The cache sits on a `Symbol.for` slot because the plugin loader compiles this
// module in a registry of its own: two module-scoped Maps would mean the plugin
// graph and the runtime graph each pay their own first scan of every workspace,
// on the per-turn hot path this cache exists to keep off the clock.
const WORKSPACE_SKILLS_CACHE_KEY = Symbol.for("player-one.agents.skills.workspace-discovery-cache");
const workspaceSkillsCache = resolveGlobalSingleton(
  WORKSPACE_SKILLS_CACHE_KEY,
  () => new Map<string, { mtimeMs: number; size: number; skills: SearchableSkill[] }>(),
);

async function discoverWorkspaceSkillsCached(
  workspaceDir: string,
  discover: (dir: string) => Promise<SearchableSkill[]>,
): Promise<SearchableSkill[]> {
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
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.skills;
  }
  const skills = await discover(workspaceDir);
  workspaceSkillsCache.set(workspaceDir, { mtimeMs, size, skills });
  return skills;
}

/** Drop the workspace discovery cache. For tests and for a forced refresh. */
export function resetWorkspaceSkillsCacheForTest(): void {
  workspaceSkillsCache.clear();
}

// The last set of force-loaded names each agent could not resolve, as
// reported. Same `Symbol.for` slot reasoning as the cache above: the plugin
// graph and the runtime graph must share it, or each warns once of its own.
const LOAD_MISSES_KEY = Symbol.for("player-one.agents.skills.force-load-misses");
const reportedLoadMisses = resolveGlobalSingleton(LOAD_MISSES_KEY, () => new Map<string, string>());

/**
 * A force-loaded skill that does not resolve is left out of the prompt, and
 * the agent runs without it. Say so once, as one structured warning naming the
 * agent and the names (#899): the prompt is rebuilt every turn, so the line is
 * written when an agent's set of misses changes, not on every turn, and again
 * if it recurs after being fixed.
 */
export function reportForceLoadMisses(agentId: string, missing: readonly string[]): void {
  const key = [...new Set(missing)].toSorted().join(",");
  if (!key) {
    reportedLoadMisses.delete(agentId);
    return;
  }
  if (reportedLoadMisses.get(agentId) === key) {
    return;
  }
  reportedLoadMisses.set(agentId, key);
  getTaggedLogger("skills").warn(
    { evt: "skill-load-miss", agent: agentId, missing: key, source: "force-loaded" },
    "force-loaded skill(s) resolve to nothing and were left out of the prompt",
  );
}

/** Forget what was reported. For tests. */
export function resetForceLoadMissReportsForTest(): void {
  reportedLoadMisses.clear();
}

/**
 * Resolve which skills go into each tier for a given agent.
 *
 * @param inputs - the policy and the sources; see SkillVisibilityInputs
 * @param agentId - The agent's identifier
 * @param sessionKey - The current session key (for runtime promotions)
 * @param workspaceDir - The agent's workspace dir. When set, the agent's own
 *   `<workspace>/skills/` is checked FIRST for force-loaded bodies and merged
 *   over the global index for hinted metadata, so forge-installed pack skills
 *   (which live in the workspace, not the global dir) resolve from the agent's
 *   own copy.
 */
export async function resolveSkillVisibilityFromInputs(
  inputs: SkillVisibilityInputs,
  agentId: string,
  sessionKey: string,
  workspaceDir?: string,
): Promise<ResolvedSkillVisibility> {
  // Sandboxed agents were routed through the sandbox-aware defaults by the
  // caller, so they force-load only `sandbox-agent-core` (never the nano-skill
  // stack + nano-agent-security) and see no hints by default.
  const { effective, isSandbox } = inputs;
  const resolutionContext: SkillResolutionContext = isSandbox
    ? { workspaceDir, agentId }
    : { sessionKey, workspaceDir, agentId };
  const projectScope = isSandbox ? NO_PROJECT_SKILL_SCOPE : projectSkillScope(resolutionContext);
  const [projectSkills, projectConfig] =
    projectScope.layers.length > 0
      ? await Promise.all([inputs.discoverProjectSkills(projectScope), readScopeVisibility(projectScope)])
      : [[], { forceLoaded: [], hinted: [] }];
  // Non-sandbox agents see the global skill index with their workspace skills
  // merged on top; sandboxed (jailed) agents see ONLY their workspace skills.
  let allSkills = inputs.searchIndex;
  if (isSandbox) {
    // Jailed agents discover ONLY their own workspace skills -- never the global
    // catalogue. The catalogue isn't loadable from a jail (skills_load isn't in
    // the sandbox floor) and rendering its names/descriptions into a
    // customer-facing prompt leaks the platform's skill taxonomy. Their
    // force-loaded core skills (sandbox-agent-core, ...) are resolved separately
    // below, so this does not affect them.
    allSkills = [];
    if (workspaceDir) {
      try {
        allSkills = await discoverWorkspaceSkillsCached(workspaceDir, inputs.discoverWorkspaceSkills);
      } catch {
        /* workspace scan is best-effort */
      }
    }
  } else if (workspaceDir) {
    // Merge the agent's own workspace skills over the global index so a
    // forge-installed pack skill (which lives in <workspace>/skills/ after the
    // forge->workspace migration, not the global dir) resolves its hinted
    // metadata from the agent's own copy instead of rendering blank. Workspace
    // wins on name collisions; best-effort (missing/empty workspace -> no-op).
    try {
      const local = await discoverWorkspaceSkillsCached(workspaceDir, inputs.discoverWorkspaceSkills);
      if (local.length > 0) {
        const localNames = new Set(local.map((s) => s.name));
        allSkills = [...local, ...allSkills.filter((s) => !localNames.has(s.name))];
      }
    } catch {
      /* workspace scan is best-effort */
    }
  }
  if (projectSkills.length > 0) {
    const projectNames = new Set(projectSkills.map((skill) => skill.name));
    allSkills = [...projectSkills, ...allSkills.filter((skill) => !projectNames.has(skill.name))];
  }
  const skillsDir = resolvePlayerOneManagedSkillsDir();
  // Collect per-session loaded skills from SessionEntry.loadedSkills.
  // Names only -- content is resolved fresh each turn through the
  // stat-validated file cache, so SKILL.md edits still take effect
  // immediately without paying a full read per turn. A skill the chat already
  // holds in full is not rebuilt (`promptCarriedSkills`). A held name that was
  // retired since is given as its successor, once (`skillNamesNow`), before
  // that check, so a chat holding the successor is not sent it again.
  const keptSkills = await skillNamesNow(getLoadedSkills(agentId, sessionKey), async (name) =>
    Boolean(await resolveSkillWithContext(name, resolutionContext)),
  );
  const loadedSessionSkills =
    keptSkills.length > 0 && inputs.promptCarriedSkills ? await inputs.promptCarriedSkills(keptSkills) : keptSkills;

  // Build the force-loaded set (config + per-session loaded + live modes).
  // Keep nano entries ahead of non-nano entries here; the prompt renderer then
  // partitions that stable order into shared, role and agent cache scopes.
  // Per-session-loaded nano-skills join the nano block in load order.
  const merged = [...effective.forceLoaded, ...projectConfig.forceLoaded, ...loadedSessionSkills, ...inputs.modeForced];
  const seen = new Set<string>();
  const deduped = merged.filter((n) => {
    if (seen.has(n)) {
      return false;
    }
    seen.add(n);
    return true;
  });
  const isNano = (n: string): boolean => n.startsWith("nano-");
  const nanos = deduped.filter(isNano);
  const rest = deduped.filter((n) => !isNano(n));
  const ordered = [...nanos, ...rest];
  const forceLoadedNames = new Set(ordered);
  // A jailed agent's hint tier is jailed exactly like its discoverable tier: it
  // may be hinted only skills it can actually see, which is its own workspace.
  // Everything else names a skill it cannot load (skills_load is not in the
  // sandbox floor) and puts a piece of the platform's taxonomy into a
  // customer-facing prompt. The DEFAULT hint list for a sandboxed agent has
  // always been empty; this is what makes it a boundary rather than a default,
  // so an explicit list written into a sandboxed agent's prompt-config cannot
  // reach across it.
  const visibleToJail = isSandbox ? new Set(allSkills.map((s) => s.name)) : null;
  const hintedNames = new Set(
    [...effective.hinted, ...projectConfig.hinted].filter(
      (n) => !forceLoadedNames.has(n) && (visibleToJail === null || visibleToJail.has(n)),
    ),
  );

  // Resolve force-loaded: read SKILL.md content. Role-specific dir wins
  // over universal -- matches the resolution order used by skills_load
  // and searchSkills.
  const forceLoaded: ResolvedSkillVisibility["forceLoaded"] = [];
  const missing: string[] = [];
  for (const name of forceLoadedNames) {
    const resolved = await resolveSkillWithContext(name, resolutionContext);
    if (resolved) {
      forceLoaded.push({
        name,
        content: resolved.content,
        path: resolved.skillFile,
        promptScope: promptScopeForResolvedSource(resolved.source),
      });
    } else {
      missing.push(name);
    }
  }
  reportForceLoadMisses(agentId, missing);

  // Resolve hinted: get metadata from search index
  const hinted: ResolvedSkillVisibility["hinted"] = [];
  for (const name of hintedNames) {
    const entry = allSkills.find((s) => s.name === name);
    if (entry) {
      if (!entry.description) {
        console.log(`[skills-visibility] WARN: skill "${name}" in index but no description`);
      }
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
