/**
 * Skills sync -- ensures orchestration skill files exist in ~/.1p/skills/
 * and are enabled in the runtime config.
 *
 * On plugin startup, call `ensureOrchestrationSkills(logger)`.
 * This writes SKILL.md files if missing or outdated (content hash comparison)
 * and ensures `skills.entries.<name>.enabled: true` in 1p.json.
 *
 * Skills are discovered automatically: any directory under the bundled assets/skills/
 * containing a SKILL.md file is synced. No need to register new skills
 * manually -- just drop a folder with a SKILL.md and restart.
 *
 * ## Tiered loading
 *
 * Skills with `tier: deferred` in their frontmatter are excluded from the
 * normal sync (so they don't appear in the system prompt XML list). Instead,
 * they are discoverable via the `skills_search` tool that agents can call
 * at runtime. This saves ~2,500-5,000 tokens per session.
 *
 * ## Child skills
 *
 * Skills nested inside a parent skill directory (e.g. google-workspace/gws-gmail/)
 * are synced to disk but excluded from the search index. The parent skill acts as
 * a router and points agents to the right child. This avoids bloating the
 * search results with dozens of entries that a single router already handles.
 *
 * ## Search index
 *
 * After discovery, all non-child skills are indexed for text search via
 * `searchSkills()`. The `skills_search` agent tool and `skills.search` RPC
 * both query this index.
 *
 * See assets/skills/README.md for the full design.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { newStemmer } from "snowball-stemmers";
import { FRONTMATTER_METADATA_KEY } from "../../canon/frontmatter-metadata-key.js";
import {
  playerOneConfigHomePath,
  playerOneStatePath,
  resolvePlayerOneCustomSkillsDir,
  resolvePlayerOneManagedSkillsDir,
} from "../../canon/paths.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { writeFileAtomic } from "../../infra/atomic-write.js";
import { bootTime, bootTimeSync } from "../../infra/boot-profiler.js";
import { operatorSearchableSkillRoots } from "../../plugins/operator-extensions/skills.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";
import { readProjectSkillFile, resolveProjectSkillDirectory } from "../../projects/skills-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { removeTreeAt } from "../../workspaces/pinned-tree.js";
import { AGENT_SKILL_ROLES, type AgentSkillRole } from "./agent-skill-role.js";
import { resolveSkillEmoji } from "./frontmatter.js";
import {
  type InstalledSkillRecord,
  installedSkillsManifestChanged,
  isInstalledSkillKey,
  readInstalledSkillsManifest,
  writeInstalledSkillsManifest,
} from "./installed-skills-manifest.js";
import { bumpSkillsInvalidationEpoch } from "./invalidation-epoch.js";
import { projectSkillScope, readScopeSearchableSkills, type ProjectSkillScope } from "./project-skill-scope.js";
import { RETIRED_SKILL_CATALOGUES, SKILL_CATALOGUE } from "./renamed-skills.js";
import type { SkillResolutionContext } from "./resolution-context.js";
import { skillFileBytes } from "./skill-search-facts.js";

/**
 * Candidate plugin-root directories holding `skills-index.json` and the
 * `skills/`, `skill-data/` and `skills-agent/` source trees.
 *
 * An INPUT, because only the plugin knows where its own bundle sits: the
 * candidates are derived from the bundle's `__dirname`, which means the plugin
 * root there and something else entirely here. The plugin ships the skill
 * CONTENT and hands the runtime the roots to read it from; the runtime owns
 * every decision made about that content.
 */
export type BundledRoots = readonly string[];

/**
 * Role-specific skill source subdirectories under the bundled assets/skills-agent/.
 * Each one syncs to ~/.1p/skills-<role>/ and is only visible to
 * agents of the matching role. Sandbox IS included here -- sandboxed
 * agents load their kernel (`sandbox-agent-core`) + notebook
 * (`sandbox-remember`) through the same tiered force-load path as every
 * other role, with per-agent overrides via prompt-config.json. See
 * `defaultSandboxConfig()` in prompt-config.ts.
 */
const ROLE_SKILL_DIRS = AGENT_SKILL_ROLES;

function md5(content: string): string {
  return crypto.createHash("md5").update(content).digest("hex");
}

/**
 * Copy non-SKILL.md files (scripts/, config.json, etc.) from the source
 * skill directory to the target. Recurses into subdirectories.
 */
async function syncCompanionFiles(
  sourceDir: string,
  targetDir: string,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  nested = false,
  onWrite: () => void = () => {},
): Promise<boolean> {
  let entries: { name: string; isDirectory: () => boolean }[];
  try {
    entries = await fs.readdir(sourceDir, { withFileTypes: true });
  } catch {
    return true; // source dir gone or unreadable: nothing to copy
  }

  // Every file but dotfiles, as the bundle's digest counts them
  // (`skill-digest.ts`); the skill's own SKILL.md is written by the caller.
  let complete = true;
  for (const entry of entries) {
    if (!nested && entry.name === "SKILL.md") {
      continue;
    } // already handled
    if (entry.name.startsWith(".")) {
      continue;
    } // skip dotfiles

    const src = path.join(sourceDir, entry.name);
    const dst = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      try {
        await fs.mkdir(dst, { recursive: true });
      } catch (err) {
        log.warn(`skills-sync: failed to create ${dst}: ${String(err)}`);
        complete = false;
        continue;
      }
      complete = (await syncCompanionFiles(src, dst, log, true, onWrite)) && complete;
    } else {
      try {
        const srcContent = await fs.readFile(src);
        const dstContent = await fs.readFile(dst).catch(() => null);
        if (dstContent && srcContent.equals(dstContent)) {
          continue;
        } // unchanged
        await writeFileAtomic(dst, srcContent);
        onWrite();
        log.info(`skills-sync: synced ${dst}`);
      } catch (err) {
        log.warn(`skills-sync: failed to sync ${dst}: ${String(err)}`);
        complete = false;
      }
    }
  }
  return complete;
}

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }
}

/** Extract a field value from YAML frontmatter (between --- delimiters). */
function parseFrontmatterField(content: string, field: string): string | undefined {
  // Normalise CRLF → LF (files scp'd from Windows may have \r\n)
  const norm = content.replace(/\r\n/g, "\n");
  const match = norm.match(/^---\n([\s\S]*?)\n---/);
  if (!match) {
    return undefined;
  }
  const fm = match[1];
  // Try quoted value first: field: "value" or field: 'value'
  const quoted = new RegExp(`^${field}:\\s*"([^"\\n]*)"`, "m");
  const mq = fm.match(quoted);
  if (mq) {
    return mq[1].trim();
  }
  const singleQuoted = new RegExp(`^${field}:\\s*'([^'\\n]*)'`, "m");
  const ms = fm.match(singleQuoted);
  if (ms) {
    return ms[1].trim();
  }
  // Unquoted value: everything to end of line
  const unquoted = new RegExp(`^${field}:\\s*(.+)`, "m");
  const mu = fm.match(unquoted);
  return mu?.[1]?.trim();
}

/** Parse a YAML array field: `tags: [design, ui, css]` or `tags: design` */
function parseArrayField(content: string, field: string): string[] {
  const raw = parseFrontmatterField(content, field);
  if (!raw) {
    return [];
  }

  const arrayMatch = raw.match(/^\[([^\]]+)\]$/);
  if (arrayMatch) {
    return arrayMatch[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return raw ? [raw] : [];
}

/**
 * Resolve candidate paths for the bundled skills directory.
 *
 * The bundled roots come from the canon content fact (`assets/` in the
 * runtime package since ruling R4); the old bare-metal rung
 * (`~/.1p/extensions/team-orchestration/skills`) is deliberately gone --
 * an unconverged deploy keeps husks there, and a reader that still found them
 * would resurrect stale content silently.
 */
export function resolveSkillsDirCandidates(bundledRoots: BundledRoots): string[] {
  return [
    // The bundle roots, in the caller's own order of preference: bundled skills
    // beat stale global copies in the synced destination.
    ...bundledRoots.map((root) => path.join(root, "skills")),
    // Runtime user/install dir: the forge commit installs pack-bundled
    // skills here so they persist across plugin redeploys. Without this
    // candidate, discoverSkills never sees them, the search index misses
    // them, and prompt builders render the "Available Skills" table with
    // em-dash descriptions even though the skill files exist on disk.
    resolvePlayerOneManagedSkillsDir(),
  ];
}

export interface DiscoveredSkill {
  name: string;
  /** SKILL.md body. May be undefined when discovered via the build-time index
   *  fast-path -- it is loaded lazily by syncSkillFiles only when a write is
   *  needed (md5 mismatch / missing target). */
  content?: string;
  /** Content md5 from the build-time index, used to skip source reads on a warm
   *  boot (target md5 == this -> nothing to write). Absent on the tree-walk path. */
  md5?: string;
  /** Digest of the whole bundled folder from the build-time index (`skill-digest.ts`),
   *  compared with the installed manifest. Absent on the tree-walk path. */
  digest?: string;
  /** Absolute path to the source SKILL.md, for lazy content loading. */
  sourceFile?: string;
  tier: "core" | "deferred";
  description: string;
  emoji?: string;
  /** SKILL.md in bytes, from the build-time index or the text the tree walk read. */
  sizeBytes?: number;
  tags: string[];
  parent: string | null; // non-null = child skill, excluded from search index
  sourceDir: string; // absolute path to the source skill directory
  /** Role this skill targets. `undefined` = universal (global skills/ dir).
   *  Set for skills discovered under the bundled skills-agent/<role>/. */
  role?: AgentSkillRole;
}

/**
 * Fallback list of bundled skills the plugin RENAMED or MOVED out of the
 * universal `~/.1p/skills/` dir. The AUTHORITATIVE list lives in
 * `scripts/build-skills-index.mjs` and is emitted into `skills-index.json` as
 * `retired` (so `node build` owns it); the prune reads `index.retired` and only
 * uses this constant when an older index lacks the field. Persisted tenants keep
 * stale top-level copies that shadow the new children (skill resolution checks
 * the global dir before the child dir), so the prune removes ONLY these exact
 * names -- never a blanket sweep, because the universal dir also holds forge
 * packs and operator-authored skills (e.g. `canadian-writing-style`).
 */
const RETIRED_UNIVERSAL_SKILLS = [
  "task-worker", // -> merged into job-worker (worker-contract consolidation, 2026-06-23)
  "universal-skills-manager", // -> skill-marketplace (child)
  "refactor-skill", // -> skill-refactor (child)
  "skill-learning", // -> moved to child; stale top-level shadows it
  "west-first-principles", // -> skill-first-principles (child)
  "skill-create", // -> merged into skill-learning/CREATING.md
  "agent-core", // -> split into the nano-* skills (commit d405648b)
  "agent-security", // -> nano-agent-security (nano-* rename, 2026-07-01)
  "fact-checker", // -> removed 2026-07-02: script hardwired to a nonexistent private project; verification lives in web-tools / jina-reader
  "troubleshooting", // -> heal-troubleshooting (child; heal router consolidation, 2026-07-16)
  "sidecar", // -> gateway-hosting (sidecar runtime removal, 2026-07-16)
  "pandoc", // -> child behind the pdf/editing-document routers (2026-07-17)
  "markitdown", // -> child behind the document format routers (2026-07-17)
  "nano-pdf", // -> replaced by the pdf router and deterministic pdf-edit child (2026-07-17)
  "pitch-deck-writing", // -> child behind the presentations router (2026-07-17)
  "context-search", // -> search-router (advanced search routing and tuning, 2026-07-29)
  "context-sources", // -> child behind search-router (source-access management, 2026-07-29)
  "user-prompt", // -> removed 2026-10-08: the tool is retired; cards replace it (ui-cards DECISIONS 48)
  "claw-code", // -> removed 2026-10-16 with the `claw` CLI (unmaintained upstream); coding-router covers coding work
  "agent-sharing", // -> sharing, which also covers shares of files (private-repo/1p/plans/shared-documents/, 2026-10-26)
  "execution-shape-gate", // -> work-router, which carries the gate now that it is searchable (2026-11-08)
  "healthcheck", // -> host-hardening: a security audit and hardening of the host, not a health check (2026-11-08)
  "arc-org", // -> arc-manager, the router every arc manager keeps (2026-11-10)
  "arc-management", // -> split into arc-manager's children (2026-11-10)
  "arc-manager", // -> moved to child (skill-data); arc-router is the searchable entry (2026-11-10)
  "team-management", // -> team-manage and team-router: teams are kept in the database, not in team page skills (2026-11-11)
  "voice-setup", // -> voice-router, the one voice skill, taught with the voice tool (2026-11-16)
  "ui-apps", // -> arc-apps: apps connected to Arc the product, named as people see them (2026-11-26)
  // Not "arc-router": it was here from 2026-11-17 while arcs were experimental, and is a searchable
  // universal skill again since arcs left preview (2026-12-21). Listed here, the prune would delete it.
];

/**
 * CONFIRMED previous OUR-platform skills (renamed or removed across versions)
 * that linger in `~/.1p/skills` on older tenants. Treated like the retired
 * set: the prune DELETES them from main (they are our stale junk, not user
 * content, so they are neither kept nor moved to custom-skills). The migration
 * also skips them so they are never copied to custom. Everything NOT in this
 * list, not in the current bundle, and not retired is treated as possible USER
 * content and moved to custom-skills -- the safe default, because we would
 * rather copy one of our own strays by accident than miss a user skill. So keep
 * this list CONSERVATIVE: include a name only when we are confident it is ours
 * (clear platform naming + present across many tenants). A borderline name
 * should be LEFT OUT so it migrates (preserved) rather than deleted. Validated
 * across multi-host production tenants (2026-06-07).
 */
const LEGACY_OURS = new Set([
  "memory-main",
  "memory-project",
  "memory-worker", // -> memory-system
  // Compatibility children: exact-loadable for legacy Space contracts, never
  // rediscovered from stale universal shadows.
  "memory-style-agent-history",
  "memory-style-coding-agent",
  "memory-style-document-archive",
  "memory-style-entity-profile",
  "memory-style-personal-notebook",
  "memory-style-support-kb",
  "memory-style-wiki",
  "agency-system", // -> player-one-system
  "job-planner",
  "job-triage",
  "job-worker-fullstack",
  "trigger-setup", // -> provider-setup (merged, e421d249f)
  "provider-builder", // -> provider-setup
  "flowdown-post-run-review",
  "workspace-guide",
  "large-attachment", // -> attachment
  "nano-remember",
  "nano-agent-handoff",
  "nano-handoff", // -> nano-* renames (nano-handoff -> nano-delegate, 2026-06-29)
  "sandbox-admin",
  "sandbox-base", // -> sandboxed-agent / sandbox-agent-core
  "flow-ask-mediator",
  "streaming-mode",
  "chat-stream-simulator",
  "deploying-fold",
  "fold-memory",
]);

/**
 * Retired ROLE skills the plugin USED to bundle under skills-agent/<role>/ and
 * has since renamed or removed. The boot prune deletes ONLY these exact names
 * from the per-role dirs (`~/.1p/skills-<role>/`) -- a NARROW, list-based
 * prune, never a full-set sweep. The AUTHORITATIVE list lives in
 * scripts/build-skills-index.mjs (`RETIRED_ROLE`, emitted as `retiredRole`); this
 * constant is only a fallback for an older index. Add the OLD name when you
 * rename a role skill -- `nano-main-flow` was added when the nano-main-router
 * rename shipped (2026-06-22).
 */
const RETIRED_ROLE_SKILLS: string[] = ["nano-main-flow", "nano-main-silent-reply"];

/** Shape of the bundled skills-index.json (emitted by runtime/scripts/build-skills-index.mjs). */
interface BundledSkillIndex {
  version: number;
  /** Retired universal skill names to prune from ~/.1p/skills (emitted by build-skills-index.mjs). */
  retired?: string[];
  /** Retired role skill names to prune from ~/.1p/skills-<role> (emitted by build-skills-index.mjs). */
  retiredRole?: string[];
  skills: Array<{
    name: string;
    kind: "universal" | "child" | "role";
    role?: AgentSkillRole;
    tier: "core" | "deferred";
    description: string;
    emoji?: string;
    /** SKILL.md in bytes; absent in an index built before the field existed. */
    sizeBytes?: number;
    tags: string[];
    md5: string;
    /** Digest of the whole skill folder (`skill-digest.ts`); absent in an index built before it existed. */
    digest?: string;
  }>;
}

/**
 * Candidate plugin-root dirs that hold the bundled `skills-index.json` plus the
 * `skills/`, `skill-data/`, `skills-agent/` source trees. Mirrors
 * `resolveSkillsDirCandidates` but at the parent level, and DELIBERATELY
 * excludes `~/.1p/skills` -- that is the synced *destination*, never an
 * authoritative source.
 */
function bundledRootCandidates(bundledRoots: BundledRoots): string[] {
  // The old bare-metal extension rung is gone with ruling R4 (see
  // resolveSkillsDirCandidates): the canon-resolved roots are the whole list.
  return [...bundledRoots];
}

/**
 * Read a skill only from the plugin's bundled source trees. This deliberately
 * excludes the synced global directory and every project, workspace, role and
 * custom override. Reserved system prompts use this path so a writable skill
 * with the same name cannot replace platform policy.
 */
export async function readCanonicalBundledSkill(skillName: string, bundledRoots: BundledRoots): Promise<string | null> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(skillName)) {
    return null;
  }
  for (const root of bundledRootCandidates(bundledRoots)) {
    const skillFile = path.join(root, "skills", skillName, "SKILL.md");
    const content = await readFileOrNull(skillFile);
    if (!content || parseFrontmatterField(content, "name") !== skillName) {
      continue;
    }
    const normalised = content.replace(/\r\n/g, "\n");
    const frontmatter = normalised.match(/^---\n[\s\S]*?\n---\n?/);
    const body = frontmatter ? normalised.slice(frontmatter[0].length).trim() : "";
    if (body) {
      return body;
    }
  }
  return null;
}

/**
 * Load the build-time bundled-skill index. Returns the parsed index plus the
 * root dir it was found in (the source root for lazy content loading), or null
 * if no valid index exists (dev box that hasn't run the build, or a partial
 * deploy) -- in which case the caller falls back to the live tree walk and
 * skips pruning.
 */
async function loadBundledSkillIndex(
  bundledRoots: BundledRoots,
): Promise<{ index: BundledSkillIndex; root: string } | null> {
  for (const root of bundledRootCandidates(bundledRoots)) {
    const raw = await readFileOrNull(path.join(root, "skills-index.json"));
    if (!raw) {
      continue;
    }
    try {
      const index = JSON.parse(raw) as BundledSkillIndex;
      if (Array.isArray(index?.skills) && index.skills.length > 0) {
        return { index, root };
      }
    } catch {
      // malformed -- try the next candidate
    }
  }
  return null;
}

/** Build the discovered-skill map directly from the build-time index (no tree
 *  walk, no frontmatter parse). Content is left lazy; sync loads it on demand. */
function discoverFromIndex(index: BundledSkillIndex, root: string): Map<string, DiscoveredSkill> {
  const skills = new Map<string, DiscoveredSkill>();
  for (const e of index.skills) {
    const sourceDir =
      e.kind === "child"
        ? path.join(root, "skill-data", e.name)
        : e.kind === "role"
          ? path.join(root, "skills-agent", e.role as string, e.name)
          : path.join(root, "skills", e.name);
    skills.set(e.name, {
      name: e.name,
      md5: e.md5,
      digest: e.digest,
      sourceFile: path.join(sourceDir, "SKILL.md"),
      tier: e.tier,
      description: e.description,
      emoji: e.emoji,
      sizeBytes: e.sizeBytes,
      tags: e.tags || [],
      parent: e.kind === "child" ? "_child" : null,
      sourceDir,
      role: e.kind === "role" ? e.role : undefined,
    });
  }
  return skills;
}

/** True if `dir` looks like a skill folder (contains a SKILL.md). The prune only
 *  ever deletes such folders, never stray files like `.foldignore`. */
async function isSkillDir(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, "SKILL.md"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Prune stale synced skill folders, using the build-time index as the
 * authoritative bundled set. Deliberately narrow -- we would far rather leave a
 * stale folder than delete a skill a user authored. Only two dirs are touched:
 *
 *   - `~/.1p/skills` (MIXED: also holds forge packs + operator skills):
 *     delete ONLY names that are definitely ours and wrong to keep -- the
 *     RETIRED_UNIVERSAL_SKILLS (renamed/removed) and any current CHILD name (a
 *     child sitting in main is a stale shadow that resolves before the real
 *     child, e.g. `flowdown-executor`, `skill-learning`). Never a full sweep.
 *   - `~/.1p/skill-data` (plugin-EXCLUSIVE children): full-set prune --
 *     anything not a current child is a stale rename (e.g. the old `agency-*`).
 *   - `~/.1p/skills-<role>` (plugin-EXCLUSIVE role skills): NARROW prune --
 *     delete only the confirmed `retiredRole` names (e.g. a renamed role skill),
 *     list-based rather than full-set so it can never surprise.
 *
 * custom-skills and workspace dirs are NOT pruned at all. Hard guards: skip
 * everything if the index looks unhealthy (a truncated manifest must never drive
 * deletions); only delete folders that contain a SKILL.md. Runs at boot, before
 * discovery, so removing a stale top-level shadow lets its child materialise.
 */
async function pruneStaleSkills(
  index: BundledSkillIndex,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  const universalCount = index.skills.filter((s) => s.kind === "universal").length;
  const childrenSet = new Set(index.skills.filter((s) => s.kind === "child").map((s) => s.name));
  if (universalCount < 50 || childrenSet.size < 20) {
    log.warn(
      `skills-sync: prune skipped -- index looks unhealthy (universal=${universalCount}, children=${childrenSet.size})`,
    );
    return;
  }

  // Main (~/.1p/skills): delete names that are confirmed OURS and wrong to
  // keep -- the retired renames, the confirmed-legacy stale set, and any current
  // child name (a child here is a stale shadow). The index's `retired` list is
  // authoritative (owned by build-skills-index.mjs); the in-code constant is a
  // fallback for an older index. Confirmed-legacy and current children are also
  // never moved to custom-skills (the migration skips them), so they are simply
  // removed. Anything NOT in these sets is treated as possible user content and
  // is preserved (moved to custom-skills by the migration), never deleted here.
  const retired = index.retired?.length ? index.retired : RETIRED_UNIVERSAL_SKILLS;
  const mainKill = new Set<string>([...retired, ...LEGACY_OURS, ...childrenSet]);
  const skillsDir = resolvePlayerOneManagedSkillsDir();
  // Plugin-exclusive child-data dir: full-set prune against the index.
  const childDataDir = playerOneConfigHomePath("skill-data");
  // Role dirs (~/.1p/skills-<role>): NARROW, list-based prune -- delete ONLY
  // the confirmed retired-role names (e.g. a renamed role skill like a future
  // nano-main-flow -> nano-main-router). These dirs are plugin-exclusive, but we
  // keep this list-based rather than full-set so it can never surprise. The
  // index's `retiredRole` is authoritative; the in-code constant is the fallback.
  const retiredRole = index.retiredRole?.length ? index.retiredRole : RETIRED_ROLE_SKILLS;

  // Every listing and every SKILL.md check at once, then the removals. Asked
  // one after another they were twenty-odd awaits in a row, each waiting its
  // turn on a loop the rest of the boot is holding: 4 to 5 s of wall on
  // tenant-1a2b3c4e at 0.3.263 to 0.3.266 for a prune that removed nothing, and it
  // sits on the skills chain the readiness marker waits for (#878).
  const [mainEntries, childEntries] = await Promise.all([
    fs.readdir(skillsDir).catch(() => [] as string[]),
    fs.readdir(childDataDir).catch(() => [] as string[]),
  ]);
  const candidates = [
    ...mainEntries.filter((name) => mainKill.has(name)).map((name) => path.join(skillsDir, name)),
    ...childEntries.filter((name) => !childrenSet.has(name)).map((name) => path.join(childDataDir, name)),
    ...ROLE_SKILL_DIRS.flatMap((role) => retiredRole.map((name) => path.join(roleSkillsDestDir(role), name))),
  ];
  const isSkill = await Promise.all(candidates.map((dir) => isSkillDir(dir)));

  let pruned = 0;
  for (const [i, dir] of candidates.entries()) {
    if (!isSkill[i]) {
      continue;
    }
    const why =
      path.dirname(dir) === skillsDir
        ? `pruned ${dir} (retired/child-shadow)`
        : path.dirname(dir) === childDataDir
          ? `pruned stale child ${dir}`
          : `pruned ${dir} (retired role)`;
    try {
      await removeTreeAt(dir, playerOneConfigHomePath());
      log.info(`skills-sync: ${why}`);
      pruned++;
    } catch (err) {
      log.warn(`skills-sync: failed to prune ${dir}: ${String(err)}`);
    }
  }

  if (pruned > 0) {
    log.info(`skills-sync: pruned ${pruned} stale skill folder(s)`);
  }
}

function resolveAgentSkillsDirCandidates(role: AgentSkillRole, bundledRoots: BundledRoots): string[] {
  // The bare-metal extension rung is gone with ruling R4, like the other two.
  return bundledRoots.map((root) => path.join(root, "skills-agent", role));
}

/**
 * Return the ~/.1p/skills-<role>/ destination directory for a given role.
 */
function roleSkillsDestDir(role: AgentSkillRole): string {
  return playerOneConfigHomePath(`skills-${role}`);
}

/**
 * Discover all skill directories by scanning candidate paths for
 * subdirectories containing SKILL.md. Parses tier and tags from frontmatter.
 */
async function discoverSkills(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  bundledRoots: BundledRoots,
  loaded?: { index: BundledSkillIndex; root: string } | null,
): Promise<Map<string, DiscoveredSkill>> {
  // Fast path: build straight from the build-time index (no tree walk, no
  // frontmatter parse, content lazy). Workspace + custom skills are NOT covered
  // here -- they stay live-scanned (searchSkills / mergeCustomSkillsIntoIndex).
  if (loaded) {
    const fromIndex = discoverFromIndex(loaded.index, loaded.root);
    log.info(`skills-sync: loaded ${fromIndex.size} bundled skills from skills-index.json (${loaded.root})`);
    return fromIndex;
  }

  const skills = new Map<string, DiscoveredSkill>();

  // Scan EVERY candidate directory and merge results. Earlier candidates
  // (the bundled `skills/`) take precedence via `skills.has(entry)
  // continue` below, so a user-installed skill at `~/.1p/skills/<slug>/`
  // only wins when no plugin-bundled version exists. The previous behaviour
  // broke out of the loop after the first populated dir, which meant the
  // runtime user-skills dir was never scanned -- pack skills installed
  // there by the forge commit were invisible to the search index.
  let firstPopulatedDir: string | null = null;
  for (const skillsDir of resolveSkillsDirCandidates(bundledRoots)) {
    let entries: string[];
    try {
      entries = await fs.readdir(skillsDir);
    } catch {
      continue; // directory doesn't exist at this candidate path
    }

    for (const entry of entries) {
      if (skills.has(entry)) {
        continue;
      } // already found from a higher-priority path
      if (entry === "skill-catalogue" || entry.startsWith("skill-catalogue-")) {
        continue;
      }
      const entryDir = path.join(skillsDir, entry);
      const skillFile = path.join(entryDir, "SKILL.md");
      const content = await readFileOrNull(skillFile);
      if (content) {
        const tierRaw = parseFrontmatterField(content, "tier");
        const tier = tierRaw === "deferred" ? "deferred" : "core";
        const description = parseFrontmatterField(content, "description") || "";
        const emoji = resolveSkillEmoji(content);
        const tags = parseArrayField(content, "tags");
        skills.set(entry, {
          name: entry,
          content,
          tier,
          description,
          emoji,
          tags,
          parent: null,
          sourceDir: entryDir,
          sizeBytes: skillFileBytes(content),
        });
        if (!firstPopulatedDir) {
          firstPopulatedDir = skillsDir;
        }
      }
    }
  }

  // Child-skill scan: only use the first populated dir's sibling skill-data/
  // since children belong to the plugin-bundled scope, not runtime installs.
  if (firstPopulatedDir) {
    {
      const skillsDir = firstPopulatedDir;
      // Discover child skills from the skill-data/ sibling directory.
      // Children live outside skills/ to avoid Player One's recursive scanner.
      const skillDataCandidates = [
        path.join(skillsDir, "..", "skill-data"),
        path.join(skillsDir, "..", "..", "skill-data"),
      ];
      for (const sdDir of skillDataCandidates) {
        let childEntries: string[];
        try {
          childEntries = await fs.readdir(sdDir);
        } catch {
          continue;
        }
        for (const child of childEntries) {
          if (skills.has(child)) {
            continue;
          }
          const childFile = path.join(sdDir, child, "SKILL.md");
          const childContent = await readFileOrNull(childFile);
          if (childContent) {
            const cTier =
              parseFrontmatterField(childContent, "tier") === "deferred" ? ("deferred" as const) : ("core" as const);
            const cDesc = parseFrontmatterField(childContent, "description") || "";
            const cEmoji = resolveSkillEmoji(childContent);
            const cTags = parseArrayField(childContent, "tags");
            skills.set(child, {
              name: child,
              content: childContent,
              tier: cTier,
              description: cDesc,
              emoji: cEmoji,
              tags: cTags,
              parent: "_child",
              sourceDir: path.join(sdDir, child),
              sizeBytes: skillFileBytes(childContent),
            });
          }
        }
        break; // found skill-data dir
      }
    }
  }

  // Discover role-specific skills from the bundled skills-agent/<role>/.
  // Each one gets tagged with `role` so the sync writes it to
  // ~/.1p/skills-<role>/ and search can filter by audience.
  for (const role of ROLE_SKILL_DIRS) {
    for (const roleDir of resolveAgentSkillsDirCandidates(role, bundledRoots)) {
      let roleEntries: string[];
      try {
        roleEntries = await fs.readdir(roleDir);
      } catch {
        continue;
      }
      for (const entry of roleEntries) {
        if (skills.has(entry)) {
          continue;
        } // name collision -- universal wins
        const entryDir = path.join(roleDir, entry);
        const skillFile = path.join(entryDir, "SKILL.md");
        const content = await readFileOrNull(skillFile);
        if (!content) {
          continue;
        }
        const tierRaw = parseFrontmatterField(content, "tier");
        const tier = tierRaw === "deferred" ? "deferred" : "core";
        const description = parseFrontmatterField(content, "description") || "";
        const emoji = resolveSkillEmoji(content);
        const tags = parseArrayField(content, "tags");
        skills.set(entry, {
          name: entry,
          content,
          tier,
          description,
          emoji,
          tags,
          parent: null,
          sourceDir: entryDir,
          role,
          sizeBytes: skillFileBytes(content),
        });
      }
      // Found a candidate for this role -- no need to check lower-priority paths
      if ([...skills.values()].some((s) => s.role === role)) {
        break;
      }
    }
  }

  if (skills.size === 0) {
    log.warn("skills-sync: no bundled skills found in any candidate directory");
  } else {
    const core = [...skills.values()].filter((s) => s.tier === "core" && !s.parent).length;
    const deferred = [...skills.values()].filter((s) => s.tier === "deferred" && !s.parent).length;
    const children = [...skills.values()].filter((s) => s.parent).length;
    log.info(
      `skills-sync: discovered ${skills.size} skills (${core} core, ${deferred} deferred, ${children} children)`,
    );
  }

  return skills;
}

/**
 * Generate the skill-catalogue SKILL.md that instructs agents to search for
 * skills (via the always-attached `context_search`) instead of scanning a
 * table. `skills_search` is loadable on demand for the skills-only view.
 */
function generateCatalogue(): string {
  return `---
name: skill-catalogue
description: "Find specialised skills beyond the core set. Use when your task doesn't match any listed skill, or you need capabilities like research, writing, design, admin, or specific Google Workspace services."
metadata:
  {"${FRONTMATTER_METADATA_KEY}": {"emoji": "🔍", "always": true}}
tier: core
---

# Finding Skills

## Step 1: Search installed skills

Use the \`context_search\` tool first -- it is always attached and covers skills alongside memory, flows and tools. (\`skills_search\` is the skills-only search; load it with \`tools_load\` when you want that narrower view.)

1. Describe what you need (e.g. "write a literature review", "send a Gmail", "design a frontend component")
2. The tool returns matching skill names (paths are debug breadcrumbs only)
3. Load the skill with \`skills_load\` by name -- never with the file-reading tool. \`skills_load\` resolves hidden skill-data entries and auto-attaches each skill's NOTES.md (accumulated lessons); reading the path directly silently drops both.
4. Follow the skill's instructions

Do not guess at skill names or paths. Always search first, then \`skills_load\`.

## Step 2: Search external registries

If the search returns no results, or the user specifically asks to find or install new skills, search for "skill marketplace" using \`context_search\` and read the \`skill-marketplace\` skill. It provides access to external skill registries (SkillsMP, SkillHub, ClawHub) where thousands of community skills are available for installation.
`;
}

/**
 * Write skill files to ~/.1p/skills/<name>/SKILL.md if they are
 * missing or their content has changed.
 *
 * All skills (core + deferred) are written to disk so the agent can read
 * them when pointed to by search results. Only core skills are enabled in
 * the runtime config.
 *
 * Generates a single skill-catalogue SKILL.md that instructs agents to use
 * the skills_search tool.
 */
/**
 * Write a .foldignore into a directory so Fold never indexes it.
 * Uses flag "wx" to avoid overwriting an existing file.
 */
async function ensureFoldIgnore(dir: string): Promise<void> {
  const ignorePath = path.join(dir, ".foldignore");
  try {
    await fs.writeFile(ignorePath, "*\n", { flag: "wx" });
  } catch {
    // Already exists -- fine
  }
}

/** The folder names in each install dir, one listing per dir rather than a check per skill. */
async function listInstalledSkillFolders(dirs: string[]): Promise<Map<string, Set<string>>> {
  const listed = await Promise.all(
    dirs.map(async (dir) => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        return [dir, new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name))] as const;
      } catch {
        return [dir, new Set<string>()] as const;
      }
    }),
  );
  return new Map(listed);
}

/**
 * Copy one bundled skill into place: SKILL.md when it differs, then every
 * other file that differs. `wrote` or `same` when the copy is complete
 * (`same` when nothing on disk needed changing), `failed` when it is not.
 */
async function syncOneSkill(
  skillName: string,
  skill: DiscoveredSkill,
  targetDir: string,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<"wrote" | "same" | "failed"> {
  const targetFile = path.join(targetDir, "SKILL.md");
  let wrote = false;
  const noteWrite = () => {
    wrote = true;
  };
  try {
    const existing = await readFileOrNull(targetFile);
    // Prefer the index-supplied md5 so an unchanged SKILL.md is not read from
    // the bundle; fall back to hashing in-memory content (tree-walk path).
    const wantMd5 = skill.md5 ?? (skill.content !== undefined ? md5(skill.content) : undefined);
    if (!(existing && wantMd5 && md5(existing) === wantMd5)) {
      // A write is needed -- load the source content now (lazy for the index path).
      const content =
        skill.content ?? (await readFileOrNull(skill.sourceFile ?? path.join(skill.sourceDir, "SKILL.md")));
      if (content === null || content === undefined) {
        log.warn(`skills-sync: no source content for ${skillName}, skipping`);
        return "failed";
      }
      await writeFileAtomic(targetFile, content);
      noteWrite();
      log.info(`skills-sync: ${existing ? "updated" : "created"} ${targetFile}`);
    }
    // Companion files (scripts/, references, config.json, ...).
    const complete = await syncCompanionFiles(skill.sourceDir, targetDir, log, false, noteWrite);
    return !complete ? "failed" : wrote ? "wrote" : "same";
  } catch (err) {
    log.warn(`skills-sync: failed to write ${targetFile}: ${String(err)}`);
    return "failed";
  }
}

/**
 * Remove a skill the bundle dropped, if the folder is still the copy we
 * installed: its SKILL.md is the one we wrote, or it has none left (a removal
 * that was interrupted). A folder whose SKILL.md is anything else was
 * replaced after we installed it (a forge pack, the operator), so it stays
 * and leaves the record. Custom skills are never here: they are never
 * installed, so never recorded.
 */
async function removeDroppedSkill(
  key: string,
  record: InstalledSkillRecord,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<"removed" | "kept" | "gone" | "failed"> {
  const dir = playerOneConfigHomePath(key);
  const skillMd = await readFileOrNull(path.join(dir, "SKILL.md"));
  if (skillMd === null) {
    try {
      await fs.access(dir);
    } catch {
      return "gone";
    }
  } else if (md5(skillMd) !== record.md5) {
    log.warn(`skills-sync: kept ${dir}: no longer bundled, but its SKILL.md is not the copy we installed`);
    return "kept";
  }
  try {
    await removeTreeAt(dir, playerOneConfigHomePath());
    log.info(`skills-sync: removed ${dir} (no longer bundled)`);
    return "removed";
  } catch (err) {
    log.warn(`skills-sync: failed to remove ${dir}: ${String(err)}`);
    return "failed";
  }
}

/** Generate the catalogue that points agents to the skills_search tool, when it differs. */
async function writeSkillCatalogue(
  skillsDir: string,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  const catalogueContent = generateCatalogue();
  const catalogueDir = path.join(skillsDir, SKILL_CATALOGUE);
  const catalogueFile = path.join(catalogueDir, "SKILL.md");
  const existing = await readFileOrNull(catalogueFile);
  if (existing && md5(existing) === md5(catalogueContent)) {
    return;
  }
  try {
    await writeFileAtomic(catalogueFile, catalogueContent);
    log.info("skills-sync: generated skill-catalogue (search-based)");
  } catch (err) {
    log.warn(`skills-sync: failed to write skill-catalogue: ${String(err)}`);
  }
}

async function syncSkillFiles(
  skills: Map<string, DiscoveredSkill>,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  opts: { removeDropped: boolean },
): Promise<void> {
  const skillsDir = resolvePlayerOneManagedSkillsDir();

  // Child skills go to a separate directory that Player One does NOT scan.
  const childSkillsDir = playerOneConfigHomePath("skill-data");

  // Copy only what changed (see `installed-skills-manifest.ts`). A skill is
  // left alone when the bundle's digest of its folder is the one recorded when
  // it was installed and its folder is still there; anything else is copied:
  // new, changed in any file, missing from disk, or with no usable record
  // (the first boot after this landed, or an unreadable manifest).
  //
  // The fixed work around the copies runs at once, not in a row. With nothing
  // to copy (every restart) this step is that work alone, and on a boot the
  // other steps are holding, each await in a row waits its own turn (twenty
  // in a row were 4 to 5 s of skills:prune on tenant-1a2b3c4e).
  //
  // One skill at a time: at one CPU the back half is CPU-bound, and copying
  // eight at once was measured to change nothing (the 0.3.266 work); doing
  // less is what shortens it.
  const roleDirs = ROLE_SKILL_DIRS.map(roleSkillsDestDir);
  const [manifest, onDisk] = await Promise.all([
    readInstalledSkillsManifest(),
    listInstalledSkillFolders([skillsDir, childSkillsDir, ...roleDirs]),
    // Fold ignores the synced skill directories.
    ensureFoldIgnore(skillsDir),
    ensureFoldIgnore(childSkillsDir),
    // The role-specific destination dirs exist and are Fold-ignored.
    ...roleDirs.map(async (roleDir) => {
      try {
        await fs.mkdir(roleDir, { recursive: true });
        await ensureFoldIgnore(roleDir);
      } catch {
        // non-fatal -- subsequent writes will attempt mkdir again
      }
    }),
  ]);
  const installed = new Map<string, InstalledSkillRecord>();
  const bundledKeys = new Set<string>();
  let copied = 0;
  let checked = 0;
  let unchanged = 0;
  let failed = 0;
  for (const [skillName, skill] of skills) {
    const isChild = !!skill.parent;
    // Role-tagged skills land in ~/.1p/skills-<role>/ so the runtime
    // can filter them per agent; children stay in skill-data/; everything
    // else lands in the universal skills/ dir.
    const baseDir = isChild ? childSkillsDir : skill.role ? roleSkillsDestDir(skill.role) : skillsDir;
    const key = `${path.basename(baseDir)}/${skillName}`;
    bundledKeys.add(key);
    const recorded = manifest.skills.get(key);
    if (skill.digest && recorded?.digest === skill.digest && onDisk.get(baseDir)?.has(skillName)) {
      installed.set(key, recorded);
      unchanged++;
      continue;
    }
    const outcome = await syncOneSkill(skillName, skill, path.join(baseDir, skillName), log);
    if (outcome === "failed") {
      // No record, so the next boot tries this skill again.
      failed++;
      continue;
    }
    if (outcome === "wrote") {
      copied++;
    } else {
      checked++;
    }
    if (skill.digest && skill.md5 && isInstalledSkillKey(key)) {
      installed.set(key, { digest: skill.digest, md5: skill.md5 });
    }
  }

  // Skills the bundle no longer carries: removed when the manifest says we
  // installed them and the folder still holds our copy. Only at boot; a
  // runtime refresh must never delete a folder out from under a running agent.
  let removed = 0;
  for (const [key, record] of manifest.skills) {
    if (bundledKeys.has(key)) {
      continue;
    }
    if (!opts.removeDropped) {
      installed.set(key, record);
      continue;
    }
    const outcome = await removeDroppedSkill(key, record, log);
    if (outcome === "removed") {
      removed++;
    } else if (outcome === "failed") {
      // Kept on record so the next boot tries again.
      installed.set(key, record);
    }
  }

  if (installedSkillsManifestChanged(manifest, installed)) {
    try {
      await writeInstalledSkillsManifest(installed);
    } catch (err) {
      // The next boot then compares against the last record it has, which at
      // worst copies again what this boot copied.
      log.warn(`skills-sync: could not write the installed-skills manifest: ${String(err)}`);
    }
  }
  log.info(
    `skills-sync: ${copied} skill(s) copied, ${checked} checked and already current, ${unchanged} unchanged, ${removed} removed` +
      (failed > 0 ? `, ${failed} failed` : "") +
      ` (installed-skills manifest ${manifest.state}${manifest.dropped > 0 ? `, ${manifest.dropped} record(s) unreadable` : ""})`,
  );

  await Promise.all([
    writeSkillCatalogue(skillsDir, log),
    // Clean up old per-audience catalogues
    ...RETIRED_SKILL_CATALOGUES.map((oldDir) =>
      removeTreeAt(path.join(skillsDir, oldDir), playerOneConfigHomePath()).catch(() => {}),
    ),
    // The forge skill used to ship companion files that are now retired:
    // CATALOGUE.md (template matching now goes through context_search's
    // forge_templates provider with verbose/relaxed) and ARCHITECTURE.md (dev
    // docs, folded into engram -- tenants never needed them). syncCompanionFiles
    // never deletes, so scrub the stale copies every deployed runtime still
    // carries -- otherwise main can stumble on outdated files via read_file.
    ...["CATALOGUE.md", "ARCHITECTURE.md"].map((retired) =>
      fs.rm(path.join(roleSkillsDestDir("main"), "forge", retired), { force: true }).catch(() => {}),
    ),
  ]);
}

/** The logger for a pass whose outcome is only asked, never acted on. */
const SILENT_LOG = { info: () => {}, warn: () => {} };

/**
 * Keep the platform's skill settings in 1p.json: the native prompt list
 * off, the memory-core slot off, the custom-skills directory loaded, and a
 * `skills.entries.<name>.enabled: false` for each deferred skill (and the
 * replaced `clawhub`) the config has no entry for, so they stay off the prompt
 * but remain readable from disk.
 *
 * Core skills and the catalogue get no entry: a missing entry already means
 * enabled. An entry the config has is never flipped, either way: it is the
 * operator's (`skills.update`, `config-skills`), and this ran at every boot.
 */
async function ensureSkillsEnabled(
  skills: Map<string, DiscoveredSkill>,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  signal?: AbortSignal,
): Promise<void> {
  // Read-modify-write under the shared config lock (mutateConfigFile reads the
  // FRESH file inside the critical section). This writer used to read the
  // config unlocked and persist via raw writeConfigAtomic, racing agent_create
  // and every other config writer during forge commits -- the named corruption
  // path in #88 -- and bypassing the runtime-snapshot refresh, so the running
  // runtime kept a stale view until restart. Fail-open like before: skills-sync
  // must never brick boot or a forge over a lock timeout or unreadable config.
  try {
    const outcome = await mutateConfigFile(
      (config) => {
        const res = applySkillsConfigMutations(config, skills, log);
        return res.changed ? res : SKIP_WRITE;
      },
      // Generous lock budget like every other boot writer: the boot burst's
      // serialised starved holds sum to ~18s, and the old default 5s budget
      // made this writer lose the lock on every clean boot (observed on
      // 0.3.121-123), deferring skill enablement indefinitely. With the FIFO
      // handoff a long budget just waits its turn -- no polling waste.
      {
        lockTimeoutMs: 60_000,
        label: "skills-sync",
        // Almost every boot finds nothing to enable, and saying so now takes
        // one read rather than the lock and the validated write baseline
        // (10.9 s of wall on tenant-1a2b3c4e at 0.3.264, for no change). The same
        // pure mutation, on a throwaway copy, unlogged.
        nothingToWrite: (config) => !applySkillsConfigMutations(config, skills, SILENT_LOG).changed,
        signal,
      },
    );
    if (outcome !== SKIP_WRITE) {
      log.info(`skills-sync: config updated (${outcome.enabledCount} enabled, ${outcome.deferredCount} deferred)`);
    }
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    log.warn(`skills-sync: config patch failed (non-fatal): ${String(err)}`);
  }
}

export interface SkillsConfigMutationResult {
  changed: boolean;
  enabledCount: number;
  deferredCount: number;
}

/**
 * Pure config mutation for ensureSkillsEnabled: mutates `config` in place and
 * reports whether anything changed. Extracted from the IO so it runs inside
 * mutateConfigFile's critical section and is directly unit-testable.
 */
export function applySkillsConfigMutations(
  config: Record<string, any>,
  skills: Map<string, DiscoveredSkill>,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): SkillsConfigMutationResult {
  if (!config.skills || typeof config.skills !== "object") {
    config.skills = {};
  }
  if (!config.skills.entries || typeof config.skills.entries !== "object") {
    config.skills.entries = {};
  }

  let changed = false;

  // Suppress Player One's native <available_skills> prompt injection entirely.
  // The plugin exclusively manages skill visibility via before_prompt_build
  // (force-loaded, hinted, discoverable). Without this, any user-installed or
  // bundled skill lacking `disable-model-invocation: true` leaks into the prompt.
  if (!config.skills.limits || typeof config.skills.limits !== "object") {
    config.skills.limits = {};
  }
  if (config.skills.limits.maxSkillsInPrompt !== 0) {
    config.skills.limits.maxSkillsInPrompt = 0;
    changed = true;
  }

  // Keep the memory plugin slot empty. Player One keeps memory in Engram and
  // Memory Spaces; a memory plugin's "## Memory Recall" prompt section would
  // conflict with the engram/memory.md bootstrap injection. (The built-in
  // memory-core plugin, which this once switched off, was removed on 2026-11-15.)
  if (!config.plugins || typeof config.plugins !== "object") {
    config.plugins = {};
  }
  if (!config.plugins.slots || typeof config.plugins.slots !== "object") {
    config.plugins.slots = {};
  }
  if (config.plugins.slots.memory !== "none") {
    config.plugins.slots.memory = "none";
    changed = true;
    log.info("skills-sync: emptied the memory plugin slot (Player One uses Engram)");
  }

  // Core skills + catalogue (children excluded -- the parent routes to them)
  // need no entry: a missing entry means enabled. This used to write
  // `{ enabled: true }` for each, which changed nothing but the file -- a
  // background write and a reload on every release that shipped a skill -- and
  // flipped a core skill the operator had switched off back on at every boot.
  const coreNames = [...skills.values()].filter((s) => s.tier === "core" && !s.parent).map((s) => s.name);
  const enabledCount = coreNames.length + 1;

  // Disable old per-audience catalogues if present
  for (const oldCat of RETIRED_SKILL_CATALOGUES) {
    if (config.skills.entries[oldCat]) {
      delete config.skills.entries[oldCat];
      changed = true;
    }
  }

  // Switch off bundled skills we're replacing with our own, unless the config
  // already says something about them.
  for (const bundled of ["clawhub"]) {
    if (!config.skills.entries[bundled]) {
      config.skills.entries[bundled] = { enabled: false };
      changed = true;
    }
  }

  // Register the instance custom-skills dir as an extra load source so the
  // core skill loader resolves shared custom skills too.
  if (!config.skills.load || typeof config.skills.load !== "object") {
    config.skills.load = {};
  }
  if (!Array.isArray(config.skills.load.extraDirs)) {
    config.skills.load.extraDirs = [];
  }
  const customSkillsDir = resolvePlayerOneCustomSkillsDir();
  if (!config.skills.load.extraDirs.includes(customSkillsDir)) {
    config.skills.load.extraDirs.push(customSkillsDir);
    changed = true;
  }

  // Switch off deferred top-level skills the config has never seen (keep them
  // off the prompt). An entry that exists is left alone. Children are skipped
  // entirely -- they don't need config entries.
  const deferredNames = [...skills.values()].filter((s) => s.tier === "deferred" && !s.parent).map((s) => s.name);

  for (const skillName of deferredNames) {
    if (!config.skills.entries[skillName]) {
      config.skills.entries[skillName] = { enabled: false };
      changed = true;
    }
  }

  return { changed, enabledCount, deferredCount: deferredNames.length };
}

// ---------------------------------------------------------------------------
// Snowball stemmer (multilingual)
// ---------------------------------------------------------------------------

const englishStemmer = newStemmer("english");

/** Stem a single word using the Snowball English stemmer. */
function stem(word: string): string {
  return englishStemmer.stem(word.toLowerCase());
}

/** Tokenise and stem a string: lowercase, strip non-alphanumeric, split, filter, stem. */
function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .map(stem);
}

// ---------------------------------------------------------------------------
// Search index
// ---------------------------------------------------------------------------

export interface SearchableSkill {
  name: string;
  description: string;
  emoji?: string;
  /** SKILL.md in bytes: what loading the skill whole costs before its notes.
   *  Taken from text the index route had already read, never from a stat of its own. */
  sizeBytes?: number;
  tags: string[];
  tier: "core" | "deferred";
  path: string; // absolute path to SKILL.md
  /** True if this skill was discovered from the calling agent's workspace. */
  isWorkspaceLocal?: boolean;
  /** True when the skill comes from the project skill scope: the active project or a level above it. */
  isProjectLocal?: boolean;
  projectId?: string;
  projectLibrary?: "skills" | "skill-data";
  projectVisibility?: "force" | "hint" | "search" | "routed";
  /** Role audience. `undefined` = universal, visible to all agents.
   *  Set for skills living under ~/.1p/skills-<role>/. */
  role?: AgentSkillRole;
}

/** Read searchable metadata for the project skill scope's ordinary skill libraries. */
export async function discoverProjectSkills(scope: ProjectSkillScope): Promise<SearchableSkill[]> {
  const projectSkills = await readScopeSearchableSkills(scope);
  return await Promise.all(
    projectSkills.map(async (skill) => {
      const content = await readProjectSkillFile({
        ...skill,
        filePath: "SKILL.md",
      })
        .then((value) => value.toString("utf8"))
        .catch(() => "");
      const emoji = resolveSkillEmoji(content);
      return {
        name: skill.name,
        description: parseFrontmatterField(content, "description") || "",
        tags: parseArrayField(content, "tags"),
        tier: "deferred" as const,
        path: path.join(resolveProjectSkillDirectory(skill), "SKILL.md"),
        ...(emoji ? { emoji } : {}),
        ...(content ? { sizeBytes: skillFileBytes(content) } : {}),
        isProjectLocal: true,
        projectId: skill.projectId,
        projectLibrary: skill.library,
        projectVisibility: skill.visibility,
      };
    }),
  );
}

/** Pre-stemmed index entry for fast scoring. */
interface IndexedSkill {
  skill: SearchableSkill;
  nameStems: string[];
  tagStems: string[];
  allStems: string[]; // name + description + tags, all stemmed
}

/**
 * In-memory search index, populated on startup.
 *
 * On a `Symbol.for` slot because the plugin loader compiles this module in a
 * registry of its own: the plugin's boot calls `ensureOrchestrationSkills` in
 * one graph while `skills_search`, `context_search` and the hinted-metadata
 * lookup read `getSearchIndex()` from the other. Two module-scoped arrays would
 * mean one is filled and the other stays empty forever -- every search
 * answering nothing and every hinted row rendering blank, with no error
 * anywhere.
 */
const SEARCH_INDEX_STATE_KEY = Symbol.for("player-one.agents.skills.search-index");

const indexState = resolveGlobalSingleton<{
  searchIndex: SearchableSkill[];
  indexedEntries: IndexedSkill[];
  /** What the index last read from the install's skill folders; absent until it is built (`takeInNewSkillFolders`). */
  folders?: SkillFoldersRead;
  /** The look for new folders in flight, shared by the searches that ask meanwhile. */
  takingIn?: Promise<void>;
}>(SEARCH_INDEX_STATE_KEY, () => ({ searchIndex: [], indexedEntries: [] }));

/** The two skill folders' times as they were just before they were read, and the retired names that read left out. */
type SkillFoldersRead = {
  managedMtimeMs: number | null;
  customMtimeMs: number | null;
  retired: string[];
};

/** Build pre-stemmed index entries from the raw search index. */
function rebuildStemIndex(): void {
  indexState.indexedEntries = indexState.searchIndex.map((skill) => {
    const nameStems = tokenise(skill.name);
    const tagStems = skill.tags.flatMap(tokenise);
    const descStems = tokenise(skill.description);
    return {
      skill,
      nameStems,
      tagStems,
      allStems: [...nameStems, ...descStems, ...tagStems],
    };
  });
}

/** Build the search index from discovered skills. */
function buildSearchIndex(skills: Map<string, DiscoveredSkill>): void {
  const skillsDir = resolvePlayerOneManagedSkillsDir();
  const childSkillsDir = playerOneConfigHomePath("skill-data");

  indexState.searchIndex = [];
  for (const [, skill] of skills) {
    // Exclude child skills (parent routers handle those) and catalogues
    if (skill.parent) {
      continue;
    }
    if (skill.name === "skill-catalogue" || skill.name.startsWith("skill-catalogue-")) {
      continue;
    }

    // Role-tagged skills point at ~/.1p/skills-<role>/; universal
    // skills point at ~/.1p/skills/. Children stay in skill-data.
    const baseDir = skill.parent ? childSkillsDir : skill.role ? roleSkillsDestDir(skill.role) : skillsDir;
    indexState.searchIndex.push({
      name: skill.name,
      description: skill.description,
      emoji: skill.emoji,
      tags: skill.tags,
      tier: skill.tier,
      path: path.join(baseDir, skill.name, "SKILL.md"),
      role: skill.role,
      sizeBytes: skill.sizeBytes,
    });
  }
  rebuildStemIndex();
}

/**
 * Scan the instance custom-skills dir (`~/.1p/custom-skills/<name>/SKILL.md`)
 * and merge entries into the search index. Custom skills OVERRIDE bundled skills
 * of the same name (precedence: workspace-local > custom > bundled; the
 * workspace-local override happens per-search in `searchSkills`). The dir is
 * created if missing so operators/agents have somewhere to write shared skills.
 *
 * Cached: the parsed metadata is persisted to `<stateDir>/migrations/
 * custom-skills-cache.json` keyed by a signature of every entry's name + SKILL.md
 * mtime. On a warm boot (custom-skills unchanged) this does N `stat`s + one JSON
 * read instead of N file reads + N frontmatter parses. An add/remove/in-place
 * edit changes the signature and triggers a re-parse (so `skills_refresh` still
 * picks up runtime installs). Returns the count merged; caller rebuilds the stem.
 */
/**
 * Bumped whenever the metadata a custom-skill row carries is read differently.
 * `2`: the emoji comes from the runtime's own front-matter reader (#697).
 * `3`: a row carries the judge-facing summary and the file's size.
 * `4`: the summary is retired; the description is the one text (2026-11-08).
 */
const CUSTOM_SKILL_ROW_READER = 4;

async function mergeCustomSkillsIntoIndex(): Promise<number> {
  const dir = resolvePlayerOneCustomSkillsDir();
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
  let dirents: { name: string; isDirectory: () => boolean }[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const names = dirents
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .toSorted();

  // Signature over the reader that produced the rows, then each entry's name +
  // SKILL.md mtime. The reader belongs in it because the files do not change
  // when we change what we read out of them: without it, a deploy that fixes a
  // reader serves the old rows back out of the cache for as long as nobody
  // edits a skill (#697 left every custom skill's emoji behind that way).
  //
  // Every stat at once, in name order. One after another, the 152 folders of
  // tenant-1a2b3c4e's custom-skills were 152 awaits in a row, each waiting its turn
  // on a boot the other steps were holding: with the orphan merge below, 11 s
  // of the 0.3.269 upgrade boot's 16 s skills-sync, which copied nothing. The
  // cache is read beside them.
  const cachePath = playerOneStatePath("migrations", "custom-skills-cache.json");
  const [mtimes, cachedRaw] = await Promise.all([
    Promise.all(
      names.map(async (name) => {
        try {
          return (await fs.stat(path.join(dir, name, "SKILL.md"))).mtimeMs;
        } catch {
          return null; // no SKILL.md -- not a skill dir
        }
      }),
    ),
    readFileOrNull(cachePath),
  ]);
  const sigParts: string[] = [`reader:${CUSTOM_SKILL_ROW_READER}`];
  names.forEach((name, i) => {
    if (mtimes[i] !== null) {
      sigParts.push(`${name}:${mtimes[i]}`);
    }
  });
  const sig = md5(sigParts.join("|"));

  const pushEntry = (e: SearchableSkill): void => {
    const existing = indexState.searchIndex.findIndex((s) => s.name === e.name && !s.role);
    if (existing >= 0) {
      indexState.searchIndex[existing] = e;
    } else {
      indexState.searchIndex.push(e);
    }
  };

  // Fast path: a valid cache means one JSON parse instead of N frontmatter parses.
  try {
    const cached = JSON.parse(cachedRaw ?? "") as { sig: string; skills: SearchableSkill[] };
    if (cached.sig === sig && Array.isArray(cached.skills)) {
      for (const e of cached.skills) {
        pushEntry(e);
      }
      return cached.skills.length;
    }
  } catch {
    /* no/stale/corrupt cache -- re-parse */
  }

  // Re-parse and refresh the cache. The reads at once too; the rows are pushed
  // in name order, as before.
  const parsed: SearchableSkill[] = [];
  const contents = await Promise.all(names.map((name) => readFileOrNull(path.join(dir, name, "SKILL.md"))));
  for (const [i, name] of names.entries()) {
    const content = contents[i];
    if (!content) {
      continue;
    }
    const skillName = parseFrontmatterField(content, "name") || name;
    const entry: SearchableSkill = {
      name: skillName,
      description: parseFrontmatterField(content, "description") || "",
      emoji: resolveSkillEmoji(content),
      tags: parseArrayField(content, "tags"),
      tier: parseFrontmatterField(content, "tier") === "deferred" ? "deferred" : "core",
      path: path.join(dir, name, "SKILL.md"),
      sizeBytes: skillFileBytes(content),
    };
    parsed.push(entry);
    pushEntry(entry);
  }
  await writeFileAtomic(cachePath, JSON.stringify({ sig, skills: parsed })).catch(() => {});
  return parsed.length;
}

/**
 * Merge the install's operator extension skills into the search index, last,
 * so an operator skill replaces any universal skill of the same name
 * (private-repo/1p/plans/install-extensions/). Read in place from the root-owned packages,
 * which change only with a gateway restart, so there is no cache to keep.
 * Only a package's `skills/` is searchable; its `skill-data/` children stay
 * load-only, as the shipped children do.
 */
async function mergeOperatorSkillsIntoIndex(): Promise<number> {
  let merged = 0;
  for (const root of operatorSearchableSkillRoots(getOperatorExtensions().packages)) {
    let names: string[];
    try {
      names = (await fs.readdir(root, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .toSorted();
    } catch {
      continue;
    }
    const contents = await Promise.all(names.map((name) => readFileOrNull(path.join(root, name, "SKILL.md"))));
    for (const [i, name] of names.entries()) {
      const content = contents[i];
      if (!content) {
        continue;
      }
      const entry: SearchableSkill = {
        name: parseFrontmatterField(content, "name") || name,
        description: parseFrontmatterField(content, "description") || "",
        emoji: resolveSkillEmoji(content),
        tags: parseArrayField(content, "tags"),
        tier: parseFrontmatterField(content, "tier") === "deferred" ? "deferred" : "core",
        path: path.join(root, name, "SKILL.md"),
        sizeBytes: skillFileBytes(content),
      };
      const existing = indexState.searchIndex.findIndex((s) => s.name === entry.name && !s.role);
      if (existing >= 0) {
        indexState.searchIndex[existing] = entry;
      } else {
        indexState.searchIndex.push(entry);
      }
      merged += 1;
    }
  }
  return merged;
}

/**
 * Scan `~/.1p/skills/` for NON-bundled skill folders and merge them into
 * the search index. These are forge-installed pack skills (`agent-management.ts`
 * copies a pack's skills here so they are visible) and operator/agent skills
 * written here before `custom-skills/` existed. The discovery fast-path only
 * loads bundled skills from the build-time index, so without this they would sit
 * on disk yet be invisible to `skills_search` (a regression from the tree-walk
 * discovery that used to scan this dir). Skips names we already hold (bundled),
 * the retired/ban list, and the generated catalogue. Custom-skills are merged
 * AFTER this so a custom skill still overrides a same-named orphan. Returns the
 * count merged; the caller rebuilds the stem index.
 */
async function mergeOrphanMainSkillsIntoIndex(retired: string[]): Promise<number> {
  const dir = resolvePlayerOneManagedSkillsDir();
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return 0;
  }
  const known = new Set(indexState.searchIndex.filter((s) => !s.role).map((s) => s.name));
  const skip = new Set([...retired, ...LEGACY_OURS]);
  // The folders worth reading, then every read at once (see the stats in
  // `mergeCustomSkillsIntoIndex`). The rows are taken in directory order, as
  // before, so the first folder to claim a name still wins it.
  const candidates = entries.filter(
    (entry) =>
      !known.has(entry) && !skip.has(entry) && entry !== "skill-catalogue" && !entry.startsWith("skill-catalogue-"),
  );
  const contents = await Promise.all(candidates.map((entry) => readFileOrNull(path.join(dir, entry, "SKILL.md"))));
  // Asked again after the reads: a refresh and a search's own look can run at once, and each skill gets one row.
  for (const skill of indexState.searchIndex) {
    if (!skill.role) {
      known.add(skill.name);
    }
  }
  let merged = 0;
  for (const [i, entry] of candidates.entries()) {
    const content = contents[i];
    // `known` grows as rows are taken: a folder named for a skill an earlier
    // folder claimed through its front matter is still skipped.
    if (!content || known.has(entry)) {
      continue;
    }
    const name = parseFrontmatterField(content, "name") || entry;
    if (known.has(name)) {
      continue;
    }
    const description = parseFrontmatterField(content, "description") || "";
    const emoji = resolveSkillEmoji(content);
    const tags = parseArrayField(content, "tags");
    const tier = parseFrontmatterField(content, "tier") === "deferred" ? ("deferred" as const) : ("core" as const);
    indexState.searchIndex.push({
      name,
      description,
      emoji,
      tags,
      tier,
      path: path.join(dir, entry, "SKILL.md"),
      sizeBytes: skillFileBytes(content),
    });
    known.add(name);
    merged++;
  }
  return merged;
}

/** Merge the skills no build index lists, in the order that lets each kind override the one before it. */
async function mergeInstalledSkillsIntoIndex(
  retired: string[],
): Promise<{ orphans: number; customs: number; operators: number }> {
  // The times first: a folder that lands during the reads is then new to the next search, never missed.
  const [managedMtimeMs, customMtimeMs] = await skillFolderTimes();
  const orphans = await mergeOrphanMainSkillsIntoIndex(retired);
  const customs = await mergeCustomSkillsIntoIndex();
  const operators = await mergeOperatorSkillsIntoIndex();
  if (orphans > 0 || customs > 0 || operators > 0) {
    rebuildStemIndex();
  }
  indexState.folders = { managedMtimeMs, customMtimeMs, retired };
  return { orphans, customs, operators };
}

async function skillFolderTimes(): Promise<[number | null, number | null]> {
  return await Promise.all([
    mtimeMsOrNull(resolvePlayerOneManagedSkillsDir()),
    mtimeMsOrNull(resolvePlayerOneCustomSkillsDir()),
  ]);
}

/**
 * How long after a folder's last change a search still looks into it. A copy makes the skill's folder first and
 * writes its SKILL.md after, which no longer changes the parent's time.
 */
const SKILL_FOLDER_SETTLE_MS = 30_000;

/**
 * Take a skill copied into the install's folders since the index was built into it, so a search finds what a load
 * already does, with no restart or refresh. Two stats when nothing changed. It only adds or replaces rows: a removed
 * skill leaves the index with the next refresh, as before.
 */
async function takeInNewSkillFolders(): Promise<void> {
  const seen = indexState.folders;
  if (!seen) {
    return; // Not built yet: the boot's own build reads the folders.
  }
  const [managed, custom] = await skillFolderTimes();
  const settling = [managed, custom].some((at) => at !== null && Date.now() - at < SKILL_FOLDER_SETTLE_MS);
  if (!settling && managed === seen.managedMtimeMs && custom === seen.customMtimeMs) {
    return;
  }
  indexState.takingIn ??= mergeInstalledSkillsIntoIndex(seen.retired)
    .then(() => undefined)
    .finally(() => {
      indexState.takingIn = undefined;
    });
  await indexState.takingIn;
}

/**
 * Walk an agent's workspace for SKILL.md files at depth 1-2 (e.g.
 * skills/foo/SKILL.md or foo/SKILL.md).
 *
 * Siblings are read TOGETHER. The walk's cost on a loaded host is not the size
 * of the tree, it is the number of awaits: each one hands the process back to
 * the event loop, and on a tenant serving turns that trip costs tens of
 * milliseconds rather than a tenth of one. Read one directory after another
 * and a 135-directory workspace pays 135 of those trips; read each level at
 * once and it pays one per level (#678).
 *
 * `Promise.all` keeps the order of the array it is given, so the flattened
 * result is still the depth-first order the sequential walk produced, and
 * first-one-wins deduplication picks the same entry it picked before.
 */
async function scanWorkspaceSkills(workspaceDir: string): Promise<SearchableSkill[]> {
  async function scanDir(dir: string, depth: number): Promise<SearchableSkill[]> {
    if (depth > 2) {
      return [];
    }
    let entries: { name: string; isDirectory: () => boolean }[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const nested = await Promise.all(
      entries.map(async (entry): Promise<SearchableSkill[]> => {
        if (entry.name.startsWith(".")) {
          return [];
        }
        const fullPath = path.join(dir, entry.name);
        if (entry.name === "SKILL.md" && depth > 0) {
          const content = await readFileOrNull(fullPath);
          if (!content) {
            return [];
          }
          return [
            {
              name: parseFrontmatterField(content, "name") || path.basename(dir),
              description: parseFrontmatterField(content, "description") || "",
              emoji: resolveSkillEmoji(content),
              tags: parseArrayField(content, "tags"),
              tier: parseFrontmatterField(content, "tier") === "deferred" ? "deferred" : "core",
              path: fullPath,
              sizeBytes: skillFileBytes(content),
              isWorkspaceLocal: true,
            },
          ];
        }
        if (entry.isDirectory()) {
          return await scanDir(fullPath, depth + 1);
        }
        return [];
      }),
    );

    return nested.flat();
  }

  // Workspace-local skills OVERRIDE globals with the same name. We dedup
  // against other workspace-local entries only -- collisions with the
  // global index are resolved in searchSkills() by dropping the global
  // entry when a workspace-local one wins.
  const seenLocal = new Set<string>();
  const results: SearchableSkill[] = [];
  for (const skill of await scanDir(workspaceDir, 0)) {
    if (seenLocal.has(skill.name)) {
      continue;
    } // duplicate workspace-local entry
    seenLocal.add(skill.name);
    results.push(skill);
  }
  return results;
}

type WorkspaceScanCacheEntry = {
  skills: SearchableSkill[];
  rootMtimeMs: number;
  skillsDirMtimeMs: number | null;
  expiresAt: number;
};

/**
 * Per-workspace memo of the workspace-local skill scan.
 *
 * `searchSkills` runs on every `context_search` and every `skills_search`, and
 * it used to re-walk the caller's whole workspace each time. On tenant-1a2b3c4e
 * that made the `skills` strand miss its 2000 ms budget on every call while
 * every other in-process strand answered in under 600 ms; the same walk over a
 * BIGGER workspace on an idle host costs 48 ms. The scan is not expensive, the
 * repetition is (#678).
 *
 * The prompt-build path reached the same conclusion for the same function --
 * `discoverWorkspaceSkillsCached` in visibility.ts -- so this is the same gate:
 * a stat of the workspace root and of `<workspace>/skills`, which is where a
 * forge install or an operator writes one. A TTL sits behind the gate because a
 * SKILL.md added inside an existing sub-directory changes neither of those
 * mtimes, and a search that never notices a new skill is worse than one that
 * notices it late.
 *
 * On a `Symbol.for` slot for the reason the search index is: the plugin loader
 * compiles this module in a registry of its own, and two module-scoped Maps
 * would mean each graph pays its own first walk of every workspace.
 */
const WORKSPACE_SCAN_CACHE_KEY = Symbol.for("player-one.agents.skills.workspace-scan-cache");
const WORKSPACE_SCAN_TTL_MS = 30_000;

const workspaceScanCache = resolveGlobalSingleton(
  WORKSPACE_SCAN_CACHE_KEY,
  () => new Map<string, WorkspaceScanCacheEntry>(),
);

/**
 * The walks still running, by workspace and the two times they were started
 * for. The angles of one search, and searches at the same moment, share one
 * walk instead of each reading the whole workspace.
 */
const workspaceScansInFlight = resolveGlobalSingleton(
  Symbol.for("player-one.agents.skills.workspace-scans-in-flight"),
  () => new Map<string, Promise<SearchableSkill[]>>(),
);

function scanWorkspaceSkillsOnce(workspaceDir: string, times: string): Promise<SearchableSkill[]> {
  const key = `${times}:${workspaceDir}`;
  const running = workspaceScansInFlight.get(key);
  if (running) {
    return running;
  }
  const scan = scanWorkspaceSkills(workspaceDir).finally(() => {
    if (workspaceScansInFlight.get(key) === scan) {
      workspaceScansInFlight.delete(key);
    }
  });
  workspaceScansInFlight.set(key, scan);
  return scan;
}

/** Drop the workspace scan memo: a runtime skills refresh, and tests. */
export function clearWorkspaceSkillScanCache(): void {
  workspaceScanCache.clear();
  workspaceScansInFlight.clear();
}

async function mtimeMsOrNull(target: string): Promise<number | null> {
  try {
    return (await fs.stat(target)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Discover SKILL.md files in an agent's workspace directory, memoised per
 * workspace. Two stats instead of a walk on the common path; see
 * `workspaceScanCache` for what invalidates it.
 */
export async function discoverWorkspaceSkills(workspaceDir: string): Promise<SearchableSkill[]> {
  const [rootMtimeMs, skillsDirMtimeMs] = await Promise.all([
    mtimeMsOrNull(workspaceDir),
    mtimeMsOrNull(path.join(workspaceDir, "skills")),
  ]);
  // No workspace on disk: the walk would return nothing, and caching that would
  // only hide the directory appearing.
  if (rootMtimeMs === null) {
    return [];
  }

  const cached = workspaceScanCache.get(workspaceDir);
  if (
    cached &&
    cached.rootMtimeMs === rootMtimeMs &&
    cached.skillsDirMtimeMs === skillsDirMtimeMs &&
    Date.now() < cached.expiresAt
  ) {
    return cached.skills;
  }

  const skills = await scanWorkspaceSkillsOnce(workspaceDir, `${rootMtimeMs}:${skillsDirMtimeMs}`);
  workspaceScanCache.set(workspaceDir, {
    skills,
    rootMtimeMs,
    skillsDirMtimeMs,
    expiresAt: Date.now() + WORKSPACE_SCAN_TTL_MS,
  });
  return skills;
}

/**
 * Score an indexed skill against stemmed query words.
 * Returns 0 if no match, higher is better.
 */
function scoreSkill(entry: IndexedSkill, queryStemmed: string[]): number {
  if (queryStemmed.length === 0) {
    return 0;
  }

  let score = 0;
  for (const qStem of queryStemmed) {
    // Exact stem match in the combined text
    const inAll = entry.allStems.includes(qStem);
    // Prefix match: query stem is a prefix of an index stem, or vice versa
    const prefixMatch =
      !inAll &&
      entry.allStems.some((s) => (s.startsWith(qStem) && qStem.length >= 3) || (qStem.startsWith(s) && s.length >= 3));

    if (inAll || prefixMatch) {
      score += inAll ? 1 : 0.5; // partial credit for prefix matches
      // Bonus for name match (strongest signal)
      if (
        entry.nameStems.includes(qStem) ||
        entry.nameStems.some(
          (s) => (s.startsWith(qStem) && qStem.length >= 3) || (qStem.startsWith(s) && s.length >= 3),
        )
      ) {
        score += 2;
      }
      // Bonus for tag match
      if (
        entry.tagStems.includes(qStem) ||
        entry.tagStems.some((s) => (s.startsWith(qStem) && qStem.length >= 3) || (qStem.startsWith(s) && s.length >= 3))
      ) {
        score += 1;
      }
    }
  }

  // Normalise by query length so longer queries don't inflate scores
  return score / queryStemmed.length;
}

/**
 * Search the skill index. Returns top matches sorted by relevance.
 *
 * If `workspaceDir` is provided, also scans that directory for SKILL.md
 * files and includes any workspace-local skills in the results -- those
 * override globals with the same name.
 *
 * If `agentRole` is provided, role-tagged skills are filtered so an agent
 * only sees skills targeted at their role (plus universal skills). Without
 * a role, role-tagged skills are hidden from search results (safe default
 * -- prevents leakage if the caller doesn't know the agent).
 *
 * If `prefixHeld` is provided, the skills in it are left out: they are what
 * the calling agent's prompt prefix already holds (its force-loaded set,
 * `prefix-held.ts`), so a row for one only spends tokens on what the agent
 * has. Everything the prefix does not hold is searchable, whatever its name.
 */
export async function searchSkills(
  query: string,
  limit: number = 8,
  workspaceDir?: string,
  agentRole?: AgentSkillRole,
  hintedSkills?: Set<string>,
  context?: SkillResolutionContext,
  prefixHeld?: ReadonlySet<string>,
): Promise<SearchableSkill[]> {
  const queryStemmed = tokenise(query);
  const entries = await searchableEntries(workspaceDir, agentRole, context, prefixHeld);
  if (queryStemmed.length === 0) {
    // No useful query -- return all deferred skills sorted by name
    return entries
      .map((e) => e.skill)
      .filter((s) => s.tier === "deferred")
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .slice(0, limit);
  }

  const scored = entries
    .map((entry) => {
      let score = scoreSkill(entry, queryStemmed);
      // Small boost for workspace-local skills (more likely relevant)
      if (entry.skill.isWorkspaceLocal) {
        score *= 1.15;
      }
      // A project skill (the active project's or a level above it) should
      // win a near tie over every lower-precedence catalogue.
      if (entry.skill.isProjectLocal) {
        score *= 1.25;
      }
      // Nudge for skills the agent already has as hints. Deliberately
      // smaller than the workspace boost: hints are already in the prompt,
      // so we just want near-tie matches to surface the agent's own toolkit
      // first, not to leapfrog genuinely better non-hinted matches.
      if (hintedSkills && hintedSkills.has(entry.skill.name)) {
        score *= 1.1;
      }
      return { skill: entry.skill, score };
    })
    .filter((r) => r.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit);

  return scored.map((r) => r.skill);
}

/**
 * Every skill this caller may see, whatever its tier, by name: the whole
 * catalogue the hydrated search's judge reads, so no keyword miss can hide a
 * skill (private-repo/1p/plans/hydrated-context-search/). The same
 * precedence and the same exclusions as `searchSkills`.
 */
export async function listSearchableSkills(
  workspaceDir?: string,
  agentRole?: AgentSkillRole,
  context?: SkillResolutionContext,
  prefixHeld?: ReadonlySet<string>,
): Promise<SearchableSkill[]> {
  const entries = await searchableEntries(workspaceDir, agentRole, context, prefixHeld);
  return entries.map((e) => e.skill).toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * The entries a caller may search: the role-aware subset of the global index,
 * with the workspace's skills over it, the project's over those, and what the
 * caller's prefix already holds left out.
 */
async function searchableEntries(
  workspaceDir?: string,
  agentRole?: AgentSkillRole,
  context?: SkillResolutionContext,
  prefixHeld?: ReadonlySet<string>,
): Promise<IndexedSkill[]> {
  // A look that fails costs only the new folders, never the search.
  await takeInNewSkillFolders().catch(() => undefined);

  // Filter the role-aware subset of the global index: universal skills
  // (role === undefined) plus role-tagged skills matching the caller.
  const roleFiltered = indexState.indexedEntries.filter((e) => !e.skill.role || e.skill.role === agentRole);

  // Merge workspace-local skills if a workspace was provided. Workspace-
  // local skills OVERRIDE globals with the same name (for both load and
  // search), so we drop any global entries colliding with workspace names.
  let entries = roleFiltered;
  if (workspaceDir) {
    try {
      const wsSkills = await discoverWorkspaceSkills(workspaceDir);
      if (wsSkills.length > 0) {
        const wsNames = new Set(wsSkills.map((s) => s.name));
        const shadowedGlobals = roleFiltered.filter((e) => !wsNames.has(e.skill.name));
        const wsEntries: IndexedSkill[] = wsSkills.map((skill) => {
          const nameStems = tokenise(skill.name);
          const tagStems = skill.tags.flatMap(tokenise);
          const descStems = tokenise(skill.description);
          return { skill, nameStems, tagStems, allStems: [...nameStems, ...descStems, ...tagStems] };
        });
        entries = [...shadowedGlobals, ...wsEntries];
      }
    } catch {
      // Workspace scan failed -- proceed with the role-filtered global index only
    }
  }

  // Project skills have the highest precedence. They stay out of the
  // process-global index so one project's catalogue can never leak into a
  // different project or a sandbox/passthrough context. Search is an explicit
  // operation, so read only the project skill scope's small SKILL.md manifests
  // to match their descriptions and tags as well as their names.
  if (context) {
    const projectSkills = await discoverProjectSkills(projectSkillScope(context));
    if (projectSkills.length > 0) {
      const projectNames = new Set(projectSkills.map((skill) => skill.name));
      const lowerEntries = entries.filter((entry) => !projectNames.has(entry.skill.name));
      const projectEntries: IndexedSkill[] = projectSkills.map((skill) => {
        const nameStems = tokenise(skill.name);
        const tagStems = skill.tags.flatMap(tokenise);
        const descriptionStems = tokenise(skill.description);
        return {
          skill,
          nameStems,
          tagStems,
          allStems: [...nameStems, ...descriptionStems, ...tagStems],
        };
      });
      entries = [...lowerEntries, ...projectEntries];
    }
  }

  // What the agent's prefix holds is already in every turn (visibility.ts
  // builds each force-loaded skill into it), so a search that lists one only
  // spends tokens on what the agent already has (operator ruling 2026-09-16,
  // which named the nano-* skills; the set replaced the name, because a role
  // that does not force-load a nano-* skill should still find it).
  if (prefixHeld && prefixHeld.size > 0) {
    entries = entries.filter((entry) => !prefixHeld.has(entry.skill.name));
  }
  return entries;
}

/** Drop the index. For tests: it is process-global, so cases leak into each
 *  other without this and a later case can pass on an earlier one's state. */
export function resetSearchIndexForTest(): void {
  indexState.searchIndex = [];
  indexState.indexedEntries = [];
  indexState.folders = undefined;
  indexState.takingIn = undefined;
}

/**
 * Get the full search index (for the UI skills.search RPC).
 */
export function getSearchIndex(): SearchableSkill[] {
  return indexState.searchIndex;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Main entry point -- call from plugin register().
 */
export async function ensureOrchestrationSkills(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  bundledRoots: BundledRoots,
  // The gateway's close (`gateway/boot-jobs.ts`): honoured between the steps
  // below, never inside one, so a stopped sync leaves each step whole.
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  const { signal } = opts;
  // Load the build-time bundled index once. It drives the discovery fast-path
  // (no tree walk) AND is the authoritative set for the stale-folder prune.
  const loaded = await bootTime("skills:load-index", () => loadBundledSkillIndex(bundledRoots));
  signal?.throwIfAborted();
  if (loaded) {
    // Prune BEFORE discovery so a removed stale top-level shadow (e.g. an old
    // `skill-learning`) lets its child resolve correctly afterwards.
    await bootTime("skills:prune", () => pruneStaleSkills(loaded.index, log));
  } else {
    log.warn("skills-sync: no skills-index.json found -- using live tree walk, prune skipped");
  }
  signal?.throwIfAborted();
  const skills = await bootTime("skills:discover", () => discoverSkills(log, bundledRoots, loaded));
  signal?.throwIfAborted();

  // Every boot: with the installed-skills manifest an unchanged bundle costs
  // one small read and a listing per install dir, and an upgrade copies only
  // the skills whose folders changed (`installed-skills-manifest.ts`). This
  // replaced a single hash over every SKILL.md, which re-read all ~430 skills
  // on any change and missed a change to a skill's other files entirely.
  await bootTime("skills:sync-files", () => syncSkillFiles(skills, log, { removeDropped: true }));
  signal?.throwIfAborted();
  await bootTime("skills:ensure-enabled", () => ensureSkillsEnabled(skills, log, signal));
  bootTimeSync("skills:build-index", () => buildSearchIndex(skills));
  // Re-index non-bundled skills that live in ~/.1p/skills (forge packs +
  // pre-custom-skills operator skills) so they stay searchable under the index
  // fast-path. Then merge custom-skills LAST so a custom skill overrides a
  // same-named orphan. Its own span: untimed, this tail was 11 of skills-sync's
  // 16 s on tenant-1a2b3c4e at 0.3.269 and read as the file sync's.
  const retiredNames = loaded?.index.retired?.length ? loaded.index.retired : RETIRED_UNIVERSAL_SKILLS;
  const { orphans: orphanCount, customs: customCount } = await bootTime("skills:index-merge", () =>
    mergeInstalledSkillsIntoIndex(retiredNames),
  );
  if (orphanCount > 0) {
    log.info(`skills-sync: indexed ${orphanCount} non-bundled skill(s) from ~/.1p/skills`);
  }
  if (customCount > 0) {
    log.info(`skills-sync: merged ${customCount} custom skill(s) from ${resolvePlayerOneCustomSkillsDir()}`);
  }
  log.info(`skills-sync: search index built with ${indexState.searchIndex.length} skills`);
}

/**
 * Re-discover skills and rebuild the search index. Call after installing or
 * removing skills at runtime so the agent's skills_search tool picks up
 * the changes without a runtime restart.
 */
export async function refreshSkillIndex(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  bundledRoots: BundledRoots,
): Promise<{ count: number }> {
  // Use the index fast-path for discovery, but do NOT prune on a runtime refresh
  // (prune is a boot-only cleanup; a refresh fires after installs and must never
  // delete folders out from under a running agent).
  const loaded = await loadBundledSkillIndex(bundledRoots);
  const skills = await discoverSkills(log, bundledRoots, loaded);
  // A refresh is the "pick up what was just installed" path, so the memo of
  // every workspace's own skills goes with the index it feeds.
  clearWorkspaceSkillScanCache();
  await syncSkillFiles(skills, log, { removeDropped: false });
  await ensureSkillsEnabled(skills, log);
  buildSearchIndex(skills);
  const retiredNames = loaded?.index.retired?.length ? loaded.index.retired : RETIRED_UNIVERSAL_SKILLS;
  await mergeInstalledSkillsIntoIndex(retiredNames);
  // The OLD loader's per-root memo goes too, which the listing, the per-run
  // skill entries and the env overrides all read (#751). This rebuilt the
  // search index only, so `skills_refresh` could report N skills indexed while
  // `skills.status` kept serving the list it had cached, and the operator saw
  // the count move and the page not. Last, after the tree has settled, so a
  // read racing the sync cannot re-cache a half-written state. The epoch owns
  // that invalidation: `refresh.ts`'s snapshot bump calls the same function for
  // a global bump, and the catalogue wiring calls it directly the same way.
  bumpSkillsInvalidationEpoch();
  log.info(`skills-sync: index refreshed with ${indexState.searchIndex.length} skills`);
  return { count: indexState.searchIndex.length };
}
