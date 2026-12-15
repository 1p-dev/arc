import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCleanAgentChildEnvironment,
  prepareAgentChildLaunch,
  type PrepareAgentChildLaunchInput,
  type PreparedAgentChildLaunch,
} from "../../agents/child-runtime.js";
import { resolvePlayerOneFlowdownCliPath } from "../../canon/bundled-content-dir.js";
import { LEGACY_FLOW_PROVIDER_ENV_NAMES, withLegacyEnvNames } from "../../canon/legacy-names.js";
import {
  issueLocalRuntimeGatewayCapability,
  revokeLocalRuntimeGatewayCapability,
} from "../../gateway/local-runtime-capability.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  appendFlowProviderRunOutput,
  createFlowProviderRun,
  finishFlowProviderRun,
  getFlowProvider,
  getFlowProviderRun,
  listFlowProviderRuns,
  setFlowProviderRunPid,
  type FlowProvider,
  type FlowProviderRun,
} from "../store/provider-registry.js";
import { FLOWDOWN_VAULT_BINDINGS_ENV } from "./artifact-runner.js";
import { getFlowRuntimeLocalBridgeEndpoint } from "./local-bridge.js";
import { createFlowProviderGrant, FLOW_PROVIDER_ALLOWED_METHODS, revokeFlowProviderGrant } from "./provider-grants.js";
import {
  flowProviderRuntimePrincipalId,
  openFlowProviderVaultInvocation,
  resolveFlowProviderProjectId,
  type OpenedFlowProviderVaultInvocation,
} from "./provider-vault.js";
import { flowdownCliCandidates, flowdownCliFallbackPath } from "./shipped-paths.js";

export interface StartFlowProviderParams {
  providerId: string;
  dryRun?: boolean;
  extraArgs?: string[];
  env?: Record<string, string>;
}

interface ProviderArtifact {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

interface ActiveProviderRun {
  child: ChildProcessWithoutNullStreams;
  grantId: string;
  gatewayCapabilityId?: string;
  revokeGatewayCapability: typeof revokeLocalRuntimeGatewayCapability;
  vaultCleanup?: () => Promise<void>;
  authorityRelease?: Promise<void>;
  authorityReleased: boolean;
  stopping: boolean;
}

type SpawnProviderChild = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    windowsHide: boolean;
  },
) => ChildProcessWithoutNullStreams;

export interface FlowProviderSupervisorRuntimeDependencies {
  prepareLaunch: (input: PrepareAgentChildLaunchInput) => Promise<PreparedAgentChildLaunch>;
  spawnChild: SpawnProviderChild;
  issueGatewayCapability: typeof issueLocalRuntimeGatewayCapability;
  revokeGatewayCapability: typeof revokeLocalRuntimeGatewayCapability;
  getRuntimeEndpoint: typeof getFlowRuntimeLocalBridgeEndpoint;
  openVaultInvocation: typeof openFlowProviderVaultInvocation;
}

/**
 * Provider runs this process is supervising. These hold LIVE child processes
 * and the authority released when they end, so the map is process-wide rather
 * than module-scoped: the plugin loader evaluates this module a second time
 * through jiti, and two maps would mean a provider started through one graph
 * cannot be stopped through the other -- the child would keep running, holding
 * its runtime capability, with the run row already marked stopped.
 */
const ACTIVE_RUNS_KEY = Symbol.for("player-one.flowdown.runtime.provider-supervisor-active-runs");
const OVERRIDES_KEY = Symbol.for("player-one.flowdown.runtime.provider-supervisor-overrides");

function activeRuns(): Map<string, ActiveProviderRun> {
  return resolveGlobalMap<string, ActiveProviderRun>(ACTIVE_RUNS_KEY);
}

/** Process-wide for the same reason: a test that overrides in one graph must
 *  be seen by the code path running in the other. */
function overrideSlot(): { current: Partial<FlowProviderSupervisorRuntimeDependencies> } {
  return resolveGlobalSingleton<{
    current: Partial<FlowProviderSupervisorRuntimeDependencies>;
  }>(OVERRIDES_KEY, () => ({ current: {} }));
}

const moduleDir = nodePath.dirname(fileURLToPath(import.meta.url));
const PROVIDER_GATEWAY_CAPABILITY_TTL_MS = 5 * 60_000;

function runtimeDependencies(): FlowProviderSupervisorRuntimeDependencies {
  return {
    prepareLaunch: prepareAgentChildLaunch,
    spawnChild: nodeSpawn as SpawnProviderChild,
    issueGatewayCapability: issueLocalRuntimeGatewayCapability,
    revokeGatewayCapability: revokeLocalRuntimeGatewayCapability,
    getRuntimeEndpoint: getFlowRuntimeLocalBridgeEndpoint,
    openVaultInvocation: openFlowProviderVaultInvocation,
    ...overrideSlot().current,
  };
}

/**
 * Test-only: seed the supervised-run map with a stand-in child, so the stop
 * path (including across the loader's two graphs) can be exercised without
 * spawning a provider. Returns a record of what was killed.
 */
export function registerActiveProviderRunForTests(params: { runId: string; onKill?: () => void }): void {
  let killed = false;
  activeRuns().set(params.runId, {
    child: {
      get killed() {
        return killed;
      },
      kill: () => {
        killed = true;
        params.onKill?.();
        return true;
      },
    } as never,
    stopping: false,
  } as never);
}

/** Test-only: is this run still being supervised by this process? */
export function isActiveProviderRunForTests(runId: string): boolean {
  return activeRuns().has(runId);
}

/** Test-only override for child-process and capability boundaries. */
export function setFlowProviderSupervisorRuntimeForTests(
  overrides: Partial<FlowProviderSupervisorRuntimeDependencies> | null,
): void {
  overrideSlot().current = overrides ?? {};
}

export async function startFlowProvider(params: StartFlowProviderParams): Promise<FlowProviderRun> {
  const provider = getFlowProvider(params.providerId);
  if (!provider) {
    throw new Error(`provider not found: ${params.providerId}`);
  }
  if (!params.dryRun && provider.state !== "active") {
    throw new Error(`provider ${provider.name} must be active before it can start`);
  }

  const artifact = resolveProviderArtifact(provider, params);
  const runtime = runtimeDependencies();
  const grant = createFlowProviderGrant(provider);
  let gatewayCapabilityId: string | undefined;
  let vaultInvocation: OpenedFlowProviderVaultInvocation | undefined;
  let run: FlowProviderRun | undefined;
  let child: ChildProcessWithoutNullStreams;
  try {
    const runtimeEndpoint = await runtime.getRuntimeEndpoint();
    run = createFlowProviderRun({
      provider,
      command: {
        command: artifact.command,
        args: artifact.args,
        cwd: artifact.cwd,
        dryRun: params.dryRun === true,
      },
    });
    const hasNativeBindings =
      Array.isArray(provider.manifest.credentialBindings) && provider.manifest.credentialBindings.length > 0;
    const env = buildCleanAgentChildEnvironment({
      installationProfile: hasNativeBindings ? "vault-native" : undefined,
      requestedEnv: { ...artifact.env, ...params.env },
      trustedEnv: {
        PLAYER_ONE_WORKSPACE_ID: provider.workspaceId,
        FLOWDOWN_PROVIDER_ID: provider.id,
        FLOWDOWN_PROVIDER_NAME: provider.name,
        FLOWDOWN_PROVIDER_RUN_ID: run.id,
        FLOWDOWN_PROVIDER_GRANT: grant.id,
        FLOWDOWN_CAPABILITY_GRANT: grant.id,
        FLOWDOWN_RUNTIME_ENDPOINT: runtimeEndpoint,
        FLOWDOWN_RUNTIME_TRANSPORT: "cli",
        FLOWDOWN_CLI_PATH: resolveFlowdownCliPath(),
      },
    });

    // The provider's Vault principal: the agent its bindings are granted to.
    const runtimePrincipalId = flowProviderRuntimePrincipalId(provider);
    const projectId = resolveFlowProviderProjectId(provider);
    const prepared = await runtime.prepareLaunch({
      argv: [artifact.command, ...artifact.args],
      cwd: artifact.cwd,
      env,
      augmentEnvironment: async ({ env: childEnv, runtimeIdentity, runtimeUid }) => {
        vaultInvocation = await runtime.openVaultInvocation({
          provider,
          run: run!,
          runtimeIdentity,
        });
        const issued = runtime.issueGatewayCapability({
          agentId: runtimePrincipalId,
          projectId,
          allowedMethods: FLOW_PROVIDER_ALLOWED_METHODS,
          ttlMs: PROVIDER_GATEWAY_CAPABILITY_TTL_MS,
          runtimeIdentity,
          runtimeUid,
        });
        gatewayCapabilityId = issued.capability.capabilityId;
        // Provider code is the agent's and may read the names an older build
        // set; it carries no build version, so both are set, always.
        return withLegacyEnvNames(
          {
            ...childEnv,
            ...(Object.keys(vaultInvocation.descriptors).length > 0
              ? {
                  [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify(vaultInvocation.descriptors),
                }
              : {}),
            PLAYER_ONE_RUNTIME_GATEWAY_URL: resolveLocalGatewayUrl(),
            PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY: issued.token,
          },
          LEGACY_FLOW_PROVIDER_ENV_NAMES,
        );
      },
    });
    child = runtime.spawnChild(prepared.command, prepared.args, {
      cwd: prepared.cwd,
      env: prepared.env,
      windowsHide: true,
    });
  } catch (error) {
    revokeFlowProviderGrant(grant.id);
    if (gatewayCapabilityId) {
      runtime.revokeGatewayCapability(gatewayCapabilityId);
    }
    await vaultInvocation?.cleanup().catch(() => undefined);
    if (run) {
      finishFlowProviderRun({
        runId: run.id,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }

  const active: ActiveProviderRun = {
    child,
    grantId: grant.id,
    gatewayCapabilityId,
    revokeGatewayCapability: runtime.revokeGatewayCapability,
    vaultCleanup: vaultInvocation?.cleanup,
    authorityReleased: false,
    stopping: false,
  };
  activeRuns().set(run.id, active);
  setFlowProviderRunPid(run.id, child.pid ?? null);

  child.stdout.on("data", (chunk) => {
    appendFlowProviderRunOutput(run.id, "stdout", chunk.toString("utf8"));
  });
  child.stderr.on("data", (chunk) => {
    appendFlowProviderRunOutput(run.id, "stderr", chunk.toString("utf8"));
  });
  child.on("error", (err) => {
    activeRuns().delete(run.id);
    void releaseProviderAuthority(active);
    finishFlowProviderRun({ runId: run.id, status: "failed", error: err.message });
  });
  child.on("close", (code, signal) => {
    activeRuns().delete(run.id);
    void releaseProviderAuthority(active);
    if (active.stopping) {
      return;
    }
    if (code === 0) {
      finishFlowProviderRun({ runId: run.id, status: "completed" });
    } else {
      finishFlowProviderRun({
        runId: run.id,
        status: "failed",
        error: signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`,
      });
    }
  });

  return getFlowProviderRun(run.id)!;
}

export async function stopFlowProviderRun(params: {
  runId?: string;
  providerId?: string;
  reason?: string;
}): Promise<FlowProviderRun> {
  const runId = params.runId ?? latestRunningProviderRunId(params.providerId);
  if (!runId) {
    throw new Error("runId or providerId with a running provider is required");
  }
  const run = getFlowProviderRun(runId);
  if (!run) {
    throw new Error(`provider run not found: ${runId}`);
  }

  const active = activeRuns().get(runId);
  if (active) {
    active.stopping = true;
    activeRuns().delete(runId);
    await releaseProviderAuthority(active);
    if (!active.child.killed) {
      active.child.kill();
    }
  }
  return finishFlowProviderRun({
    runId,
    status: "stopped",
    error: params.reason ?? "stopped_by_request",
  });
}

export function listProviderSupervisorRuns(
  params: {
    providerId?: string;
    workspaceId?: string;
    status?: "running" | "completed" | "failed" | "stopped";
    limit?: number;
    offset?: number;
  } = {},
): FlowProviderRun[] {
  return listFlowProviderRuns(params);
}

function latestRunningProviderRunId(providerId?: string): string | null {
  const runs = listFlowProviderRuns({
    providerId,
    status: "running",
    limit: 1,
  });
  return runs[0]?.id ?? null;
}

function releaseProviderAuthority(active: ActiveProviderRun): Promise<void> {
  if (active.authorityRelease) {
    return active.authorityRelease;
  }
  active.authorityRelease = (async () => {
    if (active.authorityReleased) {
      return;
    }
    active.authorityReleased = true;
    revokeFlowProviderGrant(active.grantId);
    if (active.gatewayCapabilityId) {
      active.revokeGatewayCapability(active.gatewayCapabilityId);
    }
    await active.vaultCleanup?.().catch(() => undefined);
  })();
  return active.authorityRelease;
}

function resolveLocalGatewayUrl(): string {
  const rawPort = process.env.PLAYER_ONE_GATEWAY_PORT?.trim();
  const parsedPort = rawPort && /^\d{1,5}$/u.test(rawPort) ? Number(rawPort) : 18789;
  const port = Number.isSafeInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65_535 ? parsedPort : 18789;
  return `ws://127.0.0.1:${port}`;
}

function resolveProviderArtifact(provider: FlowProvider, params: StartFlowProviderParams): ProviderArtifact {
  const manifestArtifact = isPlainObject(provider.artifact) ? provider.artifact : {};
  const providerDir = nodePath.dirname(provider.path);
  const defaultScript = nodePath.join(providerDir, "provider.mjs");
  const command = stringValue(manifestArtifact.command) || process.execPath;
  const manifestArgs = stringArray(manifestArtifact.args);
  const args = manifestArgs.length > 0 ? manifestArgs : nodeFs.existsSync(defaultScript) ? [defaultScript] : [];
  if (args.length === 0) {
    throw new Error(`provider ${provider.name} has no artifact command or provider.mjs`);
  }
  return {
    command,
    args: [...args, ...(params.dryRun ? ["--dry-run"] : []), ...(params.extraArgs ?? [])],
    cwd: stringValue(manifestArtifact.cwd) || providerDir,
    env: stringRecord(manifestArtifact.env),
  };
}

function resolveFlowdownCliPath(): string {
  const fromEnv = process.env.FLOWDOWN_CLI_PATH;
  if (fromEnv && nodeFs.existsSync(fromEnv)) {
    return fromEnv;
  }
  const cwd = process.cwd();
  return (
    flowdownCliCandidates({
      fromCanon: resolvePlayerOneFlowdownCliPath(),
      moduleDir,
      home: process.env.HOME ?? "",
      cwd,
    }).find((candidate) => nodeFs.existsSync(candidate)) ?? flowdownCliFallbackPath(cwd)
  );
}

function stringValue(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === "string") {
      out[key] = child;
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
