/**
 * Shared workspace bootstrap for provisioned agents.
 *
 * Loads workspace files (AGENTS.md, ROLE.md, USER.md, HEARTBEAT.md)
 * from plugin/workspace-templates/{main,worker,coordinator}/
 * and writes them into agent workspaces. Worker templates support {{variable}}
 * interpolation for name, domain, description, and emoji.
 *
 * All bootstrap writes are seed-once (skip if file exists). The plugin does
 * not force-update workspace files on restart -- once seeded, the files belong
 * to the agent/user.
 *
 * Supports three roles:
 * - "worker" (default) -- specialist domain agents (coder, researcher, designer, general)
 * - "coordinator" -- pure orchestration machine, no personality
 * - "passthrough" -- no workspace files
 */

import * as fs from "fs/promises";
import * as path from "path";
import { type AgentRoleHint, buildSmartDefault, writePromptConfigIfMissing } from "./prompt-config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

async function writeIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, { encoding: "utf-8", flag: "wx" });
    return true;
  } catch (err: any) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Template loading
// ---------------------------------------------------------------------------

/** Resolve the workspace-templates directory relative to this module. */
function workspaceTemplatesDir(): string {
  const thisFile = new URL(import.meta.url).pathname;
  // On Windows the pathname starts with /C:/ -- normalise
  const normalised = process.platform === "win32" ? thisFile.slice(1) : thisFile;
  return path.resolve(path.dirname(normalised), "..", "workspace-templates");
}

/** Read a single template file from plugin/workspace-templates/<role>/<filename>. */
async function loadWorkspaceTemplate(role: string, filename: string): Promise<string> {
  const filePath = path.join(workspaceTemplatesDir(), role, filename);
  return fs.readFile(filePath, "utf-8");
}

/** Replace {{key}} placeholders with values from vars. */
function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => vars[key] ?? match);
}

// ---------------------------------------------------------------------------
// File builders (load from templates)
// ---------------------------------------------------------------------------

const WORKSPACE_FILES = [
  "AGENTS.md", "USER.md", "HEARTBEAT.md",
] as const;

/** Files shared across all roles, loaded from main/ templates (no interpolation). */
const SHARED_FILES = ["VOICE-dev-skills/setup/SKILL.md"] as const;

/**
 * Deprecated EasyClaw core files. Core's ensureAgentWorkspace seeds these via
 * writeFileIfMissing, so we pre-create them as empty placeholders to prevent
 * core from writing its default templates.
 */
const DEPRECATED_PLACEHOLDER = "<!-- Deprecated: use ROLE.md for identity/personality, AGENTS.md for tool guidance -->\n";
const DEPRECATED_CORE_FILES = ["SOUL.md", "IDENTITY.md", "TOOLS.md"] as const;

const DOMAIN_EMOJIS: Record<string, string> = {
  code: "💻",
  research: "🔍",
  creative: "🎨",
};


/**
 * Load ROLE.md for an agent. Checks plugin/workspace-templates/roles/<name>.md
 * first (per-agent role file), then falls back to roles/_default.md.
 */
async function loadRoleFile(name: string): Promise<string> {
  const rolesDir = path.join(workspaceTemplatesDir(), "roles");
  const agentRolePath = path.join(rolesDir, `${name}.md`);
  try {
    return await fs.readFile(agentRolePath, "utf-8");
  } catch {
    return fs.readFile(path.join(rolesDir, "_default.md"), "utf-8");
  }
}

async function buildFilesForRole(
  role: AgentRole,
  name: string,
  domain: string,
  description?: string,
): Promise<Array<[string, string]>> {
  if (role === "passthrough") {
    return [];
  }

  const templateRole = role === "coordinator" ? "coordinator" : "worker";
  const vars: Record<string, string> = {
    name,
    domain,
    description: description?.trim() || `Specialist ${domain} agent.`,
    emoji: DOMAIN_EMOJIS[domain] || "📋",
  };

  const result: Array<[string, string]> = [];
  for (const filename of WORKSPACE_FILES) {
    const template = await loadWorkspaceTemplate(templateRole, filename);
    result.push([filename, interpolate(template, vars)]);
  }
  // ROLE.md: per-agent file from roles/<name>.md, fallback to roles/_default.md
  const roleContent = await loadRoleFile(role === "coordinator" ? "coordinator" : name);
  result.push(["ROLE.md", roleContent]);
  // Shared files are loaded from main/ templates (no interpolation).
  for (const filename of SHARED_FILES) {
    try {
      const content = await loadWorkspaceTemplate("main", filename);
      result.push([filename, content]);
    } catch { /* skip if template missing */ }
  }
  // Deprecated core files: placeholders to prevent EasyClaw from seeding defaults
  for (const filename of DEPRECATED_CORE_FILES) {
    result.push([filename, DEPRECATED_PLACEHOLDER]);
  }
  return result;
}

/**
 * Build the main agent's workspace files from plugin/workspace-templates/main/.
 * These are static (no interpolation needed).
 */
async function buildMainAgentFiles(): Promise<Array<[string, string]>> {
  // `default-example-prompts.md` is the platform-wide fallback for the homepage
  // prompt rotator. Seeding it into main (seed-once, so the operator/agent can
  // edit it) is what makes every agent without its own example-prompts.md fall
  // back to a real list. Read back gateway-side by the agent.examplePrompts RPC.
  const mainOnlyFiles = ["AUDIO.md", "default-example-prompts.md"] as const;
  const result: Array<[string, string]> = [];
  for (const filename of [...WORKSPACE_FILES, ...SHARED_FILES, ...mainOnlyFiles]) {
    const content = await loadWorkspaceTemplate("main", filename);
    result.push([filename, content]);
  }
  // ROLE.md: per-agent file from roles/main.md, fallback to roles/_default.md
  const roleContent = await loadRoleFile("main");
  result.push(["ROLE.md", roleContent]);
  // Deprecated core files: placeholders to prevent EasyClaw from seeding defaults
  for (const filename of DEPRECATED_CORE_FILES) {
    result.push([filename, DEPRECATED_PLACEHOLDER]);
  }
  return result;
}

export function buildMemoryMd(_domain: string, role?: string): string {
  if (role === "coordinator") {
    return buildCoordinatorMemoryMd();
  }
  return buildAgentMemoryMd();
}

function buildCoordinatorMemoryMd(): string {
  return `# Memory

Job coordination knowledge. Load at session start. Scan before every response.

**After context compaction**: re-read your agent config and this file immediately before continuing work.

## Common Problems
<!-- Short, inline entries. Scannable at a glance. Managed by Engram. -->

## Guides
<!-- Links to guide files in engram/guides/. One per work type. -->
<!-- Example: [Letter writing](guides/letter-writing.md) -- tone, format, preferences -->

## Tools
<!-- Environment-specific notes: SSH hosts, API endpoints, CLI quirks, credentials locations. -->
<!-- Quick-reference stuff you want visible every session without searching. -->

## Fold projects

| Project | Instance | Slug | Local path | Use for |
|---------|----------|------|------------|---------|

> **First run:** use the fold-api skill or curl the Fold API to discover projects, then populate this table.
`;
}

function buildAgentMemoryMd(): string {
  return `# Memory

Your layered memory system. Scan conscious before every response. Check subconscious when the topic feels familiar.

**After context compaction**: re-read your agent config and this file immediately before continuing work.

## Protocol

### Session start
1. Load this file
2. Scan Conscious tier for active context
3. Search Fold for current task context (project slugs are in the Fold projects table below)

### Before every response
1. Scan Conscious for relevant entries
2. Check Subconscious if the topic feels familiar
3. Search Fold (use the fold-api skill or curl) before grepping or reading source files
4. Read the files returned by steps 1--3

Do not grep, glob, or spawn research subagents until these steps return nothing relevant.

---

## Core
Defining memories. Never evicted. Ruthlessly curated only during Sleep.
<!-- Max ~20. Managed by Engram during Sleep only. -->

## Conscious
Knowledge that shapes your thinking on every turn. Scan before responding.
<!-- 36 max. Managed by Engram. Do not edit manually. -->

<!-- Links are relative to this file (memory.md), not the workspace root. -->
<!-- Example: concepts/people/frank.md, NOT engram/concepts/people/frank.md -->

## Subconscious
Background knowledge. Check when the conversation touches something familiar.
<!-- 36 max. Managed by Engram. Do not edit manually. -->

<!-- Links are relative to this file (memory.md), not the workspace root. -->

## Short-term
Recent context. Oldest evicted first unless promoted.
<!-- 36 max. FIFO. Managed by Engram. Do not edit manually. -->

## Archive
Notable memories that did not make Core but are worth surfacing.
<!-- No hard limit. Reviewed during Sleep. -->

## Structured
SQLite database at \`engram/structured.db\`. For tabular data -- lists, trackers, registries. You manage this directly; Engram and Fold are not involved.
<!-- snake_case table names. created_at and updated_at columns. Register new tables here. -->

| Table | Purpose | Key columns |
|-------|---------|-------------|

## Tools
<!-- Environment-specific notes: SSH hosts, API endpoints, CLI quirks, device names, voice preferences. -->
<!-- Quick-reference stuff you want visible every session without searching. -->

## Fold projects

| Project | Instance | Slug | Local path | Use for |
|---------|----------|------|------------|---------|

> **First run:** use the fold-api skill or curl the Fold API to discover projects, then populate this table.
`;
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

export type AgentRole = "worker" | "coordinator" | "passthrough";

export type BootstrapResult = {
  workspace: string;
  filesWritten: string[];
};

/**
 * Bootstrap a full agent workspace with all standard files and Engram.
 * All writes are seed-once (existing files are not overwritten).
 */
export async function bootstrapAgentWorkspace(params: {
  workspace: string;
  agentDir: string;
  name: string;
  domain: string;
  description?: string;
  role?: AgentRole;
}): Promise<BootstrapResult> {
  const { workspace, agentDir, name, domain, description, role = "worker" } = params;
  const filesWritten: string[] = [];

  await ensureDir(workspace);
  await ensureDir(agentDir);

  const files = await buildFilesForRole(role, name, domain, description);

  for (const [filename, content] of files) {
    const wrote = await writeIfMissing(path.join(workspace, filename), content);
    if (wrote) filesWritten.push(filename);
  }

  // Passthrough agents get no workspace files at all.
  if (role === "passthrough") {
    return { workspace, filesWritten };
  }

  // New agents ship without a memory system / engram folder / Fold attachment.
  // The legacy behaviour (auto-create fold/engram/{inbox,events,concepts,memory.md})
  // is gone. If the operator wants memory for this agent they ask main to set
  // one up — that triggers the `memory-system` create flow, which produces a
  // proper registered memory system (Memories page + access.json + sleep
  // scheduler) rather than a half-bootstrapped engram folder. See
  // create-agent skill Step 5.5 and plugin/skills/memory-system/SKILL.md.

  // Seed prompt-config.json with role defaults, checking which files exist (seed-once)
  const roleHint: AgentRoleHint = role === "coordinator" ? "coordinator" : "worker";
  const smartConfig = await buildSmartDefault(workspace, roleHint);
  const wrotePromptConfig = await writePromptConfigIfMissing(workspace, smartConfig);
  if (wrotePromptConfig) filesWritten.push("prompt-config.json");

  return { workspace, filesWritten };
}

/**
 * Seed the main/default agent workspace with our templates.
 * Writes only files that don't already exist (seed-once).
 * Returns the list of files that were written.
 */
export async function seedMainAgentWorkspace(workspace: string): Promise<string[]> {
  await ensureDir(workspace);

  const files = await buildMainAgentFiles();
  const written: string[] = [];

  for (const [filename, content] of files) {
    const wrote = await writeIfMissing(path.join(workspace, filename), content);
    if (wrote) written.push(filename);
  }

  // Memory provisioning is no longer wired into the workspace bootstrap.
  // On fresh installs the core-agent provisioner (`ensureCoreAgents` in
  // agent-provision.ts) creates a dedicated `~/.openclaw/workspaces/mem-main/`
  // V2 memory system with the personal-notebook style and registers it.
  // On upgraded installs an existing `<main-ws>/engram/` (legacy or 0.2.2-
  // upgraded) is picked up by `scanForMemorySystems` and registered.

  // Seed prompt-config.json with main agent defaults, checking which files exist (seed-once)
  const smartMainConfig = await buildSmartDefault(workspace, "main");
  const wrotePromptConfig = await writePromptConfigIfMissing(workspace, smartMainConfig);
  if (wrotePromptConfig) written.push("prompt-config.json");

  return written;
}

/** Bootstrap filenames that should not exist in a passthrough workspace. */
const BOOTSTRAP_FILES = [
  "AGENTS.md", "ROLE.md", "USER.md",
  "HEARTBEAT.md", "BOOTSTRAP.md", "MEMORY.md", "ENGRAM.md",
  ...DEPRECATED_CORE_FILES,
];

/** Heuristic threshold (bytes) for "USER.md / engram/memory.md holds real user
 *  content". Used ONLY to refuse a passthrough-workspace wipe that would destroy
 *  a misclassified agent's data, so it must clear the freshly-seeded templates
 *  while still catching genuine onboarding. The templates have grown since this
 *  guard was written: measured Jun 2026, EasyClaw's seeded USER.md is 405-573
 *  bytes across roles (passthrough's is 477), so the old 400-byte bar sat BELOW
 *  the empty template -- every fresh passthrough workspace tripped the guard and
 *  never got swept. 1024 clears the seeds with margin and stays well under real
 *  onboarded content, which runs to multiple KB. */
const USER_CONTENT_BYTES = 1024;

/**
 * Returns true if the workspace looks like it has been populated by an
 * actual onboarding (USER.md or engram/memory.md grown past the template
 * stub size). Used to refuse a cleanup that would destroy user state.
 */
async function workspaceHasUserContent(workspace: string): Promise<boolean> {
  for (const rel of ["USER.md", path.join("engram", "memory.md")]) {
    try {
      const stat = await fs.stat(path.join(workspace, rel));
      if (stat.isFile() && stat.size > USER_CONTENT_BYTES) return true;
    } catch (err: any) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  return false;
}

/**
 * Remove stale bootstrap and engram files from a passthrough workspace.
 * Returns the list of paths that were deleted. Aborts the sweep entirely
 * if the workspace contains user content -- the caller must explicitly
 * relocate or migrate that data before cleanup is allowed.
 */
export async function cleanPassthroughWorkspace(workspace: string): Promise<string[]> {
  if (await workspaceHasUserContent(workspace)) {
    throw new Error(
      `cleanPassthroughWorkspace: refusing to wipe ${workspace} -- ` +
      `USER.md or engram/memory.md contains user content. Investigate ` +
      `agent role classification before retrying.`,
    );
  }

  const removed: string[] = [];

  for (const filename of BOOTSTRAP_FILES) {
    const filePath = path.join(workspace, filename);
    try {
      await fs.unlink(filePath);
      removed.push(filename);
    } catch (err: any) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  // Remove engram directory tree if present
  const engramDir = path.join(workspace, "engram");
  try {
    await fs.rm(engramDir, { recursive: true, force: true });
    removed.push("engram/");
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  }

  return removed;
}
