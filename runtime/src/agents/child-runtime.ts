/**
 * The environment and argv an agent's CHILD PROCESS is launched with.
 *
 * Security-critical and fail-closed. `buildCleanAgentChildEnvironment` starts
 * from nothing and admits only what is provably safe: an allowlist of portable
 * host values, explicit non-secret values, and never a credential or capability
 * the caller asked for. `prepareAgentChildLaunch` refuses privileged and
 * agent-owned execution outright when identity isolation is unavailable, rather
 * than falling back to the parent's environment.
 *
 * Moved out of `plugin/src/agent-child-runtime.ts` by chunk 13; the two plugin
 * supervisors reach it through `easy/plugin-sdk/easy-agent-child-runtime`.
 * Pinned by `platform-tests/unit/agent-child-runtime.test.ts`, whose six cases are the
 * env scrub and the three fail-closed paths.
 */
import { buildAgentRuntimeBaseEnv } from "../infra/agent-runtime-env.js";
import {
  getVaultInstallationProfile,
  type VaultInstallationProfile,
} from "../vault/installation-profile.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import {
  prepareAgentExecRuntime,
  type PreparedAgentExecRuntime,
} from "../infra/exec-runtime.js";
import type { IsolatedAgentRuntimePrincipal } from "../runtime-principals/provision.js";

const PORTABLE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SENSITIVE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY(?:_ID)?|KEY|KEY_ID|TOKEN|PASSWORD|SECRET|PRIVATE_?KEY|OAUTH|CREDENTIALS?|AUTH_?PROFILES?|VAULT|CAPABILITY|GRANT)(?:_|$)/iu,
  /^SIDECAR__/iu,
  /^(?:HTTP|HTTPS|ALL)_PROXY$/iu,
  /^SSH_AUTH_SOCK$/iu,
];

export type AgentChildEnvironmentInput = {
  sourceEnv?: Record<string, string | undefined>;
  requestedEnv?: Record<string, string>;
  trustedEnv?: Record<string, string>;
  platform?: NodeJS.Platform;
  installationProfile?: VaultInstallationProfile;
};

export type AgentChildEnvironmentAugmentContext = {
  env: Record<string, string>;
  runtimeIdentity: string;
  principal: IsolatedAgentRuntimePrincipal;
};

export type PrepareAgentChildLaunchInput = {
  principalId?: string;
  argv: string[];
  cwd: string;
  workspaceRoot?: string;
  env: Record<string, string>;
  platform?: NodeJS.Platform;
  requireIsolation?: boolean;
  legacyCredentialAccess?: boolean;
  augmentEnvironment?: (
    context: AgentChildEnvironmentAugmentContext,
  ) => Promise<Record<string, string>>;
};

export type PreparedAgentChildLaunch = {
  mode: "isolated" | "direct";
  identityStatus: "isolated" | "unsupported" | "unavailable";
  identityReason?: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  runtimeIdentity?: string;
  runtimeUid?: number;
};

export type AgentChildRuntimeDependencies = {
  prepareRuntime?: typeof prepareAgentExecRuntime;
};

function isSensitiveEnvironmentKey(key: string): boolean {
  return SENSITIVE_ENV_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function validateEnvironmentValue(key: string, value: string): void {
  if (value.includes("\0")) {
    throw new Error(`Agent child environment '${key}' contains a null byte`);
  }
  if (value.length > 32_768) {
    throw new Error(`Agent child environment '${key}' exceeds 32768 characters`);
  }
}

/** Build a clean child environment without projecting gateway credentials. */
export function buildCleanAgentChildEnvironment(
  input: AgentChildEnvironmentInput = {},
): Record<string, string> {
  const installationProfile =
    input.installationProfile ?? getVaultInstallationProfile().profile;
  const env = buildAgentRuntimeBaseEnv({
    sourceEnv: input.sourceEnv ?? process.env,
    platform: input.platform ?? process.platform,
    installationProfile,
  });
  const blocked: string[] = [];

  for (const [rawKey, value] of Object.entries(input.requestedEnv ?? {})) {
    const key = rawKey.trim();
    if (
      !PORTABLE_ENV_KEY.test(key) ||
      isPlatformCredentialEnvironmentKey(key) ||
      (installationProfile !== "legacy-compatible" && isSensitiveEnvironmentKey(key))
    ) {
      blocked.push(key || rawKey);
      continue;
    }
    validateEnvironmentValue(key, value);
    env[key] = value;
  }

  if (blocked.length > 0) {
    throw new Error(
      `Agent child environment cannot contain credentials or runtime capabilities: ${[...new Set(blocked)].sort().join(", ")}`,
    );
  }

  for (const [rawKey, value] of Object.entries(input.trustedEnv ?? {})) {
    const key = rawKey.trim();
    if (!PORTABLE_ENV_KEY.test(key)) {
      throw new Error(`Trusted agent child environment key is invalid: ${rawKey}`);
    }
    validateEnvironmentValue(key, value);
    env[key] = value;
  }

  return env;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Render an exact argv for the isolated runtime's POSIX shell transport. */
export function renderAgentChildArgv(argv: readonly string[]): string {
  if (argv.length === 0 || !argv[0]?.trim()) {
    throw new Error("Agent child argv must contain a command");
  }
  return argv.map(shellQuote).join(" ");
}

function directLaunch(
  input: PrepareAgentChildLaunchInput,
  identityStatus: "unsupported" | "unavailable",
  identityReason: string,
  env = input.env,
): PreparedAgentChildLaunch {
  const [command, ...args] = input.argv;
  if (!command) {
    throw new Error("Agent child argv must contain a command");
  }
  return {
    mode: "direct",
    identityStatus,
    identityReason,
    command,
    args,
    cwd: input.cwd,
    env: { ...env },
  };
}

/** Prepare exact argv execution under the current principal when available. */
export async function prepareAgentChildLaunch(
  input: PrepareAgentChildLaunchInput,
  dependencies: AgentChildRuntimeDependencies = {},
): Promise<PreparedAgentChildLaunch> {
  renderAgentChildArgv(input.argv);
  const principalId = input.principalId?.trim();
  const privileged = input.requireIsolation === true || input.augmentEnvironment !== undefined;
  if (!principalId) {
    if (privileged) {
      throw new Error("Privileged child execution requires a runtime principal");
    }
    return directLaunch(input, "unavailable", "runtime principal context is unavailable");
  }

  const prepareRuntime = dependencies.prepareRuntime ?? prepareAgentExecRuntime;
  const runtime: PreparedAgentExecRuntime = await prepareRuntime({
    agentId: principalId,
    command: renderAgentChildArgv(input.argv),
    workdir: input.cwd,
    workspaceRoot: input.workspaceRoot,
    env: input.env,
    platform: input.platform,
    usePty: false,
    legacyCredentialAccess: input.legacyCredentialAccess,
    shell: { command: "/bin/sh", args: ["-lc"] },
    augmentEnvironment: input.augmentEnvironment,
  });

  if (runtime.mode !== "isolated") {
    if (privileged || (input.platform ?? process.platform) === "linux") {
      throw new Error(
        `Agent child execution requires OS identity separation (${runtime.identityReason})`,
      );
    }
    return directLaunch(input, runtime.identityStatus, runtime.identityReason, runtime.env);
  }

  const [command, ...args] = runtime.transportArgv;
  if (!command) {
    throw new Error("Runtime principal transport returned an empty argv");
  }
  return {
    mode: "isolated",
    identityStatus: "isolated",
    command,
    args,
    cwd: input.cwd,
    env: runtime.env,
    runtimeIdentity: runtime.runtimeIdentity,
    runtimeUid: runtime.principal.uid,
  };
}
