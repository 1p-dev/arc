/**
 * Rewrite the skill names existing agents declare that no longer resolve,
 * once, at the first boot of the release that stops provisioning from writing
 * them (#899).
 *
 * WHY. Until this release `agent_create` derived `job-worker-<domain>` for
 * every domain and persisted it unchecked in the agent's `skills` (agent.json)
 * and `preloadSkills` (profile.json and plugin-state.json), though only a
 * handful of domains ship that variant; every forged agent from a pack whose
 * domain has none carried a name nothing holds. The debugger was provisioned
 * with `skill-catalogue-worker`, which `skill-catalogue` replaced, and older
 * agents keep the names of skills that have since been renamed. Provisioning
 * now refuses a name that does not resolve; this brings the agents made before
 * it into the same state.
 *
 * The same goes for the force-loaded and hinted tiers of the agent's
 * prompt-config.json, where a stale name is simply left out of the prompt.
 *
 * WHAT. For each registered agent, a declared name is rewritten only when it
 * is provably stale:
 *
 * - a renamed skill (`RENAMED_SKILLS`) becomes the name it ships under now,
 *   when the old name is neither shipped nor the operator's own (the custom
 *   skills tree, or anywhere the agent's workspace carries a SKILL.md) and the
 *   new one ships. A platform copy under the old name in the managed or role
 *   trees does not count: skills-sync prunes those as retired on this boot.
 * - a `job-worker-<domain>` name becomes the base `job-worker` when no source
 *   at all carries it: not the bundle, not the managed, role, child or custom
 *   trees, not the agent's workspace.
 *
 * Every other name is left as it is, resolvable or not. A name that does not
 * resolve and is not one of these is reported by the load-miss warning and the
 * Skills tab, and the operator decides. Duplicates a rewrite creates collapse
 * to the first.
 *
 * The prompt-config tiers already have an owner for retired names: the boot
 * strip removes the names in `DEPRECATED_FORCE_LOADED_SKILLS`,
 * `RETIRED_HINTED_SKILLS` and (for workers) `DEPRECATED_HINTED_SKILLS`, some
 * of them deliberately without a replacement (`context-search`, whose
 * successor is search-only). So in those tiers a name the strip owns is left
 * to it, a rename is never written into a tier whose list rejects the new
 * name, and a hinted name that a rewrite would make a duplicate of a
 * force-loaded one is dropped from the hints.
 *
 * WHERE IT READS. Before skills-sync runs, so the managed tree may still lack
 * a skill this release ships: the bundle is read directly for that. Every path
 * comes from the canon; the skill catalogue does not exist yet and is not used.
 *
 * WHERE IT WRITES. The agent's registration file (agent.json, synchronously
 * and atomically, the way the config mirror writes it), its profile.json, its
 * entry in plugin-state.json, and the `skills` of its prompt-config.json.
 * Nothing else. With the agent files switched
 * off (the `PLAYER_ONE_AGENT_FILES` emergency override) the registration lives in the
 * config file, which `run` cannot write, so only the two profile stores are
 * rewritten there.
 *
 * `verify` plans again from the files and is true when the plan is empty.
 */

import fs from "node:fs";
import path from "node:path";
import { PLUGIN_STATE_BASENAME } from "../agents/agent-record/plugin-state-file.js";
import { agentProfilePath } from "../agents/agent-registry.js";
import { listAgentEntries, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  DEPRECATED_HINTED_SKILLS,
  PROMPT_CONFIG_FILENAME,
  RETIRED_HINTED_SKILLS,
} from "../agents/prompt-config/config.js";
import { AGENT_SKILL_ROLES } from "../agents/skills/agent-skill-role.js";
import { dedupeSkillNames, isJobWorkerVariant, JOB_WORKER_SKILL } from "../agents/skills/declared-skills.js";
import { parseFrontmatter } from "../agents/skills/frontmatter.js";
import { GENERATED_SKILLS, RENAMED_SKILLS } from "../agents/skills/renamed-skills.js";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import {
  playerOneConfigHomePath,
  playerOneStatePath,
  resolvePlayerOneCustomSkillsDir,
  resolvePlayerOneManagedSkillsDir,
} from "../canon/paths.js";
import {
  agentFilesEnabled,
  readAgentEntryFile,
  writeAgentEntryFileIfChanged,
  type AgentEntry,
} from "../config/agent-files.js";
import { loadConfig as loadRuntimeConfig, type PlayerOneConfig } from "../config/config.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

export const AGENT_SKILL_REFERENCES_MIGRATION_ID = "2026-09-30-agent-skill-references";

const SKILL_FILE = "SKILL.md";

/** Where a skill name can be found, as far as this migration needs to know. */
export type SkillPresence = {
  /** Shipped in this image (skills, skill-data or a role tree of the bundle). */
  bundled: (name: string) => boolean;
  /** Installed by the platform: the managed, child or role trees under the config home. */
  installed: (name: string) => boolean;
  /** The operator's own custom skills tree. */
  custom: (name: string) => boolean;
};

function hasSkillFile(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, SKILL_FILE)).isFile();
  } catch {
    return false;
  }
}

/** Presence as the disk answers it, every root from the canon. */
export function diskSkillPresence(): SkillPresence {
  const bundleRoot = resolvePlayerOneBundledContentDir("");
  const bundleDirs = [
    path.join(bundleRoot, "skills"),
    path.join(bundleRoot, "skill-data"),
    ...AGENT_SKILL_ROLES.map((role) => path.join(bundleRoot, "skills-agent", role)),
  ];
  const installedDirs = [
    resolvePlayerOneManagedSkillsDir(),
    playerOneConfigHomePath("skill-data"),
    ...AGENT_SKILL_ROLES.map((role) => playerOneConfigHomePath(`skills-${role}`)),
  ];
  const customDir = resolvePlayerOneCustomSkillsDir();
  return {
    bundled: (name) => bundleDirs.some((dir) => hasSkillFile(path.join(dir, name))),
    installed: (name) => installedDirs.some((dir) => hasSkillFile(path.join(dir, name))),
    custom: (name) => hasSkillFile(path.join(customDir, name)),
  };
}

/**
 * Every skill name the agent's workspace carries: each SKILL.md up to two
 * levels down (which covers `<workspace>/skills/<name>/`), by directory name
 * and by frontmatter name. The same reach as the search's workspace walk, so a
 * name a `skills_load` could still find there is never called stale.
 */
export function workspaceSkillNames(workspaceDir: string): Set<string> {
  const names = new Set<string>();
  const visit = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      const child = path.join(dir, entry.name);
      if (hasSkillFile(child)) {
        names.add(entry.name);
        try {
          const declared = parseFrontmatter(fs.readFileSync(path.join(child, SKILL_FILE), "utf8")).name?.trim();
          if (declared) {
            names.add(declared);
          }
        } catch {
          /* the directory name stands */
        }
      }
      if (depth < 2) {
        visit(child, depth + 1);
      }
    }
  };
  visit(workspaceDir, 1);
  return names;
}

/**
 * The replacement for one declared name, or undefined to keep it. The two
 * rules in the file header, and nothing else.
 */
export function staleSkillReplacement(
  name: string,
  presence: SkillPresence,
  workspaceNames: ReadonlySet<string>,
): string | undefined {
  const operatorOwned = presence.custom(name) || workspaceNames.has(name);
  const successor = Object.hasOwn(RENAMED_SKILLS, name) ? RENAMED_SKILLS[name] : undefined;
  if (successor) {
    if (presence.bundled(name) || operatorOwned) {
      return undefined;
    }
    return presence.bundled(successor) || GENERATED_SKILLS.includes(successor) ? successor : undefined;
  }
  if (isJobWorkerVariant(name)) {
    const anywhere = presence.bundled(name) || presence.installed(name) || operatorOwned;
    return anywhere ? undefined : JOB_WORKER_SKILL;
  }
  return undefined;
}

type NameRewrite = {
  from: string[];
  to: string[];
  /** Each rewritten name and what it became. */
  moves: Array<[string, string]>;
};

/**
 * One store's names after the rules, or undefined when nothing changes. A
 * replacement named in `exclude` is dropped rather than written (a hint that
 * would duplicate a force-loaded skill).
 */
function rewriteNames(
  names: unknown,
  replace: (name: string) => string | undefined,
  exclude: ReadonlySet<string> = new Set(),
): NameRewrite | undefined {
  if (!Array.isArray(names)) {
    return undefined;
  }
  const from = names.filter((name): name is string => typeof name === "string");
  if (from.length !== names.length) {
    return undefined; // a list this migration did not write is not its to tidy
  }
  const moves: Array<[string, string]> = [];
  for (const name of new Set(from)) {
    const next = replace(name);
    if (next !== undefined && next !== name) {
      moves.push([name, next]);
    }
  }
  if (moves.length === 0) {
    return undefined;
  }
  const renamed = new Map(moves);
  const to = from.flatMap((name) => {
    const next = renamed.get(name);
    return next === undefined ? [name] : exclude.has(next) ? [] : [next];
  });
  return { from, to: dedupeSkillNames(to), moves };
}

export type AgentSkillReferenceChange = {
  agentId: string;
  /** Where the agent's prompt-config.json lives. */
  workspaceDir: string;
  /** agent.json `skills`. */
  skills?: NameRewrite;
  /** profile.json `preloadSkills`. */
  profilePreloadSkills?: NameRewrite;
  /** plugin-state.json `preloadSkills[<agentId>]`. */
  statePreloadSkills?: NameRewrite;
  /** prompt-config.json `skills.forceLoaded`. */
  forceLoaded?: NameRewrite;
  /** prompt-config.json `skills.hinted`. */
  hinted?: NameRewrite;
};

const STRIP_OWNS_FORCE_LOADED = new Set(DEPRECATED_FORCE_LOADED_SKILLS);
const STRIP_OWNS_HINTED = new Set([...RETIRED_HINTED_SKILLS, ...DEPRECATED_HINTED_SKILLS]);

/** A tier's rule: a name the boot strip owns is its, and a name it rejects is never written. */
function forTier(
  replace: (name: string) => string | undefined,
  owned: ReadonlySet<string>,
): (name: string) => string | undefined {
  return (name) => {
    if (owned.has(name)) {
      return undefined;
    }
    const next = replace(name);
    return next !== undefined && owned.has(next) ? undefined : next;
  };
}

type PromptConfigSkills = { forceLoaded: unknown; hinted: unknown };

function promptConfigSkills(config: Record<string, unknown> | undefined): PromptConfigSkills | undefined {
  const skills = config?.skills;
  return skills && typeof skills === "object" && !Array.isArray(skills) ? (skills as PromptConfigSkills) : undefined;
}

const promptConfigPath = (workspaceDir: string) => path.join(workspaceDir, PROMPT_CONFIG_FILENAME);

function readJson(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

const pluginStatePath = () => playerOneStatePath(PLUGIN_STATE_BASENAME);

function statePreloadMap(state: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const map = state?.preloadSkills;
  return map && typeof map === "object" && !Array.isArray(map) ? (map as Record<string, unknown>) : undefined;
}

export type AgentSkillReferenceDeps = {
  loadConfig?: () => PlayerOneConfig;
  presence?: () => SkillPresence;
};

/** What this tenant would change, one entry per agent with anything stale. */
export function planAgentSkillReferences(deps: AgentSkillReferenceDeps = {}): AgentSkillReferenceChange[] {
  const config = (deps.loadConfig ?? loadRuntimeConfig)();
  const presence = (deps.presence ?? diskSkillPresence)();
  const filesOn = agentFilesEnabled();
  const statePreload = statePreloadMap(readJson(pluginStatePath()));
  const changes: AgentSkillReferenceChange[] = [];
  const seen = new Set<string>();
  for (const entry of listAgentEntries(config)) {
    const agentId = typeof entry.id === "string" ? entry.id : "";
    if (!agentId || seen.has(agentId)) {
      continue;
    }
    seen.add(agentId);
    const workspaceDir = resolveAgentWorkspaceDir(config, agentId);
    let workspaceNames: Set<string> | undefined;
    const replace = (name: string) => {
      workspaceNames ??= workspaceSkillNames(workspaceDir);
      return staleSkillReplacement(name, presence, workspaceNames);
    };
    const change: AgentSkillReferenceChange = { agentId, workspaceDir };
    if (filesOn) {
      const skills = rewriteNames(readAgentEntryFile(agentId)?.skills, replace);
      if (skills) {
        change.skills = skills;
      }
    }
    const profilePreloadSkills = rewriteNames(readJson(agentProfilePath(agentId))?.preloadSkills, replace);
    if (profilePreloadSkills) {
      change.profilePreloadSkills = profilePreloadSkills;
    }
    const statePreloadSkills = rewriteNames(statePreload?.[agentId], replace);
    if (statePreloadSkills) {
      change.statePreloadSkills = statePreloadSkills;
    }
    const tiers = promptConfigSkills(readJson(promptConfigPath(workspaceDir)));
    if (tiers) {
      const forceLoaded = rewriteNames(tiers.forceLoaded, forTier(replace, STRIP_OWNS_FORCE_LOADED));
      if (forceLoaded) {
        change.forceLoaded = forceLoaded;
      }
      const loaded = new Set(
        forceLoaded?.to ?? (Array.isArray(tiers.forceLoaded) ? tiers.forceLoaded.map(String) : []),
      );
      const hinted = rewriteNames(tiers.hinted, forTier(replace, STRIP_OWNS_HINTED), loaded);
      if (hinted) {
        change.hinted = hinted;
      }
    }
    if (
      change.skills ||
      change.profilePreloadSkills ||
      change.statePreloadSkills ||
      change.forceLoaded ||
      change.hinted
    ) {
      changes.push(change);
    }
  }
  return changes;
}

/** One line per changed agent: its id, each name's move, and which stores. Never content. */
export function describeAgentSkillReferenceChange(change: AgentSkillReferenceChange): string {
  const moves = new Map<string, string>();
  const stores: string[] = [];
  const collect = (label: string, rewrite: NameRewrite | undefined) => {
    if (!rewrite) {
      return;
    }
    stores.push(label);
    for (const [from, to] of rewrite.moves) {
      moves.set(from, to);
    }
  };
  collect("agent.json skills", change.skills);
  collect("profile.json preloadSkills", change.profilePreloadSkills);
  collect("plugin-state.json preloadSkills", change.statePreloadSkills);
  collect("prompt-config.json forceLoaded", change.forceLoaded);
  collect("prompt-config.json hinted", change.hinted);
  const detail = [...moves].map(([from, to]) => `${from} -> ${to}`).join(", ");
  return `agent-skill-references: '${change.agentId}': ${detail} (${stores.join("; ")})`;
}

function applyAgentSkillReferenceChanges(changes: AgentSkillReferenceChange[], log: PlayerOneMigrationLogger): void {
  let state: Record<string, unknown> | undefined;
  for (const change of changes) {
    if (change.skills) {
      const entry = readAgentEntryFile(change.agentId);
      if (entry) {
        writeAgentEntryFileIfChanged({ ...entry, skills: change.skills.to } as AgentEntry);
      }
    }
    if (change.profilePreloadSkills) {
      const filePath = agentProfilePath(change.agentId);
      const profile = readJson(filePath);
      if (profile) {
        writeJsonAtomic(filePath, { ...profile, preloadSkills: change.profilePreloadSkills.to });
      }
    }
    if (change.forceLoaded || change.hinted) {
      const filePath = promptConfigPath(change.workspaceDir);
      const promptConfig = readJson(filePath);
      const tiers = promptConfigSkills(promptConfig);
      if (promptConfig && tiers) {
        writeJsonAtomic(filePath, {
          ...promptConfig,
          skills: {
            ...tiers,
            ...(change.forceLoaded ? { forceLoaded: change.forceLoaded.to } : {}),
            ...(change.hinted ? { hinted: change.hinted.to } : {}),
          },
        });
      }
    }
    if (change.statePreloadSkills) {
      state ??= readJson(pluginStatePath());
      const map = statePreloadMap(state);
      if (map) {
        map[change.agentId] = change.statePreloadSkills.to;
      }
    }
    log.info(describeAgentSkillReferenceChange(change));
  }
  if (state && changes.some((change) => change.statePreloadSkills)) {
    writeJsonAtomic(pluginStatePath(), state);
  }
}

export function createAgentSkillReferencesMigration(deps: AgentSkillReferenceDeps = {}): PlayerOneMigration {
  return {
    id: AGENT_SKILL_REFERENCES_MIGRATION_ID,
    introducedIn: "0.3.278",
    kind: "boot-once",
    run: ({ log }) => {
      applyAgentSkillReferenceChanges(planAgentSkillReferences(deps), log);
    },
    verify: () => planAgentSkillReferences(deps).length === 0,
  };
}

export const migration: PlayerOneMigration = createAgentSkillReferencesMigration();
