import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import type { AgentRosterEntry, RegisteredAgent } from "./agent-roster.js";

export type PlayerOneAgentConfig = AgentRosterEntry;

export type PlayerOneConfigLite = {
  session?: {
    store?: string;
  };
  skills?: {
    load?: {
      extraDirs?: string[];
    };
  };
  agents?: {
    defaults?: {
      workspace?: string;
    };
    list?: PlayerOneAgentConfig[];
  };
};

/**
 * Throws `player_one_config_unreadable:<code>`, never the parser's own message,
 * which can quote the file and would land in a run's error text.
 */
export function loadPlayerOneConfig(configPath: string): PlayerOneConfigLite {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    throw new Error(`player_one_config_unreadable:${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
  }
  try {
    return JSON5.parse(raw) as PlayerOneConfigLite;
  } catch {
    throw new Error("player_one_config_unreadable:invalid_json5");
  }
}

/**
 * An agent's workspace: its own `workspace`, else `agents.defaults.workspace`
 * for the DEFAULT agent (the runtime's rule, which is not always `main`), else
 * `<stateDir>/workspace-<id>`.
 */
export function resolveAgentWorkspaceDir(params: {
  config: PlayerOneConfigLite;
  stateDir: string;
  agent: RegisteredAgent;
  defaultAgentId: string;
}): string {
  const { config, stateDir, agent } = params;
  const explicit = typeof agent.entry.workspace === "string" ? agent.entry.workspace.trim() : "";
  if (explicit) return path.resolve(explicit);
  if (agent.id === params.defaultAgentId) {
    const fallback = config.agents?.defaults?.workspace?.trim();
    if (fallback) return path.resolve(fallback);
  }
  return path.join(stateDir, `workspace-${agent.id}`);
}

export function resolveSessionStorePath(params: {
  config: PlayerOneConfigLite;
  stateDir: string;
  agentId: string;
}): string {
  const store = params.config.session?.store?.trim();
  const agentId = params.agentId.trim().toLowerCase();
  if (!store) {
    return path.join(params.stateDir, "agents", agentId, "sessions", "sessions.json");
  }
  if (store.includes("{agentId}")) {
    return path.resolve(store.replaceAll("{agentId}", agentId));
  }
  return path.resolve(store);
}
