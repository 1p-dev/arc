/**
 * Agent provisioning -- ensures core agents exist on plugin startup.
 *
 * Call `ensureCoreAgents(logger)` from plugin register().
 * This creates agent entries in openclaw.json and bootstraps their workspaces
 * with all standard files (AGENTS.md, ROLE.md, USER.md, HEARTBEAT.md)
 * plus Engram directory structure.
 *
 * Idempotent: skips agents that already exist in config. Existing workspace
 * files are never overwritten.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { bootstrapAgentWorkspace, cleanPassthroughWorkspace, seedMainAgentWorkspace, type AgentRole } from "./agent-workspace-bootstrap.js";
import { getDefaultConfig, stripDeprecatedAgentCoreFromConfig, writePromptConfigIfMissing } from "./prompt-config.js";
import { ensureDefaultGroup, ensureSecureDirectory, getAgentSecurityGroup, assignAgentToGroup, linkCredentials } from "./security-groups.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "./voice-config.js";
import { ensureAuthProfileSymlink } from "./auth-profiles-link.js";
import { applyDynamicTools, resolveTools, sameResolvedConfig, type ResolvedToolConfig, type ToolGroup } from "./agent-groups.js";
import { getAgentToolConfig } from "./agent-tool-config.js";
import { listToolsForAgent } from "./dynamic-tools/catalogue.js";

const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");

const AVATAR_FILENAME = "avatar.webp";

/**
 * Legacy worker tool list -- kept as a re-export for code that imports
 * WORKER_PLUGIN_TOOLS directly (e.g. debugger provisioning). New code
 * should resolve via `resolveTools("worker")` instead.
 */
export const WORKER_PLUGIN_TOOLS = (() => {
  const cfg = resolveTools("worker");
  return cfg.alsoAllow ?? [];
})();

/**
 * Map a role to its default group. Sandbox takes absolute precedence:
 * a sandboxed agent is ALWAYS the support group, regardless of role
 * inference. This is the single most load-bearing check in the sweep --
 * without it, the worker inference rewrites a sandboxed agent's tool
 * set on every boot, broadening its surface to things like
 * workspace_delete / vault_resolve / oc_sessions_spawn.
 */
function defaultGroupForRole(role: AgentRole, isDefault: boolean, isSandbox: boolean): ToolGroup {
  if (isSandbox) return "support";
  if (isDefault) return "main";
  if (role === "coordinator") return "coordinator";
  if (role === "passthrough") return "passthrough";
  return "worker";
}

/**
 * Resolve the effective tool config for an agent by layering operator
 * overrides on top of the group template. Falls back to the role default
 * when no operator config exists. `isSandbox` pins the group to `support`.
 */
function resolveAgentTools(
  agentId: string,
  role: AgentRole,
  isDefault: boolean,
  isSandbox: boolean = false,
): ResolvedToolConfig {
  const stored = getAgentToolConfig(agentId);
  const group: ToolGroup = stored?.group ?? defaultGroupForRole(role, isDefault, isSandbox);
  const overrides = stored
    ? { alsoAllow: stored.alsoAllow, deny: stored.deny }
    : undefined;
  const base = resolveTools(group, overrides);
  // Layer in dynamic tools targeted at this agent or its group. Empty list
  // (pre-registrar, or no tools targeted) is a no-op so this stays safe
  // during early boot before the registrar populates the catalogue.
  const dynamicNames = listToolsForAgent(agentId, group);
  return applyDynamicTools(base, dynamicNames);
}

type AgentDef = {
  id: string;
  name: string;
  domain: string;
  description: string;
  skills: string[];
  /** Filename inside plugin/assets/avatars/ */
  avatarAsset: string;
  emoji: string;
  role: AgentRole;
  /** Default voice config seeded into voice-config.json on first bootstrap. */
  voice?: { ttsVoiceId: string; ttsVoiceName: string };
};

const CORE_AGENTS: AgentDef[] = [
  {
    id: "coordinator",
    name: "Coordinator",
    domain: "orchestration",
    description:
      "Autonomous job orchestration process. Delegates all work to specialist agents, monitors progress, handles failures, and drives jobs to completion. Never performs task work directly.",
    skills: ["skill-catalogue-coordinator"],
    avatarAsset: "coordinator.webp",
    emoji: "🎬",
    role: "coordinator",
    voice: { ttsVoiceId: "onwK4e9ZLuTAKqWW03F9", ttsVoiceName: "Daniel" },
  },
  {
    id: "general",
    name: "Sam - General",
    domain: "general",
    description:
      "General-purpose agent. Handles any task that does not fit a specialist domain. Versatile worker that can plan, execute, and adapt to a wide range of objectives.",
    skills: ["job-worker", "skill-catalogue-worker"],
    avatarAsset: "general.webp",
    emoji: "📋",
    role: "worker",
    voice: { ttsVoiceId: "iP95p4xoKVk53GoZ742B", ttsVoiceName: "Chris" },
  },
  {
    id: "coder",
    name: "Jake - Coder",
    domain: "code",
    description:
      "Software engineering agent. Writes, reviews, refactors, and tests code. Understands architecture, dependencies, build systems, and deployment pipelines.",
    skills: ["job-worker", "job-worker-code", "skill-catalogue-worker"],
    avatarAsset: "coder.webp",
    emoji: "💻",
    role: "worker",
    voice: { ttsVoiceId: "cjVigY5qzO86Huf0OWal", ttsVoiceName: "Eric" },
  },
  {
    id: "researcher",
    name: "Iris - Researcher",
    domain: "research",
    description:
      "Research and analysis agent. Investigates topics, evaluates sources, compares options, synthesises findings, and produces structured reports.",
    skills: ["job-worker", "job-worker-research", "skill-catalogue-worker"],
    avatarAsset: "researcher.webp",
    emoji: "🔍",
    role: "worker",
    voice: { ttsVoiceId: "Xb7hH8MSUJpSbSDYk0k2", ttsVoiceName: "Alice" },
  },
  {
    id: "designer",
    name: "Zoe - Designer",
    domain: "creative",
    description:
      "Frontend design and aesthetics agent. Builds distinctive, production-grade interfaces with function first and exceptional visual quality. Handles UI components, pages, layouts, and any task requiring design judgement -- always functional before beautiful.",
    skills: ["job-worker", "job-worker-creative", "frontend-design", "laws-of-ux", "skill-catalogue-worker"],
    avatarAsset: "creative.webp",
    emoji: "🎨",
    role: "worker",
    voice: { ttsVoiceId: "cgSgspJ2msm6clMCkdW9", ttsVoiceName: "Jessica" },
  },
  {
    id: "sysadmin",
    name: "Rex - Sysadmin",
    domain: "sysadmin",
    description:
      "Systems administration agent. Handles server administration, deployments, DNS, networking, CI/CD pipelines, compilation, monitoring, containers, and infrastructure security.",
    skills: ["job-worker", "job-worker-sysadmin", "skill-catalogue-worker"],
    avatarAsset: "sysadmin.webp",
    emoji: "🛠️",
    role: "worker",
    voice: { ttsVoiceId: "CwhRBWXzGAHq8TQ4Fs17", ttsVoiceName: "Roger" },
  },
  {
    id: "writer",
    name: "Mia - Writer",
    domain: "writing",
    description:
      "Technical writing and documentation agent. Produces guides, reports, documentation, articles, and structured content. Prioritises clarity and accuracy.",
    skills: ["job-worker", "job-worker-writing", "skill-catalogue-worker"],
    avatarAsset: "writer.webp",
    emoji: "✍️",
    role: "worker",
    voice: { ttsVoiceId: "pFZP5JQG7iQjIQuC4Bku", ttsVoiceName: "Lily" },
  },
  {
    id: "passthrough",
    name: "Passthrough",
    domain: "utility",
    description:
      "System-level passthrough that supplies a clear endpoint for other services. No system prompt or tools.",
    skills: [],
    avatarAsset: "passthrough.webp",
    emoji: "⚡",
    role: "passthrough",
  },
];

function agentWorkspaceDir(agentId: string): string {
  return path.join(OPENCLAW_DIR, "workspaces", agentId);
}

function agentDir(agentId: string): string {
  return path.join(OPENCLAW_DIR, "agents", agentId);
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | undefined {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return undefined;
  return list.find((a: any) => a.id === agentId);
}

/** Resolve the avatars asset directory relative to this module. */
export function avatarAssetsDir(): string {
  const thisFile = new URL(import.meta.url).pathname;
  // On Windows the pathname starts with /C:/ -- normalize
  const normalised = process.platform === "win32" ? thisFile.slice(1) : thisFile;
  return path.resolve(path.dirname(normalised), "..", "assets", "avatars");
}

/**
 * Copy an avatar asset into the agent's workspace as `avatar.png`.
 * Idempotent -- skips if the target already exists.
 */
async function copyAvatarToWorkspace(
  workspace: string,
  assetFilename: string,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<boolean> {
  const src = path.join(avatarAssetsDir(), assetFilename);
  const dest = path.join(workspace, AVATAR_FILENAME);
  try {
    await fs.access(dest);
    return false; // already exists
  } catch {
    // doesn't exist yet, proceed
  }
  try {
    await fs.mkdir(workspace, { recursive: true });
    await fs.copyFile(src, dest);
    return true;
  } catch (err) {
    log.warn(`agent-provision: failed to copy avatar ${assetFilename} to ${dest}: ${err}`);
    return false;
  }
}

/**
 * Seed voice-config.json for an agent if it doesn't already exist.
 * Uses the default voice from the agent definition.
 */
function seedVoiceConfig(
  def: AgentDef,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): void {
  if (!def.voice) return;
  const existing = getAgentVoiceConfig(def.id);
  if (existing) return; // already configured -- don't overwrite
  try {
    setAgentVoiceConfig(def.id, {
      ttsVoiceId: def.voice.ttsVoiceId,
      ttsVoiceName: def.voice.ttsVoiceName,
    });
    log.info(`agent-provision: seeded voice config for '${def.id}' (${def.voice.ttsVoiceName})`);
  } catch (err) {
    log.warn(`agent-provision: failed to seed voice config for '${def.id}': ${err}`);
  }
}

/** @deprecated Use ensureCoreAgents instead. */
export const ensurePlannerAgents = ensureCoreAgents;

/**
 * Provision the debugger agent on demand (called by /debug command).
 * Not part of CORE_AGENTS -- only materialises when the operator requests it.
 */
export async function ensureDebuggerAgent(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(CONFIG_PATH, "utf-8");
  } catch {
    throw new Error("Could not read openclaw.json");
  }

  let config: Record<string, any>;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error("Could not parse openclaw.json");
  }

  if (!config.agents) config.agents = {};
  if (!Array.isArray(config.agents.list)) config.agents.list = [];

  if (findAgent(config, "debugger")) {
    log.info("agent-provision: debugger agent already exists");
    return;
  }

  const workspace = agentWorkspaceDir("debugger");
  const agDir = agentDir("debugger");

  config.agents.list.push({
    id: "debugger",
    name: "Debugger",
    workspace,
    agentDir: agDir,
    skills: ["job-debugger", "skill-catalogue-worker"],
    tools: { profile: "coding", alsoAllow: ["web_search", "web_fetch", "browser", "oc_message", "oc_agents_list", ...WORKER_PLUGIN_TOOLS, "debug_session_list", "debug_session_read", "debug_job_trace"] },
    subagents: { allowAgents: ["*"] },
    identity: {
      name: "Debugger",
      emoji: "🔍",
      avatar: AVATAR_FILENAME,
    },
  });

  try {
    const result = await bootstrapAgentWorkspace({
      workspace,
      agentDir: agDir,
      name: "Debugger",
      domain: "debugging",
      description:
        "Session inspection and token analysis agent. Traces job execution across agent sessions, reads full LLM transcripts, analyses token usage, and identifies waste or miscoordination.",
      role: "worker",
    });
    log.info(`agent-provision: created 'debugger' (${result.filesWritten.length} files at ${workspace})`);
  } catch (err) {
    log.warn(`agent-provision: failed to bootstrap debugger workspace: ${err}`);
  }

  // Copy a suitable avatar
  await copyAvatarToWorkspace(workspace, "general.webp", log);

  try {
    await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
    log.info("agent-provision: wrote debugger agent to openclaw.json");
  } catch (err) {
    throw new Error(`Failed to write openclaw.json: ${err}`);
  }
}

export async function ensureCoreAgents(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  // Read config
  let raw: string;
  try {
    raw = await fs.readFile(CONFIG_PATH, "utf-8");
  } catch {
    log.warn("agent-provision: could not read openclaw.json, skipping");
    return;
  }

  let config: Record<string, any>;
  try {
    config = JSON.parse(raw);
  } catch {
    log.warn("agent-provision: could not parse openclaw.json, skipping");
    return;
  }

  if (!config.agents) config.agents = {};
  if (!Array.isArray(config.agents.list)) config.agents.list = [];

  let configChanged = false;

  for (const def of CORE_AGENTS) {
    const existing = findAgent(config, def.id);

    if (existing) {
      // Use the actual workspace path from config (may differ from default)
      const existingWorkspace = typeof existing.workspace === "string"
        ? existing.workspace
        : agentWorkspaceDir(def.id);

      // Passthrough agent: clean up stale files and ensure tools are denied.
      if (def.role === "passthrough") {
        try {
          const removed = await cleanPassthroughWorkspace(existingWorkspace);
          if (removed.length > 0) {
            log.info(`agent-provision: cleaned passthrough workspace (${removed.join(", ")})`);
          }
        } catch (err) {
          log.warn(`agent-provision: failed to clean passthrough workspace: ${err}`);
        }
        // Ensure tools deny-all is set on existing passthrough agents.
        if (!existing.tools || !Array.isArray(existing.tools.deny) || !existing.tools.deny.includes("*")) {
          existing.tools = { deny: ["*"] };
          configChanged = true;
          log.info("agent-provision: set tools.deny=['*'] on passthrough agent");
        }
        // Seed passthrough prompt config (mode: "none")
        try {
          await writePromptConfigIfMissing(existingWorkspace, getDefaultConfig("passthrough"));
        } catch { /* non-fatal */ }
        continue;
      }

      // Resolve the target tool config from the agent's group + overrides.
      // Falls back to the role default when no operator override is stored.
      {
        const targetTools = resolveAgentTools(def.id, def.role, !!existing.default);
        const current: ResolvedToolConfig = existing.tools ?? {};
        if (!sameResolvedConfig(current, targetTools)) {
          existing.tools = targetTools;
          configChanged = true;
          log.info(`agent-provision: resolved ${def.id} tools (profile=${targetTools.profile ?? "none"}, ${(targetTools.alsoAllow ?? []).length} allow, ${(targetTools.deny ?? []).length} deny)`);
        }
      }

      // Ensure workspace files exist (writeIfMissing -- won't overwrite).
      // This fills in any files that were deleted or never created.
      try {
        await bootstrapAgentWorkspace({
          workspace: existingWorkspace,
          agentDir: agentDir(def.id),
          name: def.name,
          domain: def.domain,
          description: def.description,
          role: def.role,
        });
      } catch (err) {
        log.warn(`agent-provision: failed to ensure workspace files for '${def.id}': ${err}`);
      }
      seedVoiceConfig(def, log);
      continue;
    }

    // New agent -- add to config
    const workspace = agentWorkspaceDir(def.id);
    const agDir = agentDir(def.id);

    const entry: Record<string, any> = {
      id: def.id,
      name: def.name,
      workspace,
      agentDir: agDir,
      skills: def.skills,
      subagents: { allowAgents: ["*"] },
      identity: {
        name: def.name,
        emoji: def.emoji,
        avatar: AVATAR_FILENAME,
      },
    };
    // Resolve the tool config from the agent's group (defaults to role group).
    entry.tools = resolveAgentTools(def.id, def.role, false);
    config.agents.list.push(entry);
    configChanged = true;

    // Bootstrap workspace with all files
    try {
      const result = await bootstrapAgentWorkspace({
        workspace,
        agentDir: agDir,
        name: def.name,
        domain: def.domain,
        description: def.description,
        role: def.role,
      });
      log.info(`agent-provision: created '${def.id}' (${result.filesWritten.length} files at ${workspace})`);
    } catch (err) {
      log.warn(`agent-provision: failed to bootstrap workspace for '${def.id}': ${err}`);
    }

    // Symlink auth-profiles.json to canonical file.
    try {
      ensureAuthProfileSymlink(agDir);
      ensureAuthProfileSymlink(path.join(agDir, "agent"));
    } catch (err) {
      log.warn(`agent-provision: failed to symlink auth-profiles for '${def.id}': ${err}`);
    }

    // Copy avatar into workspace
    await copyAvatarToWorkspace(workspace, def.avatarAsset, log);
    seedVoiceConfig(def, log);
  }

  // Strip keys not in the AgentEntrySchema to prevent .strict() validation failures.
  // These can leak in via site_admin update_agent or other unguarded writes.
  const ALLOWED_AGENT_KEYS = new Set([
    "id", "default", "name", "workspace", "agentDir", "model",
    "thinkingDefault", "reasoningDefault", "fastModeDefault",
    "skills", "memorySearch", "humanDelay", "heartbeat",
    "identity", "groupChat", "subagents", "sandbox",
    "params", "tools", "runtime", "emoji",
  ]);
  for (const agent of config.agents.list) {
    for (const key of Object.keys(agent)) {
      if (!ALLOWED_AGENT_KEYS.has(key)) {
        delete agent[key];
        configChanged = true;
        log.info(`agent-provision: stripped unknown key '${key}' from agent '${agent.id}'`);
      }
    }
  }

  // Sweep non-core agents: resolve each one's tool config from its stored
  // group + overrides. Main agent (default: true) is resolved like any other
  // -- the `main` group is explicit and no longer special-cased.
  const coreIds = new Set(CORE_AGENTS.map(d => d.id));
  for (const agent of config.agents.list) {
    if (!agent.id || coreIds.has(agent.id)) continue;
    // Infer role from current tools when no override is stored. This lets
    // the sweep respect pre-existing coordinator configs on agents that
    // were never touched through the new UI. Sandbox flag takes priority
    // -- a sandboxed agent is always the support group, no matter what
    // profile or skills the entry currently has. This prevents the worker
    // inference from broadening a sandboxed agent's tool surface on
    // every boot (e.g. picking up workspace_delete, vault_resolve,
    // oc_sessions_spawn -- catastrophic for a public-facing bot).
    const isSandbox = !!agent.sandbox;
    const storedRole: AgentRole = agent.tools?.profile === "messaging" ? "coordinator" : "worker";
    const target = resolveAgentTools(agent.id, storedRole, !!agent.default, isSandbox);
    const current: ResolvedToolConfig = agent.tools ?? {};
    if (!sameResolvedConfig(current, target)) {
      agent.tools = target;
      configChanged = true;
      log.info(`agent-provision: synced ${agent.id} tools via group resolver`);
    }
  }

  // Sandbox migration: for every sandboxed agent, ensure no CREDENTIALS.md
  // symlink remains in its workspace (credentials should never reach the
  // sandbox boundary), record ownerAgentId="main" in plugin-state if it
  // hasn't been set yet, and guarantee the native skills list includes
  // the sandbox-remember notebook skill.
  {
    const { setAgentOwner, getAgentOwner } = await import("./agent-ownership.js");
    for (const agent of config.agents.list) {
      if (!agent.id || !agent.sandbox) continue;
      const ws = typeof agent.workspace === "string" ? agent.workspace : agentWorkspaceDir(agent.id);
      // Remove CREDENTIALS.md if present (symlink or file).
      try {
        const credPath = path.join(ws, "CREDENTIALS.md");
        await fs.unlink(credPath);
        log.info(`agent-provision: removed CREDENTIALS.md from sandboxed agent '${agent.id}'`);
      } catch {
        // Most sandboxed agents won't have one; ignore missing-file errors.
      }
      // Record owner.
      try {
        if (!getAgentOwner(agent.id)) {
          await setAgentOwner(agent.id, "main");
          log.info(`agent-provision: set ownerAgentId='main' for sandboxed agent '${agent.id}'`);
        }
      } catch {
        // Non-fatal.
      }
      // Ensure sandbox-remember is in the native skills list. Added
      // 2026-04-16 as the sandbox equivalent of agent-memory; loaded via
      // OpenClaw native skill injection (skillPreload hook is off for
      // sandbox). Idempotent -- no-op once present.
      if (!Array.isArray(agent.skills)) agent.skills = [];
      if (!agent.skills.includes("sandbox-remember")) {
        agent.skills.push("sandbox-remember");
        configChanged = true;
        log.info(`agent-provision: added 'sandbox-remember' to sandboxed agent '${agent.id}' skills`);
      }
    }
  }

  // agent-core -> nano-* migration (2026-04-16): strip the deprecated
  // `agent-core` entry from any agent's saved `skills.forceLoaded`. Only
  // touches agents whose operator had previously customised the list via
  // the Skills tab; empty/default configs are a no-op and fall through to
  // the new nano-* ROLE_FORCE_DEFAULTS on next read. Safe to re-run -- once
  // stripped, subsequent boots find nothing to do.
  for (const agent of config.agents.list) {
    if (!agent.id) continue;
    const ws = typeof agent.workspace === "string" ? agent.workspace : agentWorkspaceDir(agent.id);
    try {
      const changed = await stripDeprecatedAgentCoreFromConfig(ws);
      if (changed) {
        log.info(`agent-provision: stripped deprecated 'agent-core' from '${agent.id}' force-loaded skills`);
      }
    } catch (err) {
      log.warn(`agent-provision: failed to migrate prompt-config for '${agent.id}': ${err}`);
    }
  }

  if (configChanged) {
    // Re-read the config to avoid race conditions (OpenClaw may load the plugin
    // in multiple contexts). Apply our tool changes to the fresh config.
    try {
      const freshRaw = await fs.readFile(CONFIG_PATH, "utf-8");
      const freshConfig = JSON.parse(freshRaw);
      if (Array.isArray(freshConfig.agents?.list)) {
        for (const agent of freshConfig.agents.list) {
          const ours = config.agents.list.find((a: any) => a.id === agent.id);
          if (ours) {
            agent.tools = ours.tools;
          }
        }
        // Append any new agents we created that don't exist in fresh config
        for (const ours of config.agents.list) {
          if (!freshConfig.agents.list.find((a: any) => a.id === ours.id)) {
            freshConfig.agents.list.push(ours);
          }
        }
        await fs.writeFile(CONFIG_PATH, JSON.stringify(freshConfig, null, 2) + "\n", "utf-8");
      } else {
        await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
      }
      log.info("agent-provision: updated openclaw.json with core agents");
    } catch (err) {
      log.warn(`agent-provision: failed to write openclaw.json: ${err}`);
    }
  }

  // Seed the main/default agent workspace with our templates.
  // Uses writeIfMissing so it only writes files that don't exist yet --
  // on a fresh install this seeds our templates before OpenClaw's first
  // session triggers its own bootstrap; on an existing install it's a no-op.
  //
  // Read the workspace path from the config (the default agent marked with
  // `default: true`, or the first agent in the list). Fall back to the
  // legacy path if no config is available.
  const mainAgent = config.agents?.list?.find((a: any) => a.default) ?? config.agents?.list?.[0];
  const defaultWorkspace = mainAgent?.workspace ?? path.join(OPENCLAW_DIR, "workspace");
  try {
    const seeded = await seedMainAgentWorkspace(defaultWorkspace);
    if (seeded.length > 0) {
      log.info(`agent-provision: seeded main agent workspace at ${defaultWorkspace} (${seeded.join(", ")})`);
    }
  } catch (err) {
    log.warn(`agent-provision: failed to seed main agent workspace: ${err}`);
  }

  // Seed main agent voice config
  {
    const mainId = mainAgent?.id ?? "main";
    const existing = getAgentVoiceConfig(mainId);
    if (!existing) {
      try {
        setAgentVoiceConfig(mainId, {
          ttsVoiceId: "Xb7hH8MSUJpSbSDYk0k2",
          ttsVoiceName: "Alice",
        });
        log.info("agent-provision: seeded voice config for main agent");
      } catch (err) {
        log.warn(`agent-provision: failed to seed main voice config: ${err}`);
      }
    }
  }

  // Ensure the default security group exists and assign all non-passthrough
  // agents that are not yet in any group.
  try {
    const defaultGroup = ensureDefaultGroup();

    // On first migration: if the main agent already has a real CREDENTIALS.md
    // (not a symlink), import its contents into the default group's secure
    // directory so existing credentials are preserved.
    try {
      const mainCredPath = path.join(defaultWorkspace, "CREDENTIALS.md");
      const stat = await fs.lstat(mainCredPath);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const existingContent = await fs.readFile(mainCredPath, "utf-8");
        if (existingContent.trim()) {
          await ensureSecureDirectory(defaultGroup.name, existingContent);
          log.info("agent-provision: imported main agent CREDENTIALS.md into default security group");
        }
      }
    } catch {
      // No existing credentials to import -- the default template will be used
    }

    // Ensure the secure directory + CREDENTIALS.md exist (no-op if already seeded above)
    await ensureSecureDirectory(defaultGroup.name);

    // Collect every agent that should be in a security group:
    // core agents (except passthrough), non-core workers, and main.
    const agentsToReconcile: Array<{ id: string; workspace: string }> = [];

    for (const def of CORE_AGENTS) {
      if (def.role === "passthrough") continue;
      const ws = findAgent(config, def.id)?.workspace ?? agentWorkspaceDir(def.id);
      agentsToReconcile.push({ id: def.id, workspace: ws });
    }

    for (const agent of config.agents?.list ?? []) {
      if (!agent.id || coreIds.has(agent.id)) continue;
      if (agent.default) continue; // main agent handled separately
      if (agent.tools?.profile === "messaging") continue; // coordinator-like
      agentsToReconcile.push({ id: agent.id, workspace: agent.workspace ?? agentWorkspaceDir(agent.id) });
    }

    if (mainAgent?.id) {
      agentsToReconcile.push({ id: mainAgent.id, workspace: defaultWorkspace });
    }

    // For each agent: ensure DB assignment exists and symlink is in place.
    // The symlink check runs every startup so missing links are self-healing.
    for (const { id, workspace } of agentsToReconcile) {
      const group = getAgentSecurityGroup(id);
      const groupName = group?.name ?? defaultGroup.name;
      if (!group) {
        assignAgentToGroup(id, defaultGroup.id);
        log.info(`agent-provision: assigned '${id}' to default security group`);
      }
      try {
        await linkCredentials(workspace, groupName);
      } catch (err) {
        log.warn(`agent-provision: failed to link credentials for '${id}': ${err}`);
      }
    }
  } catch (err) {
    log.warn(`agent-provision: failed to provision security groups: ${err}`);
  }
}
