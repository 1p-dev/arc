#!/usr/bin/env node
import * as crypto from "crypto";
/**
 * Pre-build the bundled-skill index at `runtime/assets/skills-index.json`.
 *
 * Our bundled skills are static between releases, yet boot used to walk the
 * whole tree (the bundled `skills/`, `skill-data/`, `skills-agent/<role>/` asset trees)
 * and frontmatter-parse every SKILL.md on every run. This emits the metadata
 * once at build time so the runtime (`skills-sync.ts discoverSkills`) can read a
 * single JSON file instead of re-parsing ~270 files. It also gives the prune
 * pass (`syncSkillFiles`) an authoritative "what the plugin bundles" set that is
 * immune to a momentarily-incomplete live scan.
 *
 * Each entry carries an md5 of its SKILL.md so the sync can skip reading source
 * content on a warm boot (target md5 == index md5 -> no work), and a digest of
 * the whole skill folder (every file, see src/agents/skills/skill-digest.ts)
 * that the boot compares with what it installed, so an upgrade copies only the
 * skills that changed, a change to any of their files included.
 *
 * Usage:  node --import tsx runtime/scripts/build-skills-index.mjs
 * A step of the runtime build chains (`pnpm build` / `pnpm build:docker`),
 * which run it the same way. It reads a skill's emoji through the runtime's
 * own reader, so `tsx` is what lets it import one: the index and the runtime
 * answering that question separately is what #697 was.
 *
 * Workspace skills and the instance custom-skills dir are NOT indexed here --
 * they are dynamic and stay live-scanned at runtime. This index is bundled-only.
 *
 * It is also the check on the bundled skills' front matter: a description past
 * the judge's limit, or a `metadata.player-one.summary` (the retired second
 * text, see src/agents/skills/skill-search-facts.ts), fails the build with the
 * skill named, and no index is written.
 */
import * as fs from "fs/promises";
import * as path from "path";
import { fileURLToPath } from "url";
import { resolveSkillEmoji } from "../src/agents/skills/frontmatter.js";
import { linkErrors, readSkillLinks } from "../src/agents/skills/pairings/links.js";
import { digestSkillDirectory } from "../src/agents/skills/skill-digest.js";
import { bundledSkillFrontMatterErrors, skillFileBytes } from "../src/agents/skills/skill-search-facts.js";
import { isDiscoveryTool } from "../src/agents/tools/registry/discovery-tools.js";
import { TOOL_SUMMARIES } from "../src/agents/tools/registry/tool-summaries.js";

// A runtime build step since ruling R4: the skill content ships as runtime
// assets, and the index is written beside it so every layout reads
// `<package root>/assets/skills-index.json`.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contentRoot = path.resolve(__dirname, "..", "assets");
const outputPath = path.join(contentRoot, "skills-index.json");

// Mirror of ROLE_SKILL_DIRS in src/skills-sync.ts. Keep in sync.
const ROLES = ["main", "worker", "coordinator", "sandbox"];

// Retired universal skills -- names the plugin USED to bundle in
// ~/.1p/skills/ and has since renamed or moved (mostly to children).
// The boot prune removes ONLY these exact names from the mixed universal dir
// (which also holds forge packs + operator-authored skills), so it is the one
// place to maintain when you rename/move one of OUR bundled universal skills.
// Emitted into skills-index.json; the runtime reads it from there.
const RETIRED_UNIVERSAL = [
  "task-worker", // -> merged into job-worker (worker-contract consolidation, 2026-06-23)
  "universal-skills-manager", // -> skill-marketplace (child)
  "refactor-skill", // -> skill-refactor (child)
  "skill-learning", // -> moved to child; stale top-level shadows it
  "west-first-principles", // -> skill-first-principles (child)
  "skill-create", // -> merged into skill-learning/CREATING.md
  "agent-core", // -> split into the nano-* skills (commit d405648b)
  "who-am-i", // -> moved to child of models-providers router
  "sandboxed-agent", // -> agent-sandboxed, moved universal -> main role (2026-08-18)
  "agent-sharing", // -> sharing, which also covers shares of files (private-repo/1p/plans/shared-documents/, 2026-10-26)
  "sandbox-tune", // -> agent-tune-sandboxed, moved universal -> main role (2026-08-18)
  "sandboxed-agent-explain", // -> agent-sandboxed-explain, moved child -> universal (2026-08-18)
  "manage-sandbox-tools", // -> agent-tools-sandboxed, moved universal -> main role (2026-08-19)
  // A pre-role-split UNIVERSAL copy of create-agent (April) survived on
  // instances: RETIRED_ROLE only prunes the role dir, so the shadow in
  // ~/.1p/skills stayed loadable and agents could read a months-stale
  // router instead of agent-router. Retired on both lists.
  "create-agent", // -> agent-router (2026-08-18)
  "fold-search", // -> fold-api router + fold-api-* / fold-tools children
  "fold-manage", // -> fold-api router + fold-tools child
  "nano-handoff", // -> nano-delegate (handoff removal, 2026-06-29)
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
  "user-prompt", // -> removed 2026-10-08: the tool is retired; cards (`ui_show` from the yes-or-no, fields, pick-one and one-tap recipes) replace it (ui-cards DECISIONS 48)
  "gmail-send", // -> email-send: it sends from any connected inbox, not only Gmail (2026-11-06)
  "claw-code", // -> removed 2026-10-16 with the `claw` CLI and its submodule (unmaintained upstream); coding-router covers coding work
  "execution-shape-gate", // -> work-router, which carries the gate now that it is searchable (2026-11-08)
  "healthcheck", // -> host-hardening: a security audit and hardening of the host, not a health check (2026-11-08)
  "arc-org", // -> arc-manager, the router every arc manager keeps (arc skills split into roles, 2026-11-10)
  "arc-management", // -> split into arc-manager's children: arc-new-manager, arc-hand-down, arc-repository, arc-oversight, arc-recovery, arc-stopping (2026-11-10)
  "arc-manager", // -> moved to child (skill-data), pinned by name to every manager; arc-router is the searchable entry (2026-11-10)
  "team-management", // -> team-manage and team-router: teams are kept in Player One's database, not in team page skills (private-repo/1p/plans/teams/, 2026-11-11)
  "voice-setup", // -> voice-router, the one voice skill, taught with the voice tool (private-repo/1p/plans/voice-routing/, 2026-11-16)
  "ui-apps", // -> arc-apps: apps connected to Arc the product, named as people see them (Frank, 2026-11-26)
  // Not "arc-router": it was here from 2026-11-17 while arcs were experimental, and is a searchable
  // universal skill again since arcs left preview (Frank, 2026-12-21). Listed here, the prune would delete it.
];

// Retired ROLE skills -- names the bundle USED to carry under
// skills-agent/<role>/ (synced to ~/.1p/skills-<role>/) and has
// since renamed or removed. The boot prune removes ONLY these exact names from
// the role dirs (a NARROW, list-based prune -- never a full-set sweep). Add the
// OLD name here when you rename/remove one of OUR role skills, e.g. the pending
// `nano-main-flow` -> `nano-main-router` rename (add "nano-main-flow" once that
// rename ships, NOT before, or the live role skill would be deleted).
// Emitted into skills-index.json; the runtime reads it from there.
const RETIRED_ROLE = [
  "nano-main-flow", // -> nano-main-router (nano-router-reorg, 2026-06-22)
  "nano-main-silent-reply", // -> nano-silent-reply, moved main -> universal (2026-06-23)
  "create-agent", // -> agent-router + create-agent-{worker,sandboxed} / agent-{memory-setup,verify,delete} (2026-08-18)
];

function md5(s) {
  return crypto.createHash("md5").update(s).digest("hex");
}

// --- minimal frontmatter parse (mirrors src/skills-sync.ts) ---------------
function field(content, name) {
  const norm = content.replace(/\r\n/g, "\n");
  const m = norm.match(/^---\n([\s\S]*?)\n---/);
  if (!m) {
    return undefined;
  }
  const fm = m[1];
  const q = fm.match(new RegExp(`^${name}:\\s*"([^"\\n]*)"`, "m"));
  if (q) {
    return q[1].trim();
  }
  const sq = fm.match(new RegExp(`^${name}:\\s*'([^'\\n]*)'`, "m"));
  if (sq) {
    return sq[1].trim();
  }
  const u = fm.match(new RegExp(`^${name}:\\s*(.+)`, "m"));
  return u?.[1]?.trim();
}
function arrayField(content, name) {
  const raw = field(content, name);
  if (!raw) {
    return [];
  }
  const arr = raw.match(/^\[([^\]]+)\]$/);
  if (arr) {
    return arr[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return raw ? [raw] : [];
}
async function readDirs(dir) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

const frontMatterErrors = [];

// The links between skills and tools (src/agents/skills/pairings/links.ts):
// every shipped tool has a judge summary, so the summary table is the list of
// names a shipped link may use. Guides are collected across skills to check
// that each tool has one.
const isKnownTool = (name) => Object.hasOwn(TOOL_SUMMARIES, name);
const guidesOfTool = new Map();

async function indexEntry(name, kind, role, dir) {
  const content = await fs.readFile(path.join(dir, name, "SKILL.md"), "utf-8").catch(() => null);
  if (!content) {
    return null;
  }
  const where = path.relative(contentRoot, path.join(dir, name, "SKILL.md"));
  for (const error of bundledSkillFrontMatterErrors(content)) {
    frontMatterErrors.push(`${where}: ${error}`);
  }
  const links = readSkillLinks(content);
  for (const error of linkErrors({ links, sizeBytes: skillFileBytes(content), isKnownTool, isDiscoveryTool })) {
    frontMatterErrors.push(`${where}: ${error}`);
  }
  for (const tool of links.guides) {
    guidesOfTool.set(tool, [...(guidesOfTool.get(tool) ?? []), where]);
  }
  const tier = field(content, "tier") === "deferred" ? "deferred" : "core";
  return {
    name,
    kind,
    ...(role ? { role } : {}),
    tier,
    description: field(content, "description") || "",
    emoji: resolveSkillEmoji(content),
    // The file's size, through the runtime's own reader.
    sizeBytes: skillFileBytes(content),
    tags: arrayField(content, "tags"),
    md5: md5(content),
    digest: await digestSkillDirectory(path.join(dir, name)),
  };
}

const skills = [];

// Universal (skip generated catalogue + README).
for (const name of await readDirs(path.join(contentRoot, "skills"))) {
  if (name === "skill-catalogue" || name.startsWith("skill-catalogue-")) {
    continue;
  }
  const e = await indexEntry(name, "universal", null, path.join(contentRoot, "skills"));
  if (e) {
    skills.push(e);
  }
}
// Children.
for (const name of await readDirs(path.join(contentRoot, "skill-data"))) {
  const e = await indexEntry(name, "child", null, path.join(contentRoot, "skill-data"));
  if (e) {
    skills.push(e);
  }
}
// Role-scoped.
for (const role of ROLES) {
  for (const name of await readDirs(path.join(contentRoot, "skills-agent", role))) {
    const e = await indexEntry(name, "role", role, path.join(contentRoot, "skills-agent", role));
    if (e) {
      skills.push(e);
    }
  }
}

for (const [tool, skillFiles] of guidesOfTool) {
  if (skillFiles.length > 1) {
    frontMatterErrors.push(
      `${tool} has ${skillFiles.length} shipped guides, and may have one: ${skillFiles.join(", ")}`,
    );
  }
}

if (frontMatterErrors.length > 0) {
  console.error(`Skills index NOT built: ${frontMatterErrors.length} front-matter error(s):`);
  for (const error of frontMatterErrors) {
    console.error(`  ${error}`);
  }
  process.exit(1);
}

skills.sort((a, b) => (a.kind + a.name).localeCompare(b.kind + b.name));

const index = { version: 1, retired: RETIRED_UNIVERSAL, retiredRole: RETIRED_ROLE, skills };
await fs.writeFile(outputPath, JSON.stringify(index, null, 2) + "\n", "utf8");

const counts = skills.reduce((m, s) => ((m[s.kind] = (m[s.kind] || 0) + 1), m), {});
const sizeKb = (JSON.stringify(index).length / 1024).toFixed(1);
console.log(
  `Skills index built: ${skills.length} bundled skills -> ${path.relative(contentRoot, outputPath)} (${sizeKb} KB)`,
);
console.log(`  universal=${counts.universal || 0} child=${counts.child || 0} role=${counts.role || 0}`);
