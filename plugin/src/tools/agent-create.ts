import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { AgentCreateInput } from "../tool-schemas.js";
import { bootstrapAgentWorkspace } from "../agent-workspace-bootstrap.js";
import { avatarAssetsDir, WORKER_PLUGIN_TOOLS } from "../agent-provision.js";
import { ensureNamedWorkspaceForLocalPath } from "./workspace-manager.js";
import { getDb } from "../db.js";
import { registerAgent } from "../agent-registry.js";
import { persistPreloadSkills, persistAgentProfile } from "./debug-utils.js";
import { ensureDefaultGroup, assignAgentToGroup, linkCredentials } from "../security-groups.js";

const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");
const AVATAR_FILENAME = "avatar.webp";

/** Map domain to a bundled avatar asset filename. Falls back to planner.png. */
const DOMAIN_AVATAR: Record<string, string> = {
  code: "coder.webp",
  research: "researcher.webp",
  creative: "creative.webp",
  sysadmin: "sysadmin.webp",
  writing: "writer.webp",
};

const DOMAIN_EMOJI: Record<string, string> = {
  code: "💻",
  research: "🔍",
  creative: "🎨",
  sysadmin: "🛠️",
  writing: "✍️",
};

async function copyAvatarToWorkspace(workspace: string, domain: string): Promise<boolean> {
  const assetFile = DOMAIN_AVATAR[domain] || "general.webp";
  const src = path.join(avatarAssetsDir(), assetFile);
  const dest = path.join(workspace, AVATAR_FILENAME);
  try {
    await fs.access(dest);
    return false;
  } catch {
    // doesn't exist, proceed
  }
  try {
    await fs.mkdir(workspace, { recursive: true });
    await fs.copyFile(src, dest);
    return true;
  } catch {
    return false;
  }
}

function agentWorkspaceDir(agentId: string): string {
  return path.join(OPENCLAW_DIR, "workspaces", agentId);
}

function agentDir(agentId: string): string {
  return path.join(OPENCLAW_DIR, "agents", agentId);
}

async function readConfigOrNull(): Promise<Record<string, any> | null> {
  try {
    const raw = await fs.readFile(CONFIG_PATH, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  return list.find((a: any) => a.id === agentId) ?? null;
}

export function createAgentCreateTool() {
  return {
    name: "agent_create",
    label: "Create Agent",
    description:
      "Provision a new OpenClaw agent with its own workspace, bootstrap files, and Engram memory. Use for creating specialist agents or other autonomous agents.",
    parameters: AgentCreateInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId, name, domain, description, strengths, skills, preloadSkills } = params as {
        agentId: string;
        name: string;
        domain: string;
        description?: string;
        strengths?: string;
        skills?: string[];
        preloadSkills?: string[];
      };

      // Validate agent ID
      const normalised = agentId.toLowerCase().replace(/[^a-z0-9-]/g, "-");
      if (normalised === "default") {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "reserved_id", message: "'default' is a reserved agent ID." }) }],
        };
      }

      // Read config
      const config = await readConfigOrNull();
      if (!config) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "config_not_found", message: "Could not read ~/.openclaw/openclaw.json" }) }],
        };
      }

      const workspace = agentWorkspaceDir(normalised);
      const agDir = agentDir(normalised);

      // Check if agent already exists
      const existing = findAgent(config, normalised);
      if (existing) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              agentId: normalised,
              workspace: existing.workspace || workspace,
              agentDir: existing.agentDir || agDir,
              created: false,
              message: `Agent '${normalised}' already exists.`,
            }, null, 2),
          }],
        };
      }

      // --- a) Write agent config ---
      if (!config.agents) config.agents = {};
      if (!Array.isArray(config.agents.list)) config.agents.list = [];

      const skillList = skills?.length
        ? skills
        : ["job-worker", `job-worker-${domain}`];

      const emoji = DOMAIN_EMOJI[domain] || "📋";

      const resolvedPreloadSkills = preloadSkills ?? [`job-worker-${domain}`];

      // --- b) Register in the capability registry ---
      registerAgent({
        agentId: normalised,
        name,
        domain,
        role: "worker",
        capabilities: [`${domain}-specialist`],
        strengths: strengths ?? description ?? `Specialist in ${domain} tasks.`,
        antiPatterns: [],
        preloadSkills: resolvedPreloadSkills,
      });

      // Persist profile + preloadSkills to plugin-state.json (NOT openclaw.json -- validator rejects unknown keys)
      await persistAgentProfile({
        agentId: normalised,
        name,
        domain,
        role: "worker",
        capabilities: [`${domain}-specialist`],
        strengths: strengths ?? description ?? `Specialist in ${domain} tasks.`,
        antiPatterns: [],
        preloadSkills: resolvedPreloadSkills,
      });
      await persistPreloadSkills(normalised, resolvedPreloadSkills);

      // --- c) Bootstrap workspace with all files + Engram ---
      const result = await bootstrapAgentWorkspace({
        workspace,
        agentDir: agDir,
        name,
        domain,
        description,
      });

      // --- d) Copy avatar into workspace ---
      const avatarCopied = await copyAvatarToWorkspace(workspace, domain);
      if (avatarCopied) result.filesWritten.push(AVATAR_FILENAME);

      // --- e) Register as named workspaces (agent working dir + config dir) ---
      try {
        const db = getDb();
        const now = new Date().toISOString();

        // Agent working directory (kind = "agent")
        const ws = await ensureNamedWorkspaceForLocalPath({
          localPath: workspace,
          name,
          description: `Workspace for the ${name} agent`,
        });
        db.prepare("UPDATE workspaces SET agentId = ?, kind = 'agent', updatedAt = ? WHERE id = ?").run(
          normalised, now, ws.id,
        );

        // Agent config directory (kind = "files")
        const filesWs = await ensureNamedWorkspaceForLocalPath({
          localPath: agDir,
          name: `${name} (Files)`,
          description: `Config files for the ${name} agent`,
        });
        db.prepare("UPDATE workspaces SET agentId = ?, kind = 'files', updatedAt = ? WHERE id = ?").run(
          normalised, now, filesWs.id,
        );
      } catch {
        // Non-fatal: workspace registration failure should not block agent creation
      }

      // --- f) Assign to default security group ---
      try {
        const defaultGroup = ensureDefaultGroup();
        assignAgentToGroup(normalised, defaultGroup.id);
        await linkCredentials(workspace, defaultGroup.name);
      } catch {
        // Non-fatal
      }

      // --- g) Write config LAST -- this triggers gateway restart via file watcher,
      // so everything above must complete before this point ---
      config.agents.list.push({
        id: normalised,
        name,
        workspace,
        agentDir: agDir,
        skills: skillList,
        tools: { profile: "coding", alsoAllow: ["web_search", "web_fetch", "browser", "message", "agents_list", ...WORKER_PLUGIN_TOOLS] },
        subagents: { allowAgents: ["*"] },
        identity: {
          name,
          emoji,
          avatar: AVATAR_FILENAME,
        },
      });

      await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            agentId: normalised,
            workspace,
            agentDir: agDir,
            created: true,
            skills: skillList,
            filesWritten: result.filesWritten,
            message: `Agent '${normalised}' created with ${result.filesWritten.length} workspace files and Engram. Gateway restart required for the agent to become active.`,
          }, null, 2),
        }],
      };
    },
  };
}
