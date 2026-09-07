import path from "node:path";
import { buildAgentRuntimeBaseEnv } from "../infra/agent-runtime-env.js";
import { resolveGatewayRuntimeIdentity } from "../infra/exec-runtime.js";
import { sanitizeEnvVars } from "./sandbox/sanitize-env-vars.js";

type StdioMcpServerLaunchConfig = {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
};

type StdioMcpServerLaunchResult = { ok: true; config: StdioMcpServerLaunchConfig } | { ok: false; reason: string };

type PreparedStdioMcpServerLaunch = {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  runtimeIdentity?: string;
  runtimeUid?: number;
};

type PrepareStdioMcpServerLaunchParams = {
  config: StdioMcpServerLaunchConfig;
  workspaceDir: string;
  agentId?: string;
  sourceEnv?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
};

const ADDITIONAL_SENSITIVE_ENV_PATTERNS: readonly RegExp[] = [
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY(?:_ID)?|KEY|KEY_ID|TOKEN|PASSWORD|SECRET|PRIVATE_?KEY|OAUTH|CREDENTIALS?|AUTH_?PROFILES?|VAULT|CAPABILITY|GRANT)(?:_|$)/iu,
  /^SIDECAR__/iu,
  /^(?:HTTP|HTTPS|ALL)_PROXY$/iu,
  /^SSH_AUTH_SOCK$/iu,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const entries = Object.entries(value)
    .map(([key, entry]) => {
      if (typeof entry === "string") {
        return [key, entry] as const;
      }
      if (typeof entry === "number" || typeof entry === "boolean") {
        return [key, String(entry)] as const;
      }
      return null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value.filter((entry): entry is string => typeof entry === "string");
  return entries.length > 0 ? entries : [];
}

export function resolveStdioMcpServerLaunchConfig(raw: unknown): StdioMcpServerLaunchResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "server config must be an object" };
  }
  if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
    if (typeof raw.url === "string" && raw.url.trim().length > 0) {
      return {
        ok: false,
        reason: "only stdio MCP servers are supported right now",
      };
    }
    return { ok: false, reason: "its command is missing" };
  }
  const cwd =
    typeof raw.cwd === "string" && raw.cwd.trim().length > 0
      ? raw.cwd
      : typeof raw.workingDirectory === "string" && raw.workingDirectory.trim().length > 0
        ? raw.workingDirectory
        : undefined;
  return {
    ok: true,
    config: {
      command: raw.command,
      args: toStringArray(raw.args),
      env: toStringRecord(raw.env),
      cwd,
    },
  };
}

export function describeStdioMcpServerLaunchConfig(config: StdioMcpServerLaunchConfig): string {
  const args = Array.isArray(config.args) && config.args.length > 0 ? ` ${config.args.join(" ")}` : "";
  const cwd = config.cwd ? ` (cwd=${config.cwd})` : "";
  return `${config.command}${args}${cwd}`;
}

/** Build a clean MCP/LSP child environment and reject explicit credentials. */
export function resolveStdioMcpServerSpawnEnv(params: {
  configuredEnv?: Record<string, string>;
  sourceEnv?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}): Record<string, string> {
  const sanitized = sanitizeEnvVars(params.configuredEnv ?? {}, {
    customBlockedPatterns: ADDITIONAL_SENSITIVE_ENV_PATTERNS,
  });
  if (sanitized.blocked.length > 0) {
    throw new Error(
      `MCP child environment cannot contain credentials or runtime capabilities: ${sanitized.blocked.toSorted().join(", ")}`,
    );
  }
  return {
    ...buildAgentRuntimeBaseEnv({
      sourceEnv: params.sourceEnv ?? process.env,
      platform: params.platform ?? process.platform,
    }),
    ...sanitized.allowed,
  };
}

/**
 * Prepare a stdio child with its exact argv and a clean environment. It runs
 * as the gateway user, in the agent's workspace unless the server names a
 * working directory of its own.
 */
export function prepareStdioMcpServerLaunch(params: PrepareStdioMcpServerLaunchParams): PreparedStdioMcpServerLaunch {
  const cwd = path.resolve(params.workspaceDir, params.config.cwd ?? ".");
  const env = resolveStdioMcpServerSpawnEnv({
    configuredEnv: params.config.env,
    sourceEnv: params.sourceEnv,
    platform: params.platform,
  });
  const identity = resolveGatewayRuntimeIdentity({ platform: params.platform });
  return {
    command: params.config.command,
    args: params.config.args ?? [],
    env,
    cwd,
    runtimeIdentity: identity?.runtimeIdentity,
    runtimeUid: identity?.runtimeUid,
  };
}

export type {
  PreparedStdioMcpServerLaunch,
  PrepareStdioMcpServerLaunchParams,
  StdioMcpServerLaunchConfig,
  StdioMcpServerLaunchResult,
};
