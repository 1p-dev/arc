import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import {
  resolveAgentWorkspaceDir as resolveGatewayAgentWorkspaceDir,
  resolveDefaultAgentId as resolveGatewayDefaultAgentId,
} from "openclaw/plugin-sdk/agent-runtime";

import { composeAgentsIntoConfig } from "openclaw/plugin-sdk/easy-config";
import { getConfigPath } from "openclaw/plugin-sdk/easy-paths";

type AgentEntry = {
  id?: string;
  default?: boolean;
  workspace?: string;
};

type WorkspaceResolutionOptions = {
  /** Workspace already resolved by EasyClaw for the current run. */
  runtimeWorkspaceDir?: unknown;
  /** Composed runtime config, when the caller already holds it. */
  config?: unknown;
};

function usableWorkspace(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asConfig(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" ? (value as Record<string, any>) : undefined;
}

function findAgentEntry(config: unknown, agentId: string): AgentEntry | undefined {
  const list = asConfig(config)?.agents?.list;
  if (!Array.isArray(list)) return undefined;
  const target = agentId.trim().toLowerCase();
  return list.find(
    (entry: AgentEntry) =>
      typeof entry?.id === "string" && entry.id.trim().toLowerCase() === target,
  );
}

function workspaceFromConfig(config: unknown, agentId: string): string | undefined {
  const cfg = asConfig(config);
  if (!cfg || !findAgentEntry(cfg, agentId)) return undefined;
  return resolveGatewayAgentWorkspaceDir(cfg as any, agentId);
}

function composeDiskConfig(raw: string): Record<string, any> {
  return composeAgentsIntoConfig(JSON.parse(raw));
}

/**
 * Resolve an existing agent's workspace synchronously.
 *
 * A runtime-resolved workspace is strongest. Otherwise the agent registration
 * is authoritative, including custom and shared paths. The final fallback is
 * delegated to EasyClaw's own resolver so the plugin cannot invent a second
 * workspace when a registration is missing or incomplete.
 */
export function resolveAgentWorkspaceDirSync(
  agentId: string,
  options: WorkspaceResolutionOptions = {},
): string {
  const runtimeWorkspace = usableWorkspace(options.runtimeWorkspaceDir);
  if (runtimeWorkspace) return runtimeWorkspace;

  const suppliedWorkspace = workspaceFromConfig(options.config, agentId);
  if (suppliedWorkspace) return suppliedWorkspace;

  let fallbackConfig = asConfig(options.config) ?? {};
  try {
    const config = composeDiskConfig(fs.readFileSync(getConfigPath(), "utf-8"));
    fallbackConfig = config;
    const registeredWorkspace = workspaceFromConfig(config, agentId);
    if (registeredWorkspace) return registeredWorkspace;
  } catch {
    /* fall through to EasyClaw's canonical fallback */
  }

  return resolveGatewayAgentWorkspaceDir(fallbackConfig as any, agentId);
}

/** Async counterpart to resolveAgentWorkspaceDirSync. */
export async function resolveAgentWorkspaceDir(
  agentId: string,
  options: WorkspaceResolutionOptions = {},
): Promise<string> {
  const runtimeWorkspace = usableWorkspace(options.runtimeWorkspaceDir);
  if (runtimeWorkspace) return runtimeWorkspace;

  const suppliedWorkspace = workspaceFromConfig(options.config, agentId);
  if (suppliedWorkspace) return suppliedWorkspace;

  let fallbackConfig = asConfig(options.config) ?? {};
  try {
    const config = composeDiskConfig(await fsp.readFile(getConfigPath(), "utf-8"));
    fallbackConfig = config;
    const registeredWorkspace = workspaceFromConfig(config, agentId);
    if (registeredWorkspace) return registeredWorkspace;
  } catch {
    /* fall through to EasyClaw's canonical fallback */
  }

  return resolveGatewayAgentWorkspaceDir(fallbackConfig as any, agentId);
}

/** Resolve the configured default agent id from a composed runtime config. */
export function resolveDefaultAgentId(config: unknown): string {
  return resolveGatewayDefaultAgentId((asConfig(config) ?? {}) as any);
}

/** Resolve the default agent's registered workspace. */
export function resolveDefaultAgentWorkspaceDirSync(config?: unknown): string {
  let resolvedConfig = asConfig(config);
  if (!Array.isArray(resolvedConfig?.agents?.list)) {
    try {
      resolvedConfig = composeDiskConfig(fs.readFileSync(getConfigPath(), "utf-8"));
    } catch {
      /* resolve from the supplied config or EasyClaw defaults below */
    }
  }
  const agentId = resolveDefaultAgentId(resolvedConfig);
  return resolveAgentWorkspaceDirSync(agentId, { config: resolvedConfig });
}

/** Read the current composed registration roster and its workspace paths. */
export async function listConfiguredAgentWorkspaces(): Promise<
  Array<{ agentId: string; workspaceDir: string }>
> {
  try {
    const config = composeDiskConfig(await fsp.readFile(getConfigPath(), "utf-8"));
    const list = config?.agents?.list;
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry: AgentEntry) => {
      if (typeof entry?.id !== "string" || !entry.id) return [];
      const workspaceDir = resolveGatewayAgentWorkspaceDir(config as any, entry.id);
      return [{ agentId: entry.id, workspaceDir }];
    });
  } catch {
    return [];
  }
}
