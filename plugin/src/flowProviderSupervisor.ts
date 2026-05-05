import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { createFlowProviderGrant, revokeFlowProviderGrant } from "./flowProviderGrants.js";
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
} from "./flowProviderRegistry.js";
import { getFlowRuntimeLocalBridgeEndpoint } from "./flowRuntimeLocalBridge.js";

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
  stopping: boolean;
}

const activeProviderRuns = new Map<string, ActiveProviderRun>();
const moduleDir = nodePath.dirname(fileURLToPath(import.meta.url));

export async function startFlowProvider(params: StartFlowProviderParams): Promise<FlowProviderRun> {
  const provider = getFlowProvider(params.providerId);
  if (!provider) throw new Error(`provider not found: ${params.providerId}`);
  if (!params.dryRun && provider.state !== "active") {
    throw new Error(`provider ${provider.name} must be active before it can start`);
  }

  const artifact = resolveProviderArtifact(provider, params);
  const grant = createFlowProviderGrant(provider);
  const runtimeEndpoint = await getFlowRuntimeLocalBridgeEndpoint();
  const run = createFlowProviderRun({
    provider,
    command: {
      command: artifact.command,
      args: artifact.args,
      cwd: artifact.cwd,
      dryRun: params.dryRun === true,
    },
  });

  const child = spawn(artifact.command, artifact.args, {
    cwd: artifact.cwd,
    env: {
      ...process.env,
      ...artifact.env,
      ...params.env,
      EASY_WORKSPACE_ID: provider.workspaceId,
      FLOWDOWN_PROVIDER_ID: provider.id,
      FLOWDOWN_PROVIDER_NAME: provider.name,
      FLOWDOWN_PROVIDER_GRANT: grant.id,
      FLOWDOWN_CAPABILITY_GRANT: grant.id,
      FLOWDOWN_RUNTIME_ENDPOINT: runtimeEndpoint,
      FLOWDOWN_RUNTIME_TRANSPORT: "cli",
      FLOWDOWN_CLI_PATH: resolveFlowdownCliPath(),
    },
    windowsHide: true,
  });

  const active: ActiveProviderRun = { child, grantId: grant.id, stopping: false };
  activeProviderRuns.set(run.id, active);
  setFlowProviderRunPid(run.id, child.pid ?? null);

  child.stdout.on("data", (chunk) => {
    appendFlowProviderRunOutput(run.id, "stdout", chunk.toString("utf8"));
  });
  child.stderr.on("data", (chunk) => {
    appendFlowProviderRunOutput(run.id, "stderr", chunk.toString("utf8"));
  });
  child.on("error", (err) => {
    activeProviderRuns.delete(run.id);
    revokeFlowProviderGrant(grant.id);
    finishFlowProviderRun({ runId: run.id, status: "failed", error: err.message });
  });
  child.on("close", (code, signal) => {
    activeProviderRuns.delete(run.id);
    revokeFlowProviderGrant(grant.id);
    if (active.stopping) return;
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
  if (!runId) throw new Error("runId or providerId with a running provider is required");
  const run = getFlowProviderRun(runId);
  if (!run) throw new Error(`provider run not found: ${runId}`);

  const active = activeProviderRuns.get(runId);
  if (active) {
    active.stopping = true;
    activeProviderRuns.delete(runId);
    revokeFlowProviderGrant(active.grantId);
    if (!active.child.killed) active.child.kill();
  }
  return finishFlowProviderRun({
    runId,
    status: "stopped",
    error: params.reason ?? "stopped_by_request",
  });
}

export function listProviderSupervisorRuns(params: {
  providerId?: string;
  workspaceId?: string;
  status?: "running" | "completed" | "failed" | "stopped";
  limit?: number;
  offset?: number;
} = {}): FlowProviderRun[] {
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

function resolveProviderArtifact(provider: FlowProvider, params: StartFlowProviderParams): ProviderArtifact {
  const manifestArtifact = isPlainObject(provider.artifact) ? provider.artifact : {};
  const providerDir = nodePath.dirname(provider.path);
  const defaultScript = nodePath.join(providerDir, "provider.mjs");
  const command = stringValue(manifestArtifact.command) || process.execPath;
  const manifestArgs = stringArray(manifestArtifact.args);
  const args = manifestArgs.length > 0
    ? manifestArgs
    : nodeFs.existsSync(defaultScript)
      ? [defaultScript]
      : [];
  if (args.length === 0) {
    throw new Error(`provider ${provider.name} has no artifact command or provider.mjs`);
  }
  return {
    command,
    args: [
      ...args,
      ...(params.dryRun ? ["--dry-run"] : []),
      ...(params.extraArgs ?? []),
    ],
    cwd: stringValue(manifestArtifact.cwd) || providerDir,
    env: stringRecord(manifestArtifact.env),
  };
}

function resolveFlowdownCliPath(): string {
  const fromEnv = process.env.FLOWDOWN_CLI_PATH;
  if (fromEnv && nodeFs.existsSync(fromEnv)) return fromEnv;
  const candidates = [
    nodePath.resolve(moduleDir, "flowdown", "flowdown.mjs"),
    nodePath.resolve(moduleDir, "..", "flowdown", "flowdown.mjs"),
    nodePath.resolve(moduleDir, "..", "..", "flowdown", "flowdown.mjs"),
    nodePath.resolve("/app", "team-orchestration", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.env.HOME ?? "", ".openclaw", "extensions", "team-orchestration", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.env.HOME ?? "", ".openclaw", "extensions", "team-orchestration", "dist", "flowdown", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "dist", "flowdown", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "flowdown", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "..", "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(moduleDir, "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
  ];
  return candidates.find((candidate) => nodeFs.existsSync(candidate))
    ?? nodePath.resolve(process.cwd(), "flowdown", "runtime", "cli", "flowdown.mjs");
}

function stringValue(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === "string") out[key] = child;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
