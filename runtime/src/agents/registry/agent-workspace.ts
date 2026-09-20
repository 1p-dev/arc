/**
 * THE authority on where an existing agent's workspace is.
 *
 * Not "a" resolver: a single one, on purpose. File-backed registrations can
 * carry custom or shared workspace paths, and before 2026-07-31 several call
 * sites rebuilt `<workspaces>/<agentId>` from the id instead, so a stale
 * conventional directory could supply an agent's prompt files or receive its
 * writes while `agent.json.workspace` pointed somewhere else. The fix was to
 * have one resolver and route every consumer through it.
 *
 * The order is the whole contract: the runtime-resolved workspace for the
 * current run, then a supplied composed config, then a fresh disk config
 * composed with the per-agent registration files, then -- and only then --
 * the runtime's own canonical fallback for an unregistered or incomplete
 * agent.
 *
 * `agent-scope.ts` exports `resolveAgentWorkspaceDir` and
 * `resolveDefaultAgentId` under the same names. Those are STEP FOUR, not
 * this. Calling them directly for an agent that might be registered is the
 * shadow-path bug, so they are imported here under `...Runtime...` aliases to
 * keep the distinction visible at every use.
 *
 * Moved out of `plugin/src/agent-workspace.ts` by chunk 13; plugin code
 * reaches it through `easy/plugin-sdk/easy-agent-workspace`.
 */
import { IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL, isImportedAgentId } from "../policy/imported-agents.js";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import {
  resolveAgentWorkspaceDir as resolveGatewayAgentWorkspaceDir,
  resolveDefaultAgentId as resolveGatewayDefaultAgentId,
} from "../agent-scope.js";

type AgentEntry = {
  id?: string;
  default?: boolean;
  workspace?: string;
};

type WorkspaceResolutionOptions = {
  /** Workspace already resolved by Easy for the current run. */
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
  if (!Array.isArray(list)) {
    return undefined;
  }
  const target = agentId.trim().toLowerCase();
  return list.find((entry: AgentEntry) => typeof entry?.id === "string" && entry.id.trim().toLowerCase() === target);
}

function workspaceFromConfig(config: unknown, agentId: string): string | undefined {
  const cfg = asConfig(config);
  if (!cfg || !findAgentEntry(cfg, agentId)) {
    return undefined;
  }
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
 * delegated to Easy's own resolver so the plugin cannot invent a second
 * workspace when a registration is missing or incomplete.
 */
export function resolveAgentWorkspaceDirSync(agentId: string, options: WorkspaceResolutionOptions = {}): string {
  // An imported agent has no workspace here. Resolving one would create a
  // directory on this instance named for somebody else's agent and hand a
  // caller a path it is entitled to write, which is the resource boundary
  // breached by accident rather than by decision.
  if (isImportedAgentId(agentId)) {
    throw new Error(
      `${IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL}: agent "${agentId}" runs on another instance and has no workspace here`,
    );
  }
  const runtimeWorkspace = usableWorkspace(options.runtimeWorkspaceDir);
  if (runtimeWorkspace) {
    return runtimeWorkspace;
  }

  const suppliedWorkspace = workspaceFromConfig(options.config, agentId);
  if (suppliedWorkspace) {
    return suppliedWorkspace;
  }

  let fallbackConfig = asConfig(options.config) ?? {};
  try {
    const config = composeDiskConfig(fs.readFileSync(resolveEasyConfigPath(), "utf-8"));
    fallbackConfig = config;
    const registeredWorkspace = workspaceFromConfig(config, agentId);
    if (registeredWorkspace) {
      return registeredWorkspace;
    }
  } catch {
    /* fall through to Easy's canonical fallback */
  }

  return resolveGatewayAgentWorkspaceDir(fallbackConfig as any, agentId);
}

/** Async counterpart to resolveAgentWorkspaceDirSync. */
export async function resolveAgentWorkspaceDir(
  agentId: string,
  options: WorkspaceResolutionOptions = {},
): Promise<string> {
  const runtimeWorkspace = usableWorkspace(options.runtimeWorkspaceDir);
  if (runtimeWorkspace) {
    return runtimeWorkspace;
  }

  const suppliedWorkspace = workspaceFromConfig(options.config, agentId);
  if (suppliedWorkspace) {
    return suppliedWorkspace;
  }

  let fallbackConfig = asConfig(options.config) ?? {};
  try {
    const config = composeDiskConfig(await fsp.readFile(resolveEasyConfigPath(), "utf-8"));
    fallbackConfig = config;
    const registeredWorkspace = workspaceFromConfig(config, agentId);
    if (registeredWorkspace) {
      return registeredWorkspace;
    }
  } catch {
    /* fall through to Easy's canonical fallback */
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
      resolvedConfig = composeDiskConfig(fs.readFileSync(resolveEasyConfigPath(), "utf-8"));
    } catch {
      /* resolve from the supplied config or Easy defaults below */
    }
  }
  const agentId = resolveDefaultAgentId(resolvedConfig);
  return resolveAgentWorkspaceDirSync(agentId, { config: resolvedConfig });
}

/** Read the current composed registration roster and its workspace paths. */
export async function listConfiguredAgentWorkspaces(): Promise<Array<{ agentId: string; workspaceDir: string }>> {
  try {
    const config = composeDiskConfig(await fsp.readFile(resolveEasyConfigPath(), "utf-8"));
    const list = config?.agents?.list;
    if (!Array.isArray(list)) {
      return [];
    }
    return list.flatMap((entry: AgentEntry) => {
      if (typeof entry?.id !== "string" || !entry.id) {
        return [];
      }
      const workspaceDir = resolveGatewayAgentWorkspaceDir(config as any, entry.id);
      return [{ agentId: entry.id, workspaceDir }];
    });
  } catch {
    return [];
  }
}
