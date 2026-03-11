/**
 * Agent provisioning -- ensures core agents exist on plugin startup.
 *
 * Call `ensureCoreAgents(logger)` from plugin register().
 * This creates agent entries in openclaw.json and bootstraps their workspaces
 * with all standard files (AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md,
 * USER.md, HEARTBEAT.md) plus Engram directory structure.
 *
 * Idempotent: skips agents that already exist in config. Existing workspace
 * files are never overwritten.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { bootstrapAgentWorkspace, cleanPassthroughWorkspace, seedMainAgentWorkspace, type AgentRole } from "./agent-workspace-bootstrap.js";
import { ensureDefaultGroup, getAgentSecurityGroup, assignAgentToGroup, linkCredentials } from "./security-groups.js";

const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");

const AVATAR_FILENAME = "avatar.webp";

/** Fold/search management tools -- only available to the full (main) profile. */
export const MANAGEMENT_TOOLS: string[] = [
  "fold_status", "fold_stats", "fold_attach", "fold_detach", "fold_reindex",  // fold management
  "search_index_status", "search_reindex",                                     // search management
];

/** Tools denied for coordinator agents -- they delegate all file/shell work to sub-agents. */
const COORDINATOR_DENIED_TOOLS: string[] = [
  "Read", "Write", "Edit",           // file ops
  "exec", "process",                  // shell ops
  "browser", "image",                 // not coordinator work
  "agent_create", "avatar_set", "site_admin",  // provisioning
  ...MANAGEMENT_TOOLS,
];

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
  },
  {
    id: "general",
    name: "General",
    domain: "general",
    description:
      "General-purpose agent. Handles any task that does not fit a specialist domain. Versatile worker that can plan, execute, and adapt to a wide range of objectives.",
    skills: ["job-worker", "skill-catalogue-worker"],
    avatarAsset: "planner.webp",
    emoji: "📋",
    role: "worker",
  },
  {
    id: "coder",
    name: "Coder",
    domain: "code",
    description:
      "Software engineering agent. Writes, reviews, refactors, and tests code. Understands architecture, dependencies, build systems, and deployment pipelines.",
    skills: ["job-worker", "job-worker-code", "skill-catalogue-worker"],
    avatarAsset: "full-stack-dev.webp",
    emoji: "💻",
    role: "worker",
  },
  {
    id: "researcher",
    name: "Researcher",
    domain: "research",
    description:
      "Research and analysis agent. Investigates topics, evaluates sources, compares options, synthesises findings, and produces structured reports.",
    skills: ["job-worker", "job-worker-research", "skill-catalogue-worker"],
    avatarAsset: "research-planner.webp",
    emoji: "🔍",
    role: "worker",
  },
  {
    id: "designer",
    name: "Designer",
    domain: "creative",
    description:
      "Frontend design and aesthetics agent. Builds distinctive, production-grade interfaces with function first and exceptional visual quality. Handles UI components, pages, layouts, and any task requiring design judgement -- always functional before beautiful.",
    skills: ["job-worker", "job-worker-creative", "frontend-design", "laws-of-ux", "skill-catalogue-worker"],
    avatarAsset: "creative-planner.webp",
    emoji: "🎨",
    role: "worker",
  },
  {
    id: "sysadmin",
    name: "Sysadmin",
    domain: "sysadmin",
    description:
      "Systems administration agent. Handles server administration, deployments, DNS, networking, CI/CD pipelines, compilation, monitoring, containers, and infrastructure security.",
    skills: ["job-worker", "job-worker-sysadmin", "skill-catalogue-worker"],
    avatarAsset: "coder.webp",
    emoji: "🛠️",
    role: "worker",
  },
  {
    id: "writer",
    name: "Writer",
    domain: "writing",
    description:
      "Technical writing and documentation agent. Produces guides, reports, documentation, articles, and structured content. Prioritises clarity and accuracy.",
    skills: ["job-worker", "job-worker-writing", "skill-catalogue-worker"],
    avatarAsset: "writer.webp",
    emoji: "✍️",
    role: "worker",
  },
  {
    id: "passthrough",
    name: "Passthrough",
    domain: "utility",
    description:
      "Pure LLM relay with no system prompt or tools. Used internally for provider credential testing.",
    skills: [],
    avatarAsset: "planner.webp",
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
    tools: { profile: "coding", alsoAllow: ["group:plugins", "web_search", "web_fetch", "browser", "message", "agents_list"], deny: MANAGEMENT_TOOLS },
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
  await copyAvatarToWorkspace(workspace, "planner.webp", log);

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
        continue;
      }

      // Migrate tools.deny for existing agents:
      // - coordinator: deny file/shell/provisioning + management tools
      // - workers: deny management tools only
      {
        const targetDeny = def.role === "coordinator" ? COORDINATOR_DENIED_TOOLS : MANAGEMENT_TOOLS;
        const currentDeny = Array.isArray(existing.tools?.deny) ? existing.tools.deny : [];
        const missingDeny = targetDeny.filter(t => !currentDeny.includes(t));
        if (missingDeny.length > 0) {
          if (!existing.tools) existing.tools = {};
          existing.tools.deny = [...currentDeny, ...missingDeny];
          // Remove 'browser' from coordinator's alsoAllow if present
          if (def.role === "coordinator" && Array.isArray(existing.tools.alsoAllow)) {
            existing.tools.alsoAllow = existing.tools.alsoAllow.filter((t: string) => t !== "browser");
          }
          configChanged = true;
          log.info(`agent-provision: set ${def.id} tools.deny=[${existing.tools.deny.join(", ")}]`);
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
    // Tool profiles per role:
    // - passthrough: no tools at all
    // - coordinator: coding profile minus file/shell/provisioning/management tools
    // - workers: coding profile minus management tools (search/query only)
    // - main (full): gets everything (no deny list set here; main is not provisioned via CORE_AGENTS)
    if (def.role === "passthrough") {
      entry.tools = { deny: ["*"] };
    } else if (def.role === "coordinator") {
      entry.tools = {
        profile: "coding",
        alsoAllow: ["group:plugins", "web_search", "web_fetch", "message", "agents_list"],
        deny: COORDINATOR_DENIED_TOOLS,
      };
    } else {
      entry.tools = {
        profile: "coding",
        alsoAllow: ["group:plugins", "web_search", "web_fetch", "browser", "message", "agents_list"],
        deny: MANAGEMENT_TOOLS,
      };
    }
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

    // Copy avatar into workspace
    await copyAvatarToWorkspace(workspace, def.avatarAsset, log);
  }

  // Sweep all non-core agents: any agent with profile=coding should deny management tools.
  // This catches dynamically-created agents (agent_create) and manually added ones.
  const coreIds = new Set(CORE_AGENTS.map(d => d.id));
  for (const agent of config.agents.list) {
    if (!agent.id || coreIds.has(agent.id)) continue;
    if (agent.tools?.profile !== "coding") continue;
    // Skip the default/main agent (no deny list)
    if (agent.default) continue;
    const currentDeny = Array.isArray(agent.tools?.deny) ? agent.tools.deny : [];
    const missingDeny = MANAGEMENT_TOOLS.filter(t => !currentDeny.includes(t));
    if (missingDeny.length > 0) {
      agent.tools.deny = [...currentDeny, ...missingDeny];
      configChanged = true;
      log.info(`agent-provision: set ${agent.id} tools.deny=[${agent.tools.deny.join(", ")}]`);
    }
  }

  if (configChanged) {
    try {
      await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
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

  // Ensure the default security group exists and assign all non-passthrough
  // agents that are not yet in any group.
  try {
    const defaultGroup = ensureDefaultGroup();
    for (const def of CORE_AGENTS) {
      if (def.role === "passthrough") continue;
      const existing = getAgentSecurityGroup(def.id);
      if (!existing) {
        assignAgentToGroup(def.id, defaultGroup.id);
        const ws = findAgent(config, def.id)?.workspace ?? agentWorkspaceDir(def.id);
        try {
          await linkCredentials(ws, defaultGroup.name);
        } catch (err) {
          log.warn(`agent-provision: failed to link credentials for '${def.id}': ${err}`);
        }
        log.info(`agent-provision: assigned '${def.id}' to default security group`);
      }
    }
    // Also assign the main/default agent if not already assigned
    if (mainAgent?.id) {
      const mainExisting = getAgentSecurityGroup(mainAgent.id);
      if (!mainExisting) {
        assignAgentToGroup(mainAgent.id, defaultGroup.id);
        try {
          await linkCredentials(defaultWorkspace, defaultGroup.name);
        } catch (err) {
          log.warn(`agent-provision: failed to link credentials for main agent: ${err}`);
        }
        log.info(`agent-provision: assigned main agent to default security group`);
      }
    }
  } catch (err) {
    log.warn(`agent-provision: failed to provision security groups: ${err}`);
  }
}
