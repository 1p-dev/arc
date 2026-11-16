/**
 * Shared workspace bootstrap for provisioned agents.
 *
 * Loads workspace files (AGENTS.md, ROLE.md, SENTRY.md)
 * from the runtime's assets/workspace-templates/{main,worker,coordinator}/
 * and writes them into agent workspaces. Worker templates support {{variable}}
 * interpolation for name, domain, description, and emoji.
 *
 * All bootstrap writes are seed-once (skip if file exists). The plugin does
 * not force-update workspace files on restart -- once seeded, the files belong
 * to the agent/user. The one exception is a ROLE.md the caller gives for a new
 * agent (`roleText`, a chosen profile's own role), which is written over the
 * one a deleted agent of the same id left in a workspace that was kept.
 *
 * Supports four roles:
 * - "worker" (default) -- specialist domain agents (coder, researcher, designer, general)
 * - "coordinator" -- pure orchestration machine, no personality
 * - "engram" -- reserved sleep agent, no generic workspace files
 * - "passthrough" -- no workspace files
 */

import * as fs from "fs/promises";
import * as path from "path";
import { playerOneWorkspaceStatePath as workspaceStatePath } from "../../canon/paths.js";
import { readWorkspaceTemplateAsset } from "../../canon/workspace-template-assets.js";
import { type AgentRoleHint, buildSmartDefault, writePromptConfigIfMissing } from "../prompt-config/config.js";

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
    if (err.code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

/**
 * Mark the workspace "born configured": seed `.1p/workspace-state.json`
 * with `setupCompletedAt` at creation. Created agents don't self-onboard --
 * the forge/main conducts onboarding up-front and confirms the agent works
 * (see the create-agent / sandboxed-agent skills). Without this marker,
 * Player One's per-turn workspace state machine (ensureAgentWorkspace) sees an
 * un-onboarded workspace and seeds a BOOTSTRAP.md self-gate into it -- the
 * exact gate this replaces. Main is untouched: its first-run BOOTSTRAP.md
 * flow goes through seedMainAgentWorkspace, not here. Seed-once: an existing
 * state file (however it got there) is left alone.
 */
async function markSetupCompleted(workspace: string): Promise<boolean> {
  const stateFile = workspaceStatePath(workspace);
  await ensureDir(path.dirname(stateFile));
  const state = {
    version: 1,
    setupCompletedAt: new Date().toISOString(),
  };
  return writeIfMissing(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Template loading
// ---------------------------------------------------------------------------

/**
 * Read a single template file, e.g. ("worker", "AGENTS.md").
 *
 * The templates are RUNTIME ASSETS since 2026-08-29 (coordinator ruling B2):
 * `runtime/assets/workspace-templates/`, copied into `dist/` by both build
 * lines and located by one canon fact. This module used to resolve them as
 * `path.resolve(dirname(import.meta.url), "..", "workspace-templates")` -- a
 * directory relative to its own file, which worked only for as long as the
 * module and the templates shipped together in `plugin/`.
 */
async function loadWorkspaceTemplate(role: string, filename: string): Promise<string> {
  return readWorkspaceTemplateAsset(role, filename);
}

/** Replace {{key}} placeholders with values from vars. */
function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => vars[key] ?? match);
}

// ---------------------------------------------------------------------------
// File builders (load from templates)
// ---------------------------------------------------------------------------

/**
 * No USER.md: what an agent knows about the operator comes from the operator's
 * own contact card, once for the whole instance (`agents/prompt/operator-section.ts`),
 * and no workspace is seeded with one (operator ruling, 2026-09-23).
 */
const WORKSPACE_FILES = ["AGENTS.md", "SENTRY.md"] as const;

const DOMAIN_EMOJIS: Record<string, string> = {
  code: "💻",
  research: "🔍",
  creative: "🎨",
};

/**
 * Load ROLE.md for an agent. Checks assets/workspace-templates/roles/<name>.md
 * first (per-agent role file), then falls back to roles/_default.md.
 */
async function loadRoleFile(name: string): Promise<string> {
  try {
    return readWorkspaceTemplateAsset("roles", `${name}.md`);
  } catch {
    return readWorkspaceTemplateAsset("roles", "_default.md");
  }
}

async function buildFilesForRole(
  role: AgentRole,
  name: string,
  domain: string,
  description?: string,
  roleText?: string,
): Promise<Array<[string, string]>> {
  if (role === "passthrough" || role === "engram") {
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
  // ROLE.md: the text the caller gives (a chosen profile's role), else the
  // per-agent file from roles/<name>.md, fallback to roles/_default.md
  const roleContent = roleText ?? (await loadRoleFile(role === "coordinator" ? "coordinator" : name));
  result.push(["ROLE.md", roleContent]);
  return result;
}

/**
 * Build the main agent's workspace files from assets/workspace-templates/main/.
 * These are static (no interpolation needed).
 */
async function buildMainAgentFiles(): Promise<Array<[string, string]>> {
  // `default-example-prompts.md` is the platform-wide fallback for the homepage
  // prompt rotator. Seeding it into main (seed-once, so the operator/agent can
  // edit it) is what makes every agent without its own example-prompts.md fall
  // back to a real list. Read back runtime-side by the agent.examplePrompts RPC.
  const mainOnlyFiles = ["AUDIO.md", "default-example-prompts.md"] as const;
  const result: Array<[string, string]> = [];
  for (const filename of [...WORKSPACE_FILES, ...mainOnlyFiles]) {
    const content = await loadWorkspaceTemplate("main", filename);
    result.push([filename, content]);
  }
  // ROLE.md: per-agent file from roles/main.md, fallback to roles/_default.md
  const roleContent = await loadRoleFile("main");
  result.push(["ROLE.md", roleContent]);
  return result;
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

export type AgentRole = "worker" | "coordinator" | "engram" | "passthrough";

export type BootstrapResult = {
  workspace: string;
  filesWritten: string[];
};

/**
 * Bootstrap a full agent workspace with all standard files and Engram.
 * All writes are seed-once (existing files are not overwritten), but for a
 * ROLE.md given as `roleText`.
 */
export async function bootstrapAgentWorkspace(params: {
  workspace: string;
  agentDir: string;
  name: string;
  domain: string;
  description?: string;
  role?: AgentRole;
  /**
   * The ROLE.md body of a new agent, in place of the role template its name
   * finds. It is the agent's role and not a default, so it also replaces a
   * ROLE.md already in the workspace: a deleted agent's workspace can be kept,
   * and a new agent of that id would otherwise start with the old agent's
   * role. Every other file there is left as it is.
   */
  roleText?: string;
}): Promise<BootstrapResult> {
  const { workspace, agentDir, name, domain, description, role = "worker", roleText } = params;
  const filesWritten: string[] = [];

  // Independent files are written together, not one after another: core agent
  // provisioning runs this for every core agent on every boot, where each await
  // waits its turn on a loop the rest of the boot is holding (12.1 s of
  // provisioning on tenant-1a2b3c4e at 0.3.269, for a converged install that wrote
  // nothing). `filesWritten` keeps the order it always had.
  await Promise.all([ensureDir(workspace), ensureDir(agentDir)]);

  const files = await buildFilesForRole(role, name, domain, description, roleText);

  const wroteFiles = await Promise.all(
    files.map(([filename, content]) =>
      filename === "ROLE.md" && roleText !== undefined
        ? fs.writeFile(path.join(workspace, filename), content, "utf-8").then(() => true)
        : writeIfMissing(path.join(workspace, filename), content),
    ),
  );
  files.forEach(([filename], i) => {
    if (wroteFiles[i]) {
      filesWritten.push(filename);
    }
  });

  // Passthrough has no prompt config. Engram has no generic workspace files,
  // but does keep a fail-closed config for native prompt suppression.
  if (role === "passthrough") {
    return { workspace, filesWritten };
  }

  if (role === "engram") {
    const [wrotePromptConfig, wroteState] = await Promise.all([
      buildSmartDefault(workspace, "engram").then((engramConfig) =>
        writePromptConfigIfMissing(workspace, engramConfig),
      ),
      markSetupCompleted(workspace),
    ]);
    if (wrotePromptConfig) {
      filesWritten.push("prompt-config.json");
    }
    if (wroteState) {
      filesWritten.push(".1p/workspace-state.json");
    }
    return { workspace, filesWritten };
  }

  // New agents ship without a memory system / engram folder / Fold attachment.
  // The legacy behaviour (auto-create fold/engram/{inbox,events,concepts,memory.md})
  // is gone. If the operator wants memory for this agent they ask main to set
  // one up — that triggers the `memory-system` create flow, which produces a
  // proper registered memory system (Memories page + access.json + sleep
  // scheduler) rather than a half-bootstrapped engram folder. See
  // create-agent skill Step 5.5 and runtime/assets/skills/memory-system/SKILL.md.

  // Seed prompt-config.json with role defaults, checking which files exist
  // (seed-once, and after the files above so it sees them), beside the
  // born-configured marker -- see markSetupCompleted.
  const roleHint: AgentRoleHint = role === "coordinator" ? "coordinator" : "worker";
  const [wrotePromptConfig, wroteState] = await Promise.all([
    buildSmartDefault(workspace, roleHint).then((smartConfig) => writePromptConfigIfMissing(workspace, smartConfig)),
    markSetupCompleted(workspace),
  ]);
  if (wrotePromptConfig) {
    filesWritten.push("prompt-config.json");
  }
  if (wroteState) {
    filesWritten.push(".1p/workspace-state.json");
  }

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

  // Together, as in `bootstrapAgentWorkspace`; `written` keeps the file order.
  const wrote = await Promise.all(
    files.map(([filename, content]) => writeIfMissing(path.join(workspace, filename), content)),
  );
  files.forEach(([filename], i) => {
    if (wrote[i]) {
      written.push(filename);
    }
  });

  // Memory provisioning is no longer wired into the workspace bootstrap.
  // On fresh installs the core-agent provisioner (`ensureCoreAgents` in
  // agent-provision.ts) creates a neutral in-workspace V2 memory system and
  // registers it; Engram derives its shape from real material.
  // On upgraded installs an existing `<main-ws>/engram/` (legacy or 0.2.2-
  // upgraded) is picked up by `scanForMemorySystems` and registered.

  // Seed prompt-config.json with main agent defaults, checking which files exist (seed-once)
  const smartMainConfig = await buildSmartDefault(workspace, "main");
  const wrotePromptConfig = await writePromptConfigIfMissing(workspace, smartMainConfig);
  if (wrotePromptConfig) {
    written.push("prompt-config.json");
  }

  return written;
}

/** Bootstrap filenames that should not exist in a passthrough workspace. */
const BOOTSTRAP_FILES = [
  "AGENTS.md",
  "ROLE.md",
  "USER.md",
  "SENTRY.md",
  "HEARTBEAT.md",
  "BOOTSTRAP.md",
  "MEMORY.md",
  "ENGRAM.md",
];

/** Heuristic threshold (bytes) for "USER.md / engram/memory.md holds real user
 *  content". Used ONLY to refuse a passthrough-workspace wipe that would destroy
 *  a misclassified agent's data, so it must clear the freshly-seeded templates
 *  while still catching genuine onboarding. The templates have grown since this
 *  guard was written: measured Jun 2026, Player One's seeded USER.md is 405-573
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
      if (stat.isFile() && stat.size > USER_CONTENT_BYTES) {
        return true;
      }
    } catch (err: any) {
      if (err.code !== "ENOENT") {
        throw err;
      }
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
      if (err.code !== "ENOENT") {
        throw err;
      }
    }
  }

  // Remove engram directory tree if present
  const engramDir = path.join(workspace, "engram");
  try {
    await fs.rm(engramDir, { recursive: true, force: true });
    removed.push("engram/");
  } catch (err: any) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }

  return removed;
}
