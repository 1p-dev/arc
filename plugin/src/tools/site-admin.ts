/**
 * Tool: site_admin
 *
 * Swiss-army knife for the main agent to manage site configuration:
 * list agents, update agent identity/skills, read config sections, etc.
 *
 * All operations read/write ~/.openclaw/openclaw.json.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";

const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");

type Action = "list_agents" | "get_agent" | "update_agent" | "get_config" | "restart";

const SiteAdminInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["list_agents", "get_agent", "update_agent", "get_config", "restart"],
      description:
        "Action to perform. list_agents: show all agents with their config. get_agent: get a single agent's full config. update_agent: change agent identity, skills, or other fields. get_config: read a top-level config section. restart: restart the gateway (e.g. after config changes or onboarding).",
    },
    agentId: {
      type: "string",
      description: "Agent ID (required for get_agent and update_agent).",
    },
    updates: {
      type: "object",
      description:
        "Fields to update on the agent (for update_agent). Supports nested paths: identity.name, identity.emoji, identity.avatar, identity.theme, skills (array), tools.profile, tools.alsoAllow (array). Only provided fields are changed.",
      properties: {
        name: { type: "string", description: "Display name for the agent." },
        "identity.name": { type: "string", description: "Identity name (shown in chat)." },
        "identity.emoji": { type: "string", description: "Emoji shown next to agent name." },
        "identity.avatar": { type: "string", description: "Avatar filename (e.g. avatar.webp)." },
        "identity.theme": { type: "string", description: "Theme colour or style." },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Provision skills list (replaces existing).",
        },
        "tools.profile": { type: "string", description: "Tools profile (e.g. coding)." },
        "tools.alsoAllow": {
          type: "array",
          items: { type: "string" },
          description: "Additional allowed tool groups.",
        },
      },
    },
    section: {
      type: "string",
      description: "Top-level config key to read (for get_config). e.g. 'agents', 'tools', 'skills'.",
    },
  },
} as const;

async function readConfig(): Promise<Record<string, any> | null> {
  try {
    return JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
  } catch {
    return null;
  }
}

async function writeConfig(config: Record<string, any>): Promise<void> {
  await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  return list.find((a: any) => a.id === agentId) ?? null;
}

function summariseAgent(a: Record<string, any>): Record<string, any> {
  return {
    id: a.id,
    name: a.name ?? a.identity?.name ?? a.id,
    emoji: a.identity?.emoji ?? "",
    avatar: a.identity?.avatar ?? "",
    domain: a.domain ?? "",
    skills: a.skills ?? [],
    workspace: a.workspace ?? "",
    model: a.model?.primary || null,
  };
}

// Keys allowed by the openclaw.json AgentEntrySchema (.strict()).
// Nested paths (e.g. "identity.emoji") are allowed when the root key is here.
const ALLOWED_AGENT_KEYS = new Set([
  "id", "default", "name", "workspace", "agentDir", "model",
  "thinkingDefault", "reasoningDefault", "fastModeDefault",
  "skills", "memorySearch", "humanDelay", "heartbeat",
  "identity", "groupChat", "subagents", "sandbox",
  "params", "tools", "runtime", "emoji",
]);

function applyUpdates(agent: Record<string, any>, updates: Record<string, any>): string[] {
  const changed: string[] = [];

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined || value === null) continue;

    if (key.includes(".")) {
      // Nested path like "identity.emoji"
      const parts = key.split(".");
      let target = agent;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!target[parts[i]] || typeof target[parts[i]] !== "object") {
          target[parts[i]] = {};
        }
        target = target[parts[i]];
      }
      const leaf = parts[parts.length - 1];
      if (target[leaf] !== value) {
        target[leaf] = value;
        changed.push(key);
      }
    } else {
      // Top-level field
      if (agent[key] !== value) {
        agent[key] = value;
        changed.push(key);
      }
    }
  }

  return changed;
}

function ok(data: any) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(error: string, message?: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error, message }) }] };
}

export function createSiteAdminTool() {
  return {
    name: "site_admin",
    label: "Site Administration",
    description:
      "Manage site configuration: agents, identity, skills, and tools.",
    parameters: SiteAdminInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as Action;
      const agentId = params.agentId as string | undefined;
      const updates = params.updates as Record<string, any> | undefined;
      const section = params.section as string | undefined;

      const config = await readConfig();
      if (!config) return err("config_not_found", "Could not read ~/.openclaw/openclaw.json");

      switch (action) {
        case "list_agents": {
          const agents = config?.agents?.list;
          if (!Array.isArray(agents) || agents.length === 0) {
            return ok({ agents: [], message: "No agents configured." });
          }
          return ok({ agents: agents.map(summariseAgent) });
        }

        case "get_agent": {
          if (!agentId) return err("missing_param", "agentId is required for get_agent");
          const agent = findAgent(config, agentId);
          if (!agent) return err("agent_not_found", `No agent with id '${agentId}'`);
          return ok({ agent });
        }

        case "update_agent": {
          if (!agentId) return err("missing_param", "agentId is required for update_agent");
          if (!updates || Object.keys(updates).length === 0) {
            return err("missing_param", "updates object is required and must not be empty");
          }
          const agent = findAgent(config, agentId);
          if (!agent) return err("agent_not_found", `No agent with id '${agentId}'`);

          // Filter out keys not in the config schema before applying
          const rejected: string[] = [];
          const safeUpdates: Record<string, any> = {};
          for (const [key, value] of Object.entries(updates)) {
            const rootKey = key.includes(".") ? key.split(".")[0] : key;
            if (ALLOWED_AGENT_KEYS.has(rootKey)) {
              safeUpdates[key] = value;
            } else {
              rejected.push(key);
            }
          }

          const changed = applyUpdates(agent, safeUpdates);
          if (changed.length === 0 && rejected.length === 0) {
            return ok({ agentId, changed: [], message: "No changes needed -- values already match." });
          }

          if (changed.length > 0) {
            try {
              await writeConfig(config);
            } catch (e: any) {
              return err("write_failed", e.message);
            }
          }

          const parts = [`Updated ${changed.length} field(s).`];
          if (rejected.length > 0) parts.push(`Rejected ${rejected.length} unknown key(s): ${rejected.join(", ")}.`);
          if (changed.length > 0) parts.push("Gateway restart may be needed for some changes to take effect.");
          return ok({ agentId, changed, rejected, message: parts.join(" ") });
        }

        case "get_config": {
          if (!section) return err("missing_param", "section is required for get_config");
          const value = config[section];
          if (value === undefined) {
            return ok({ section, exists: false, message: `No '${section}' key in config.` });
          }
          return ok({ section, value });
        }

        case "restart": {
          // Write an env var change to trigger the config file watcher restart.
          // The response is returned before the restart kills the process.
          if (!config.env) config.env = {};
          if (!config.env.vars) config.env.vars = {};
          config.env.vars.OPENCLAW_RESTART_AT = new Date().toISOString();
          try {
            await writeConfig(config);
          } catch (e: any) {
            return err("write_failed", e.message);
          }
          return ok({ restarting: true, message: "Gateway restart triggered." });
        }

        default:
          return err("unknown_action", `Unknown action '${action}'`);
      }
    },
  };
}
