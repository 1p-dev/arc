import path from "node:path";
import {
  ensureAgentRuntimePrincipal,
  type CanonicalCliCredential,
  type RuntimePrincipalResolution,
} from "../runtime-principals/provision.js";
import { applyAgentRuntimePrincipalEnv } from "./agent-runtime-env.js";

export type ExecRuntimeShell = {
  command: string;
  args: string[];
};

type PrepareAgentExecRuntimeParams = {
  agentId: string;
  command: string;
  workdir: string;
  workspaceRoot?: string;
  env: Record<string, string>;
  usePty: boolean;
  shell: ExecRuntimeShell;
  platform?: NodeJS.Platform;
  stateDir?: string;
  cliPath?: string;
  legacyCredentialAccess?: boolean;
  canonicalCliCredential?: CanonicalCliCredential;
  canonicalCliCredentialSource?: string;
  canonicalCliCredentialScope?: string;
  augmentEnvironment?: (input: {
    env: Record<string, string>;
    runtimeIdentity: string;
    principal: Extract<RuntimePrincipalResolution, { status: "isolated" }>["principal"];
  }) => Promise<Record<string, string>>;
  resolvePrincipal?: (params: {
    agentId: string;
    workspaceRoot: string;
    stateDir?: string;
    platform: NodeJS.Platform;
    cliPath?: string;
    legacyCredentialAccess?: boolean;
    canonicalCliCredential?: CanonicalCliCredential;
    canonicalCliCredentialSource?: string;
    canonicalCliCredentialScope?: string;
  }) => Promise<RuntimePrincipalResolution>;
};

export type PreparedAgentExecRuntime =
  | {
      mode: "isolated";
      identityStatus: "isolated";
      command: string;
      execCommand: string;
      workdir: string;
      /** Environment for the local SSH transport process. */
      transportEnv: Record<string, string>;
      /** Environment embedded in the isolated remote command. */
      env: Record<string, string>;
      usePty: boolean;
      runtimeIdentity: string;
      transportArgv: string[];
      principal: Extract<RuntimePrincipalResolution, { status: "isolated" }>["principal"];
    }
  | {
      mode: "direct";
      identityStatus: "unsupported" | "unavailable";
      identityReason: string;
      command: string;
      execCommand: string;
      workdir: string;
      /** Environment for the local command process. */
      transportEnv: Record<string, string>;
      env: Record<string, string>;
      usePty: boolean;
      runtimeIdentity: undefined;
      transportArgv?: undefined;
    };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function renderArgv(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

function buildRemoteCommand(params: {
  command: string;
  workdir: string;
  env: Record<string, string>;
  shell: ExecRuntimeShell;
}): string {
  const envAssignments = Object.entries(params.env)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`);
  return [
    "cd",
    "--",
    shellQuote(params.workdir),
    "&&",
    "exec",
    "/usr/bin/env",
    "-i",
    "--",
    ...envAssignments.map(shellQuote),
    shellQuote(params.shell.command),
    ...params.shell.args.map(shellQuote),
    shellQuote(params.command),
  ].join(" ");
}

function directResult(
  params: PrepareAgentExecRuntimeParams,
  status: "unsupported" | "unavailable",
  reason: string,
): PreparedAgentExecRuntime {
  return {
    mode: "direct",
    identityStatus: status,
    identityReason: reason,
    command: params.command,
    execCommand: params.command,
    workdir: params.workdir,
    transportEnv: { ...params.env },
    env: { ...params.env },
    usePty: params.usePty,
    runtimeIdentity: undefined,
  };
}

/**
 * Prepare a local loopback-SSH transport for an ordinary agent command.
 *
 * The original command remains one argument to the requested remote shell. It
 * is never interpolated into the trusted local transport command.
 */
export async function prepareAgentExecRuntime(
  params: PrepareAgentExecRuntimeParams,
): Promise<PreparedAgentExecRuntime> {
  const platform = params.platform ?? process.platform;
  if (platform !== "linux") {
    return directResult(params, "unsupported", `runtime principals are unsupported on ${platform}`);
  }

  const workspaceRoot = params.workspaceRoot?.trim();
  if (!workspaceRoot || !workspaceRoot.startsWith("/")) {
    return directResult(
      params,
      "unavailable",
      "a trusted workspace with an absolute path is required for runtime isolation",
    );
  }

  const resolvePrincipal = params.resolvePrincipal ?? ensureAgentRuntimePrincipal;
  let resolution: RuntimePrincipalResolution;
  try {
    resolution = await resolvePrincipal({
      agentId: params.agentId,
      workspaceRoot,
      stateDir: params.stateDir,
      platform,
      cliPath: params.cliPath,
      legacyCredentialAccess: params.legacyCredentialAccess,
      canonicalCliCredential: params.canonicalCliCredential, // secret-scan-ok
      canonicalCliCredentialSource: params.canonicalCliCredentialSource, // secret-scan-ok
      canonicalCliCredentialScope: params.canonicalCliCredentialScope, // secret-scan-ok
    });
  } catch {
    return directResult(params, "unavailable", "runtime principal resolution failed");
  }
  if (resolution.status !== "isolated") {
    const reason =
      resolution.status === "unavailable"
        ? resolution.reason
        : `runtime principals are unsupported on ${resolution.platform}`;
    return directResult(params, "unavailable", reason);
  }

  const principal = resolution.principal;
  const transportEnv = { ...params.env };
  let env = applyAgentRuntimePrincipalEnv(params.env, principal);
  if (params.canonicalCliCredential === "codex" && params.canonicalCliCredentialScope) {
    env.CODEX_HOME = path.posix.join(
      principal.homeDir,
      ".codex-sessions",
      params.canonicalCliCredentialScope,
    );
  }
  if (params.augmentEnvironment) {
    env = await params.augmentEnvironment({
      env: { ...env },
      runtimeIdentity: principal.runtimeIdentity,
      principal,
    });
  }
  const remoteCommand = buildRemoteCommand({
    command: params.command,
    workdir: params.workdir,
    env,
    shell: params.shell,
  });
  const transportArgv = [
    "ssh",
    params.usePty ? "-tt" : "-T",
    "-F",
    "/dev/null",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "LogLevel=ERROR",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-i",
    principal.identityFile,
    `${principal.username}@127.0.0.1`,
    remoteCommand,
  ];

  return {
    mode: "isolated",
    identityStatus: "isolated",
    command: params.command,
    execCommand: `exec ${renderArgv(transportArgv)}`,
    workdir: params.workdir,
    transportEnv,
    env,
    usePty: params.usePty,
    runtimeIdentity: principal.runtimeIdentity,
    transportArgv,
    principal,
  };
}

/** Return a broker-bindable identity, or deny secure use without fallback. */
export function requireSecureRuntimeIdentity(runtime: PreparedAgentExecRuntime): string {
  if (runtime.mode !== "isolated" || !runtime.runtimeIdentity) {
    throw new Error("Secure vault use is denied because OS identity separation is unavailable");
  }
  return runtime.runtimeIdentity;
}
