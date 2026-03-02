/**
 * Agent provisioning -- ensures core planner agents exist on plugin startup.
 *
 * Call `ensurePlannerAgents(logger)` from plugin register().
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
import { bootstrapAgentWorkspace } from "./agent-workspace-bootstrap.js";

const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");

const AVATAR_FILENAME = "avatar.webp";

type PlannerDef = {
  id: string;
  name: string;
  domain: string;
  description: string;
  skills: string[];
  /** Filename inside plugin/assets/avatars/ */
  avatarAsset: string;
  emoji: string;
};

const CORE_PLANNERS: PlannerDef[] = [
  {
    id: "planner",
    name: "Planner",
    domain: "general",
    description:
      "General-purpose planner agent. Handles any job that does not fit a specialist domain. Analyses objectives, breaks work into phases, and produces structured plans.",
    skills: ["job-planner"],
    avatarAsset: "planner.png",
    emoji: "📋",
  },
  {
    id: "planner-code",
    name: "Code Planner",
    domain: "code",
    description:
      "Specialist planner for software engineering tasks. Analyses codebase architecture, identifies dependencies, designs implementation phases, and plans testing strategy.",
    skills: ["job-planner", "job-planner-code"],
    avatarAsset: "coder.png",
    emoji: "💻",
  },
  {
    id: "planner-research",
    name: "Research Planner",
    domain: "research",
    description:
      "Specialist planner for research and analysis tasks. Designs research methodology, evaluates sources, structures information gathering, and plans synthesis.",
    skills: ["job-planner", "job-planner-research"],
    avatarAsset: "research-planner.png",
    emoji: "🔍",
  },
  {
    id: "planner-creative",
    name: "Creative Planner",
    domain: "creative",
    description:
      "Specialist planner for creative and content tasks. Analyses audience, defines tone and format, structures creative workflows, and plans review cycles.",
    skills: ["job-planner", "job-planner-creative"],
    avatarAsset: "creative-planner.png",
    emoji: "🎨",
  },
];

function agentWorkspaceDir(agentId: string): string {
  return path.join(OPENCLAW_DIR, "workspaces", agentId);
}

function agentDir(agentId: string): string {
  return path.join(OPENCLAW_DIR, "agents", agentId);
}

function findAgent(config: Record<string, any>, agentId: string): boolean {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return false;
  return list.some((a: any) => a.id === agentId);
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

export async function ensurePlannerAgents(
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

  for (const def of CORE_PLANNERS) {
    // Skip if agent already registered
    if (findAgent(config, def.id)) continue;

    const workspace = agentWorkspaceDir(def.id);
    const agDir = agentDir(def.id);

    // Add to config (with identity)
    config.agents.list.push({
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
    });
    configChanged = true;

    // Bootstrap workspace with all files
    try {
      const result = await bootstrapAgentWorkspace({
        workspace,
        agentDir: agDir,
        name: def.name,
        domain: def.domain,
        description: def.description,
      });
      log.info(`agent-provision: created '${def.id}' (${result.filesWritten.length} files at ${workspace})`);
    } catch (err) {
      log.warn(`agent-provision: failed to bootstrap workspace for '${def.id}': ${err}`);
    }

    // Copy avatar into workspace
    await copyAvatarToWorkspace(workspace, def.avatarAsset, log);
  }

  if (configChanged) {
    try {
      await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
      log.info("agent-provision: updated openclaw.json with planner agents");
    } catch (err) {
      log.warn(`agent-provision: failed to write openclaw.json: ${err}`);
    }
  }
}
