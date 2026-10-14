import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";

export type PlayerOneAgentConfig = {
  id?: string;
  name?: string;
  workspace?: string;
  identity?: {
    name?: string;
    theme?: string;
    emoji?: string;
    avatar?: string;
  };
};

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

export function loadPlayerOneConfig(configPath: string): PlayerOneConfigLite {
  const raw = fs.readFileSync(configPath, "utf8");
  return JSON5.parse(raw) as PlayerOneConfigLite;
}

export function resolveAgentIds(config: PlayerOneConfigLite): string[] {
  const ids = new Set<string>(["main"]);
  for (const entry of config.agents?.list ?? []) {
    const id = entry.id?.trim().toLowerCase();
    if (id) ids.add(id);
  }
  return [...ids];
}

export function resolveAgentWorkspaceDir(params: {
  config: PlayerOneConfigLite;
  stateDir: string;
  agentId: string;
}): string {
  const { config, stateDir, agentId } = params;
  const normalized = agentId.trim().toLowerCase();
  const explicit = config.agents?.list?.find((entry) => entry.id?.trim().toLowerCase() === normalized)?.workspace?.trim();
  if (explicit) return path.resolve(explicit);
  if (normalized === "main") {
    const fallback = config.agents?.defaults?.workspace?.trim();
    if (fallback) return path.resolve(fallback);
  }
  return path.join(stateDir, `workspace-${normalized}`);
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
