import fs from "node:fs";
import path from "node:path";
import { isWithin } from "../canon/paths.js";
import {
  ensureAgentRuntimePrincipal,
  type CanonicalCliCredential,
  type HarnessConfigTarget,
  type RuntimePrincipalResolution,
} from "../runtime-principals/provision.js";
import { applyAgentRuntimePrincipalEnv } from "./agent-runtime-env.js";
import {
  REMOTE_ENV_PREAMBLE,
  writeIsolatedEnvFile,
  type IsolatedEnvFile,
} from "./exec-runtime-env-file.js";
import { grantPrincipalReadAccess } from "./principal-read-grant.js";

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
  harnessConfig?: HarnessConfigTarget;
  harnessConfigSource?: string;
  augmentEnvironment?: (input: {
    env: Record<string, string>;
    runtimeIdentity: string;
    principal: Extract<RuntimePrincipalResolution, { status: "isolated" }>["principal"];
  }) => Promise<Record<string, string>>;
  /** Test seam for the environment carrier; production uses the real writer. */
  writeEnvFile?: (params: {
    env: Record<string, string>;
    username: string;
  }) => Promise<IsolatedEnvFile>;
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
    harnessConfig?: HarnessConfigTarget;
    harnessConfigSource?: string;
  }) => Promise<RuntimePrincipalResolution>;
  /** Test seam for the out-of-workspace workdir grant. */
  grantWorkdirAccess?: (params: {
    directory: string;
    username: string;
    directoryPermissions?: "r-X" | "rwx";
  }) => Promise<void>;
};

/**
 * Is `child` the same directory as `parent`, or inside it?
 *
 * Resolved through realpath first, because a tenant reaches the same tree by
 * more than one root: a workspace the runtime calls
 * `/home/node/.openclaw/workspaces/x` is `/data/workspaces/x` to other
 * services, and on k8s one is a symlink to the other. A textual compare would
 * call those different directories and, below, grant a workspace it did not
 * need to. realpath collapses them to one name.
 *
 * realpath needs the path to exist, so each side falls back to its lexical
 * form when it does not. Both failure directions are safe: a false "outside"
 * costs one redundant ACL, and a false "inside" leaves exactly the EACCES the
 * caller would have hit anyway.
 *
 * Compared with a trailing separator so `/data/ws` does not swallow a sibling
 * `/data/ws-other`.
 */
function canonicalDir(value: string): string {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Through the canon API: the parent is the agent workspace the principal was
 * granted (resolver family) and the child is the caller- or session-supplied
 * run directory. The hand-rolled realpath pair above is what this file used to
 * need for the `/home/node/.openclaw/workspaces` vs `/data/workspaces`
 * divergence its own comment names; the API owns that now, and the two
 * spellings of the config home with it.
 */
function isInside(parent: string, child: string): boolean {
  return isWithin(canonicalDir(parent), canonicalDir(child));
}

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
      /**
       * Staged environment carrier (#327). The remote shell unlinks it once
       * sourced; `cleanup` is the backstop for a launch that never got there.
       */
      envFile: IsolatedEnvFile;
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

/**
 * Build the remote command for an isolated launch.
 *
 * The environment arrives by file, never as argv (#327): argv is world-readable
 * through `/proc/<pid>/cmdline` for the transport's whole lifetime, so rendering
 * `KEY=VALUE` here published every value to any local process. `env -i` still
 * clears the inherited environment, so what the command sees is exactly the
 * projected set and nothing the login shell contributed.
 */
function buildRemoteCommand(params: {
  command: string;
  workdir: string;
  envFilePath: string;
  shell: ExecRuntimeShell;
}): string {
  return [
    "cd",
    "--",
    shellQuote(params.workdir),
    "&&",
    "exec",
    "/usr/bin/env",
    "-i",
    "--",
    "/bin/sh",
    "-c",
    shellQuote(REMOTE_ENV_PREAMBLE),
    "sh",
    shellQuote(params.envFilePath),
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
      harnessConfig: params.harnessConfig,
      harnessConfigSource: params.harnessConfigSource, // secret-scan-ok: staged path, not material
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

  // The principal is granted the WORKSPACE, but the remote command cds into
  // `workdir`. When the caller hands us a workdir outside that workspace --
  // a managed temp dir being the usual case -- nothing has ever granted it, so
  // the run dies on its first line with
  //   bash: line 1: cd: /tmp/easy/managed/...: Permission denied
  // which reads as a broken harness rather than a missing ACL. oc_acp_test
  // defaults to exactly such a directory, so EVERY harness failed there, on
  // both bare metal and k8s, however healthy it actually was.
  //
  // Grant traverse on the runtime-owned ancestors and rwx on the directory
  // itself, the same shape the credential-bundle grant uses. Fails soft: the
  // spawn then hits the same EACCES it would have anyway.
  if (!isInside(workspaceRoot, params.workdir)) {
    try {
      await (params.grantWorkdirAccess ?? grantPrincipalReadAccess)({
        directory: params.workdir,
        username: principal.username,
        directoryPermissions: "rwx",
      });
    } catch {
      // Best effort, like the grant helper's own default. A host without
      // setfacl still gets its isolated runtime and the same EACCES it would
      // have had; losing the identity boundary over a missed ACL would be the
      // worse trade.
    }
  }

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
  let envFile: IsolatedEnvFile;
  try {
    envFile = await (params.writeEnvFile ?? writeIsolatedEnvFile)({
      env,
      username: principal.username,
    });
  } catch (error) {
    // Falling back to a direct run would drop the identity boundary silently,
    // and the argv form this replaced is the defect. Refuse instead.
    return directResult(
      params,
      "unavailable",
      `isolated environment could not be staged (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const remoteCommand = buildRemoteCommand({
    command: params.command,
    workdir: params.workdir,
    envFilePath: envFile.path,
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
    envFile,
  };
}

/** Return a broker-bindable identity, or deny secure use without fallback. */
export function requireSecureRuntimeIdentity(runtime: PreparedAgentExecRuntime): string {
  if (runtime.mode !== "isolated" || !runtime.runtimeIdentity) {
    throw new Error("Secure vault use is denied because OS identity separation is unavailable");
  }
  return runtime.runtimeIdentity;
}
