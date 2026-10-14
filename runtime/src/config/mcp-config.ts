import { readConfigFileSnapshot } from "./io.js";
import { mutateConfigFile, SKIP_WRITE } from "./mutate.js";
import type { PlayerOneConfig } from "./types.player-one.js";
import { validateConfigObjectWithPlugins } from "./validation.js";
import { isConfigWriteConflictError } from "./write-transaction.js";

export type ConfigMcpServers = Record<string, Record<string, unknown>>;

type ConfigMcpReadResult =
  | { ok: true; path: string; config: PlayerOneConfig; mcpServers: ConfigMcpServers }
  | { ok: false; path: string; error: string };

type ConfigMcpWriteResult =
  | {
      ok: true;
      path: string;
      config: PlayerOneConfig;
      mcpServers: ConfigMcpServers;
      removed?: boolean;
    }
  | { ok: false; path: string; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeConfiguredMcpServers(value: unknown): ConfigMcpServers {
  if (!isRecord(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, server]) => isRecord(server))
      .map(([name, server]) => [name, { ...(server as Record<string, unknown>) }]),
  );
}

export async function listConfiguredMcpServers(): Promise<ConfigMcpReadResult> {
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid) {
    return {
      ok: false,
      path: snapshot.path,
      error: "Config file is invalid; fix it before using MCP config commands.",
    };
  }
  return {
    ok: true,
    path: snapshot.path,
    config: structuredClone(snapshot.resolved),
    mcpServers: normalizeConfiguredMcpServers(snapshot.resolved.mcp?.servers),
  };
}

/**
 * One MCP change, made to the live config as a `mutateConfigFile` mutation of
 * the fresh config under the config lock, so a writer that commits meanwhile
 * neither refuses it nor is reverted by it. A lost race that `mutateConfigFile`
 * could not absorb is answered, not thrown: nothing was changed.
 */
async function mutateMcpServers(
  label: "set" | "unset",
  change: (servers: ConfigMcpServers) => boolean,
): Promise<
  | { ok: true; path: string; config: PlayerOneConfig; mcpServers: ConfigMcpServers; changed: boolean }
  | {
      ok: false;
      path: string;
      error: string;
    }
> {
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid) {
    return {
      ok: false,
      path: snapshot.path,
      error: "Config file is invalid; fix it before using MCP config commands.",
    };
  }
  const path = snapshot.path;
  const decided: { config: PlayerOneConfig; servers: ConfigMcpServers; changed: boolean; error: string | null } = {
    config: snapshot.resolved,
    servers: {},
    changed: false,
    error: null,
  };
  try {
    await mutateConfigFile(
      (fresh) => {
        const next = fresh as PlayerOneConfig;
        const servers = normalizeConfiguredMcpServers(next.mcp?.servers);
        decided.config = next;
        decided.servers = servers;
        decided.error = null;
        decided.changed = change(servers);
        if (!decided.changed) {
          return SKIP_WRITE;
        }
        if (Object.keys(servers).length > 0) {
          next.mcp = { ...next.mcp, servers };
        } else if (next.mcp) {
          delete next.mcp.servers;
          if (Object.keys(next.mcp).length === 0) {
            delete next.mcp;
          }
        }
        const validated = validateConfigObjectWithPlugins(next);
        if (!validated.ok) {
          const issue = validated.issues[0];
          decided.error = `Config invalid after MCP ${label} (${issue.path}: ${issue.message}).`;
          return SKIP_WRITE;
        }
        return true;
      },
      { label: `mcp-config/${label}` },
    );
  } catch (error) {
    if (!isConfigWriteConflictError(error)) {
      throw error;
    }
    return {
      ok: false,
      path,
      error: "Config not changed: another process was writing the config at the same time. Try again shortly.",
    };
  }
  if (decided.error) {
    return { ok: false, path, error: decided.error };
  }
  return { ok: true, path, config: decided.config, mcpServers: decided.servers, changed: decided.changed };
}

export async function setConfiguredMcpServer(params: { name: string; server: unknown }): Promise<ConfigMcpWriteResult> {
  const name = params.name.trim();
  if (!name) {
    return { ok: false, path: "", error: "MCP server name is required." };
  }
  if (!isRecord(params.server)) {
    return { ok: false, path: "", error: "MCP server config must be a JSON object." };
  }
  const server = params.server;
  const result = await mutateMcpServers("set", (servers) => {
    servers[name] = { ...server };
    return true;
  });
  if (!result.ok) {
    return result;
  }
  return { ok: true, path: result.path, config: result.config, mcpServers: result.mcpServers };
}

export async function unsetConfiguredMcpServer(params: { name: string }): Promise<ConfigMcpWriteResult> {
  const name = params.name.trim();
  if (!name) {
    return { ok: false, path: "", error: "MCP server name is required." };
  }
  const result = await mutateMcpServers("unset", (servers) => {
    if (!Object.hasOwn(servers, name)) {
      return false;
    }
    delete servers[name];
    return true;
  });
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    path: result.path,
    config: result.config,
    mcpServers: result.mcpServers,
    removed: result.changed,
  };
}
