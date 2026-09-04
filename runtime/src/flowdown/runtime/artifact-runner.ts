import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { applyAgentRuntimePrincipalEnv, buildAgentRuntimeBaseEnv } from "../../infra/agent-runtime-env.js";
import { secureAgentRuntimePrincipalId } from "../../runtime-principals/identity.js";
import { ensureAgentRuntimePrincipal, type IsolatedAgentRuntimePrincipal } from "../../runtime-principals/provision.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { getVaultBrokerControl } from "../../vault/broker-control.js";
import { getVaultInstallationProfile, type VaultInstallationProfile } from "../../vault/installation-profile.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultUseSession } from "../../vault/types.js";
import type { FlowArtifactSpec } from "../builds/artifact-spec.js";
import { assertFlowBuildArtifactIntegrity, isImmutableFlowBuildArtifactDirectory } from "../builds/artifacts.js";
import type { FlowRun, FlowRunStatus } from "../lib/types.js";
import { appendRuntimeEvent, applyTransition, createRun, FlowRunNotFoundError, getRun, newId } from "../store/runs.js";
import { createFlowRuntimeGrant, revokeFlowRuntimeGrant } from "./grants.js";
import { getFlowRuntimeLocalBridgeEndpoint } from "./local-bridge.js";
import {
  assessResumeProgress,
  MAX_NO_PROGRESS_RESUMES,
  NO_PROGRESS_TERMINAL_REASON,
  resumeProgressRecord,
} from "./resume-progress.js";
import { quarantineRun } from "./run-quarantine.js";
import { listOpenWaits } from "./run-waits.js";
import {
  type FlowShapeExecutor,
  getShapeExecutor,
  registerShapeExecutor,
  type ResumeArtifactRunParams,
  type StartArtifactRunParams,
} from "./shape-executor.js";

// The two param types describe the executor contract, so they live with it.
// Re-exported because the call sites and every artifact test name them here.
export type { ResumeArtifactRunParams, StartArtifactRunParams };
import { easyStatePath as statePath } from "../../canon/paths.js";
// Static import is safe: runWaits imports only db + types (no back-edge to this
// module), so there is no cycle. (Replaces an ESM-fragile lazy `require`.)
import { getOrchestrationDb as getDb } from "../../easy-db/orchestration-store.js";
import { flowProjectEntityId, getProject, listProjectsForEntity } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import {
  flowBackboneRootCandidates,
  flowdownCliCandidates,
  flowdownCliFallbackPath,
  flowdownRuntimeJsCandidates,
} from "./shipped-paths.js";

// The artifact spec is a persisted shape (the `flow_builds.artifact` column),
// so it lives beside the build record now. Re-exported here because the call
// sites and every artifact test name it through this module.
export type { FlowArtifactSpec };

export interface FlowVaultBindingDefinition {
  name: string;
  bindingId?: string;
  consumer?: string;
  purpose?: string;
  connectionRef?: {
    source: "connection";
    provider: "easy";
    adapter: string;
    id: string;
  };
  capability?: string;
  access?: string;
}

export const FLOWDOWN_VAULT_BINDINGS_ENV = "FLOWDOWN_VAULT_BINDINGS_JSON";
export const FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV = "FLOWDOWN_ACCEPTANCE_ATTEMPT_ID";

interface ActiveArtifact {
  child: ChildProcessWithoutNullStreams;
  stopping: boolean;
  cleanup: () => Promise<void>;
  /**
   * How this run was launched. A stop has to reach the process where it
   * actually is: for an isolated run that is a process on the runtime host,
   * not the local ssh client this object holds.
   */
  isolation?: RuntimeIsolation;
  /** Where the remote process wrote its pid, for an isolated run. */
  remotePidFile?: string;
}

type RuntimeIsolation =
  | { mode: "direct"; platform: NodeJS.Platform }
  | { mode: "isolated"; platform: "linux"; principal: IsolatedAgentRuntimePrincipal };

export interface FlowVaultInvocationBinding {
  name: string;
  expiresAt: number;
  runtimeIdentity: string;
  context: VaultAuthorizationContext;
  session: VaultUseSession;
  maxConcurrentRequests: number;
  /** Trusted runtime memory only. Never project this into an artifact. */
  capability: string;
}

type FlowVaultInvocation = {
  descriptors: Record<string, { expiresAt: number }>;
  bindings: Map<string, FlowVaultInvocationBinding>;
  release: (name: string) => Promise<void>;
  cleanup: () => Promise<void>;
};

type FlowArtifactRuntimeDependencies = {
  platform: NodeJS.Platform;
  installationProfile: VaultInstallationProfile;
  ensurePrincipal: typeof ensureAgentRuntimePrincipal;
  getService: typeof getVaultService;
  broker?: ReturnType<typeof getVaultBrokerControl>;
  /**
   * Launch the artifact process. Linux mandates isolation, and an isolated
   * artifact is reached over ssh as its provisioned runtime user, so a Linux
   * host without a runtime principal cannot run one at all. Overriding this
   * lets a test drive the real Linux isolation decision and still execute the
   * artifact locally, instead of claiming to be a platform it is not.
   */
  spawnArtifactProcess: typeof spawnWithIsolation;
  /**
   * Stop an isolated run's process where it actually lives. Overridable for
   * the same reason the spawn is: a test drives the real isolation decision
   * without a runtime host to ssh to.
   */
  stopIsolatedArtifact: typeof stopIsolatedArtifactProcess;
};

let runtimeDependencyOverrides: Partial<FlowArtifactRuntimeDependencies> | undefined;

/** Test-only dependency seam. Passing null restores production behaviour. */
export function setFlowArtifactRuntimeDependenciesForTests(
  overrides: Partial<FlowArtifactRuntimeDependencies> | null,
): void {
  runtimeDependencyOverrides = overrides ?? undefined;
}

function runtimeDependencies(): FlowArtifactRuntimeDependencies {
  return {
    platform: runtimeDependencyOverrides?.platform ?? process.platform,
    installationProfile: runtimeDependencyOverrides?.installationProfile ?? getVaultInstallationProfile().profile,
    ensurePrincipal: runtimeDependencyOverrides?.ensurePrincipal ?? ensureAgentRuntimePrincipal,
    getService: runtimeDependencyOverrides?.getService ?? getVaultService,
    broker: runtimeDependencyOverrides?.broker,
    spawnArtifactProcess: runtimeDependencyOverrides?.spawnArtifactProcess ?? spawnWithIsolation,
    stopIsolatedArtifact: runtimeDependencyOverrides?.stopIsolatedArtifact ?? stopIsolatedArtifactProcess,
  };
}

const SAFE_ARTIFACT_ENV = new Set([
  "FLOWDOWN_ACCEPTANCE_SMOKE",
  "FLOWDOWN_TEST_MODE",
  "FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS",
  "FLOWDOWN_DRY_RUN",
  "FLOWDOWN_RUNTIME_TIMEOUT_MS",
]);
const DEFAULT_FLOW_PATH = "/usr/local/bin:/usr/bin:/bin";
const flowVaultInvocations = new Map<string, FlowVaultInvocation>();
/**
 * The catalogue rows this file reads, declared structurally rather than derived
 * from `EasyPluginApi["runtime"]["connections"]["catalogue"]`.
 *
 * The two test lanes resolve different plugin-sdk types: under the plugin
 * project `api.runtime` is typed, under `platform-tests/tsconfig.json` it is `unknown`,
 * so the indexed access compiles in one lane and fails in the other. That split
 * is the #600 lesson -- a green plugin run is not evidence for the tests lane.
 * Naming the two fields this file actually uses is also the honest declaration:
 * an adapter id, and the capability ids under it.
 */
type FlowConnectionCatalogueAdapter = {
  id: string;
  capabilities?: Array<{ id: string }>;
};

type FlowConnectionRuntime = {
  prepareUse: (params: {
    connectionRef: NonNullable<FlowVaultBindingDefinition["connectionRef"]>;
    capability: NonNullable<FlowVaultBindingDefinition["capability"]>;
    access: FlowVaultBindingDefinition["access"];
    caller: { sessionKey: string; agentId: string; projectId?: string };
  }) => Promise<{ bindingId: string; consumer: string; purpose: string }>;
  catalogue?: () => Promise<FlowConnectionCatalogueAdapter[]>;
};
type FlowConnectionRuntimeStore = {
  candidates: FlowConnectionRuntime[];
  preferred?: FlowConnectionRuntime;
};

const UNAVAILABLE_CONNECTIONS_RUNTIME_MESSAGE =
  "Plugin runtime connections are only available while the gateway is running.";
// Plugin register() runs in gateway-bound and hook-only contexts. Retain every
// candidate process-wide so a later unavailable context cannot replace the
// runtime facade used by accepted flows.
const flowConnectionRuntimeStore: FlowConnectionRuntimeStore = ((globalThis as any).__g1_flowConnectionRuntime ??= {
  candidates: [],
});

/**
 * The adapter ids the connections catalogue currently publishes, or [] when
 * no gateway runtime is retained (tests, hook-only contexts). Callers that
 * gate on this must fail open on [] -- an empty answer means "cannot tell",
 * not "none are catalogue-backed".
 */
export async function listFlowConnectionAdapterIds(): Promise<string[]> {
  return Object.keys(await listFlowConnectionCapabilities());
}

/**
 * Adapter id → the capability ids that adapter publishes, or {} when no
 * gateway runtime is retained. Same fail-open contract as the id list: an
 * empty answer means "cannot tell". Used by the pre-flight to refuse a
 * capability the connection does not offer while the operator is still in
 * the chat, rather than at flow_build after the artifact and its tests are
 * done -- which is where `gmail.readonly` (a guess; the id is `gmail`, and
 * readonly is the access field) was caught on 2026-08-23, five minutes late.
 */
export async function listFlowConnectionCapabilities(): Promise<Record<string, string[]>> {
  const runtime = flowConnectionRuntimeStore.preferred ?? flowConnectionRuntimeStore.candidates[0];
  if (!runtime?.catalogue) {
    return {};
  }
  try {
    const adapters = await runtime.catalogue();
    const out: Record<string, string[]> = {};
    for (const adapter of adapters) {
      const id = adapter.id.trim().toLowerCase();
      if (!id) {
        continue;
      }
      out[id] = (adapter.capabilities ?? []).map((capability) => capability.id.trim().toLowerCase()).filter(Boolean);
    }
    return out;
  } catch {
    return {};
  }
}

export function configureFlowConnectionRuntime(runtime: FlowConnectionRuntime | undefined): void {
  if (!runtime) {
    flowConnectionRuntimeStore.candidates = [];
    flowConnectionRuntimeStore.preferred = undefined;
    return;
  }
  if (!flowConnectionRuntimeStore.candidates.includes(runtime)) {
    flowConnectionRuntimeStore.candidates.unshift(runtime);
  }
}

function isUnavailableFlowConnectionRuntime(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message === UNAVAILABLE_CONNECTIONS_RUNTIME_MESSAGE;
}

async function prepareFlowConnectionUse(
  params: Parameters<FlowConnectionRuntime["prepareUse"]>[0],
): ReturnType<FlowConnectionRuntime["prepareUse"]> {
  const candidates = [
    ...flowConnectionRuntimeStore.candidates,
    ...(flowConnectionRuntimeStore.preferred ? [flowConnectionRuntimeStore.preferred] : []),
  ].filter((runtime, index, all) => all.indexOf(runtime) === index);
  if (candidates.length === 0) {
    throw new Error("Flowdown connection resolution is unavailable while the gateway is starting");
  }

  let unavailableError: unknown;
  for (const runtime of candidates) {
    try {
      const prepared = await runtime.prepareUse(params);
      flowConnectionRuntimeStore.preferred = runtime;
      flowConnectionRuntimeStore.candidates = [runtime];
      return prepared;
    } catch (error) {
      if (!isUnavailableFlowConnectionRuntime(error)) {
        flowConnectionRuntimeStore.preferred = runtime;
        throw error;
      }
      unavailableError = error;
      flowConnectionRuntimeStore.candidates = flowConnectionRuntimeStore.candidates.filter(
        (candidate) => candidate !== runtime,
      );
      if (flowConnectionRuntimeStore.preferred === runtime) {
        flowConnectionRuntimeStore.preferred = undefined;
      }
    }
  }

  throw unavailableError ?? new Error("Flowdown connection resolution is unavailable while the gateway is starting");
}

/**
 * Explain a failed flow vault setup in terms the agent can act on.
 *
 * A Vault denial used to arrive here as a bare "Vault access denied", because
 * the service recorded its detail code to the audit log and threw the reason
 * away (#608). The agent then had nothing to report but the failure itself.
 * The reason now travels on the error, so it is named here, and for a binding
 * mismatch the line says which principal the binding belongs to versus which
 * one is running -- the fact that identifies a chat-minted binding a flow can
 * never open (#607) without reading a transcript.
 */
export function formatFlowVaultSetupFailure(
  principalId: string,
  cause: unknown,
  runProject?: { projectId: string; flowProjectIds: readonly string[] },
): string {
  const denial = cause as { name?: unknown; reason?: unknown; detail?: unknown } | null;
  const reason =
    denial && denial.name === "VaultAccessDeniedError" && typeof denial.reason === "string" ? denial.reason : undefined;
  const specifics = denial && typeof denial.detail === "string" && denial.detail.trim() ? denial.detail : undefined;
  const raw = cause instanceof Error ? cause.message : String(cause);
  const detail = (specifics ?? raw).replace(/\s+/gu, " ").trim().slice(0, 500);
  const head = `Flowdown vault session setup failed for ${principalId}`;
  // A manual start runs in the CALLER's Project by design -- flow membership is
  // visibility, not execution authority (2026-07-30, dc44819b9). That is
  // correct and stays. But the run's Project is also the vault authorisation
  // Project, so starting a flow from a chat in another Project can deny a
  // binding that is perfectly good, and the denial then reads as a credential
  // fault with nothing pointing at the Project. Say it here, where both facts
  // are known. Diagnosis only: nothing is refused that was not already denied.
  const projectNote =
    runProject && runProject.flowProjectIds.length > 0 && !runProject.flowProjectIds.includes(runProject.projectId)
      ? ` This run is in Project ${runProject.projectId}, which is not one of the flow's (${runProject.flowProjectIds.join(", ")});` +
        " a manual start runs in the caller's Project, and a binding granted in the flow's own Project will not open here."
      : "";
  if (reason) {
    return `${head}: ${reason}${detail ? ` -- ${detail}` : ""}${projectNote}`;
  }
  return `${head}${detail ? `: ${detail}` : ": unknown error"}${projectNote}`;
}

/** Returns a trusted binding only for its owning run. Do not serialise it. */
export function getFlowVaultInvocationBinding(runId: string, name: string): FlowVaultInvocationBinding | undefined {
  const binding = flowVaultInvocations.get(runId)?.bindings.get(name);
  if (!binding || binding.expiresAt <= Date.now()) {
    return undefined;
  }
  return binding;
}

/** Explicit artifact release and process cleanup both converge on this path. */
export async function releaseFlowVaultInvocationBinding(runId: string, name: string): Promise<boolean> {
  const invocation = flowVaultInvocations.get(runId);
  if (!invocation?.bindings.has(name)) {
    return false;
  }
  await invocation.release(name);
  return true;
}

/** The complete vault projection allowed across the artifact boundary. */
export function serialiseFlowVaultChildMetadata(
  descriptors: Record<string, { expiresAt: number }>,
): Record<string, { expiresAt: number }> {
  return Object.fromEntries(
    Object.entries(descriptors).map(([name, descriptor]) => [
      name,
      {
        expiresAt: descriptor.expiresAt,
      },
    ]),
  );
}

/** Test-only registry seam. Production entries are created by openFlowVaultInvocation. */
export function registerFlowVaultInvocationForTests(params: {
  runId: string;
  bindings: Array<{
    name: string;
    expiresAt?: number;
    runtimeIdentity?: string;
    capability?: string;
    sessionId?: string;
  }>;
}): void {
  const bindings = new Map<string, FlowVaultInvocationBinding>();
  const descriptors: FlowVaultInvocation["descriptors"] = {};
  for (const entry of params.bindings) {
    const expiresAt = entry.expiresAt ?? Date.now() + 60_000;
    bindings.set(entry.name, {
      name: entry.name,
      expiresAt,
      runtimeIdentity: entry.runtimeIdentity ?? "flow-test-uid",
      capability: entry.capability ?? "test-capability",
      context: {} as VaultAuthorizationContext,
      session: { id: entry.sessionId ?? `session_${entry.name}` } as VaultUseSession,
      maxConcurrentRequests: 1,
    });
    descriptors[entry.name] = { expiresAt };
  }
  const release = async (name: string) => {
    bindings.delete(name);
    delete descriptors[name];
  };
  flowVaultInvocations.set(params.runId, {
    descriptors,
    bindings,
    release,
    cleanup: async () => {
      flowVaultInvocations.delete(params.runId);
      bindings.clear();
    },
  });
}

export function clearFlowVaultInvocationsForTests(): void {
  flowVaultInvocations.clear();
}

export function flowRuntimePrincipalId(workspaceId: string, flowName: string): string {
  return `flow:${requiredString(workspaceId, "workspaceId")}:${requiredString(flowName, "flowName")}`;
}

export function parseFlowVaultBindingDefinitions(value: unknown): FlowVaultBindingDefinition[] {
  const credentials =
    isPlainObject(value) && Array.isArray(value.credentials) ? value.credentials : Array.isArray(value) ? value : [];
  if (credentials.length > 32) {
    throw new Error("Flowdown vault bindings exceed the per-artifact limit of 32");
  }

  const definitions: FlowVaultBindingDefinition[] = [];
  const names = new Set<string>();
  for (const entry of credentials) {
    const legacy =
      typeof entry === "string" ||
      (isPlainObject(entry) &&
        (typeof entry.envVar === "string" ||
          typeof entry.path === "string" ||
          typeof entry.file === "string" ||
          typeof entry.credentialsPath === "string" ||
          (typeof entry.name === "string" && /\.json$/iu.test(entry.name))));
    if (legacy) {
      throw new Error(
        "Flowdown credential files and *_CREDENTIALS_PATH bindings are retired. " +
          "Use heal-vault-migration, approve an exact broker binding, then recompile with " +
          "{name, bindingId, consumer, purpose}. Plaintext fallback is disabled.",
      );
    }
    if (!isPlainObject(entry)) {
      throw new Error("Flowdown vault binding must be an object");
    }
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const connection = isPlainObject(entry.connectionRef) ? entry.connectionRef : undefined;
    const connectionId = typeof connection?.id === "string" ? connection.id.trim() : "";
    const connectionAdapter = typeof connection?.adapter === "string" ? connection.adapter.trim().toLowerCase() : "";
    const capability = typeof entry.capability === "string" ? entry.capability.trim().toLowerCase() : "";
    const access = typeof entry.access === "string" ? entry.access.trim().toLowerCase() : entry.access;
    const bindingId = typeof entry.bindingId === "string" ? entry.bindingId.trim() : "";
    const consumer = typeof entry.consumer === "string" ? entry.consumer.trim() : "";
    const purpose = typeof entry.purpose === "string" ? entry.purpose.trim() : "";
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(name)) {
      throw new Error("Flowdown vault binding name must use 1-64 lowercase letters, numbers, '_' or '-'");
    }
    if (connection) {
      // Six conditions used to share one sentence that named none of them. A
      // worker read "requires connectionRef and capability only" as "remove the
      // optional fields", stripped `access`, got the same error, and could not
      // learn that the capability FORMAT was the problem -- `gmail.readonly`,
      // an id with the access level folded in. Say which one failed.
      const faults: string[] = [];
      if (connection.source !== "connection") {
        faults.push(`connectionRef.source must be "connection"`);
      }
      if (connection.provider !== "easy") {
        faults.push(`connectionRef.provider must be "easy"`);
      }
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(connectionAdapter)) {
        faults.push(
          `connectionRef.adapter must be a catalogue adapter id (lowercase letters, digits, hyphens), got '${connectionAdapter}'`,
        );
      }
      if (!connectionId) {
        faults.push("connectionRef.id is required");
      } else if (connectionId.length > 200) {
        faults.push("connectionRef.id is too long");
      }
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(capability)) {
        faults.push(
          `capability must be the adapter's published capability id -- lowercase letters, digits and hyphens, e.g. 'gmail', 'calendar', 'drive' -- got '${capability}'` +
            (capability.includes(".")
              ? `; '${capability}' folds the access level into the id: use '${capability.split(".")[0]}' and put the level in access`
              : ""),
        );
      }
      if (access !== undefined && (typeof access !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(access))) {
        faults.push(`access must be readonly or readwrite, got '${textFromUnknown(access)}'`);
      }
      for (const [field, value] of [
        ["bindingId", bindingId],
        ["consumer", consumer],
        ["purpose", purpose],
      ] as const) {
        if (value) {
          faults.push(`${field} belongs to an opaque vault binding and cannot be combined with connectionRef`);
        }
      }
      if (faults.length > 0) {
        throw new Error(
          `Flowdown connection binding '${name || "unnamed"}' is not valid: ${faults.join("; ")}. ` +
            "A catalogue connection declares {name, connectionRef: {source, provider, adapter, id}, capability} and optionally access.",
        );
      }
      if (names.has(name)) {
        throw new Error(`Flowdown vault binding name is duplicated: ${name}`);
      }
      names.add(name);
      // The faults block above has established access is a string when present.
      const accessValue = typeof access === "string" ? access : undefined;
      definitions.push({
        name,
        connectionRef: {
          source: "connection",
          provider: "easy",
          adapter: connectionAdapter,
          id: connectionId,
        },
        capability,
        ...(accessValue ? { access: accessValue } : {}),
      });
      continue;
    }
    if (!bindingId || !consumer || !purpose) {
      // A declaration with no identifier at all reaches here, and naming only
      // the opaque shape sent a build chat off to mint one with `oc_vault
      // request` -- which mints for the calling agent with proxy transport and
      // can never be opened by a flow run. Name both shapes, and put the
      // catalogue one first: for a connections-backed credential the vault item
      // id IS the connectionRef id, so connectionRef is the reachable answer.
      const shapeless = !bindingId && !consumer && !purpose;
      throw new Error(
        shapeless
          ? `Flowdown credential '${name || "unnamed"}' declares no binding identity. ` +
              "A catalogue connection (google-workspace and other adapters) declares " +
              "connectionRef {source, provider, adapter, id} plus capability; the " +
              "connection's vault item id is that connectionRef id. A long-tail service " +
              "with no adapter declares bindingId, consumer and purpose. The build chat " +
              "resolves whichever applies and seals it."
          : `Flowdown vault binding '${name || "unnamed"}' requires bindingId, consumer and purpose`,
      );
    }
    if (names.has(name)) {
      throw new Error(`Flowdown vault binding name is duplicated: ${name}`);
    }
    names.add(name);
    definitions.push({ name, bindingId, consumer, purpose });
  }
  return definitions;
}

export async function resolveFlowVaultBindingDefinition(params: {
  definition: FlowVaultBindingDefinition;
  principalId: string;
  projectId?: string;
  sessionKey: string;
}): Promise<{ name: string; bindingId: string; consumer: string; purpose: string }> {
  const definition = params.definition;
  if (definition.bindingId && definition.consumer && definition.purpose) {
    return {
      name: definition.name,
      bindingId: definition.bindingId,
      consumer: definition.consumer,
      purpose: definition.purpose,
    };
  }
  if (!definition.connectionRef || !definition.capability) {
    throw new Error(`Flowdown credential binding '${definition.name}' is incomplete`);
  }
  const prepared = await prepareFlowConnectionUse({
    connectionRef: definition.connectionRef,
    capability: definition.capability,
    access: definition.access,
    caller: {
      sessionKey: params.sessionKey,
      agentId: params.principalId,
      projectId: params.projectId,
    },
  });
  return {
    name: definition.name,
    bindingId: prepared.bindingId,
    consumer: prepared.consumer,
    purpose: prepared.purpose,
  };
}

function readArtifactVaultBindings(artifact: FlowArtifactSpec): FlowVaultBindingDefinition[] {
  const encoded = artifact.env?.[FLOWDOWN_VAULT_BINDINGS_ENV];
  if (encoded) {
    try {
      return parseFlowVaultBindingDefinitions(JSON.parse(encoded));
    } catch (cause) {
      if (cause instanceof Error && cause.message.startsWith("Flowdown")) {
        throw cause;
      }
      throw new Error("Flowdown vault binding metadata is invalid; recompile via heal-vault-migration", {
        cause,
      });
    }
  }
  if (!artifact.cwd) {
    return [];
  }
  const manifestPath = nodePath.join(artifact.cwd, "manifest.json");
  if (!nodeFs.existsSync(manifestPath)) {
    return [];
  }
  try {
    const manifest = JSON.parse(nodeFs.readFileSync(manifestPath, "utf8")) as unknown;
    const bindings = isPlainObject(manifest) && isPlainObject(manifest.bindings) ? manifest.bindings : undefined;
    return parseFlowVaultBindingDefinitions(bindings);
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("Flowdown")) {
      throw cause;
    }
    throw new Error("Flowdown manifest vault bindings are invalid; recompile via heal-vault-migration", {
      cause,
    });
  }
}

function safeArtifactEnvironment(env: Record<string, string> | undefined): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key === FLOWDOWN_VAULT_BINDINGS_ENV) {
      continue;
    }
    if (!SAFE_ARTIFACT_ENV.has(key)) {
      const migration = /(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY|CREDENTIALS_PATH)/iu.test(key)
        ? " Migrate credentials with heal-vault-migration; plaintext fallback is disabled."
        : " Move runtime configuration to bindings.json.";
      throw new Error(`Flowdown artifact env '${key}' is not allowed.${migration}`);
    }
    safe[key] = value;
  }
  return safe;
}

function cleanPlatformEnvironment(platform: NodeJS.Platform): Record<string, string> {
  if (platform === "win32") {
    const source = process.env;
    const result: Record<string, string> = {};
    for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP", "Path", "PATH"]) {
      const value = source[key];
      if (value) {
        result[key] = value;
      }
    }
    return result;
  }
  return {
    PATH: DEFAULT_FLOW_PATH,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TMPDIR: "/tmp",
  };
}

function isolatedIdentityEnvironment(
  platform: NodeJS.Platform,
  principal?: IsolatedAgentRuntimePrincipal,
): Record<string, string> {
  const env = cleanPlatformEnvironment(platform);
  if (principal) {
    env.HOME = principal.homeDir;
    env.USER = principal.username;
    env.LOGNAME = principal.username;
    env.SHELL = principal.shell;
  } else if (platform !== "win32") {
    env.HOME = homedir();
  }
  return env;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * The command sshd runs for an isolated artifact.
 *
 * When `pidFile` is given the shell records its OWN pid there before `exec`,
 * and `exec` replaces that shell -- so the recorded pid IS the artifact's. That
 * is the only handle a stop has on the remote process: `ssh -T` allocates no
 * tty, so sshd never signals the command when the client goes away, and killing
 * the local client leaves the artifact running (verify-58).
 */
function remoteArtifactCommand(params: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  pidFile?: string;
}): string {
  const assignments = Object.entries(params.env)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => shellQuote(`${key}=${value}`));
  return [
    "cd",
    "--",
    shellQuote(params.cwd),
    "&&",
    ...(params.pidFile ? ["printf", "'%s\\n'", '"$$"', ">", shellQuote(params.pidFile), "&&"] : []),
    "exec",
    "/usr/bin/env",
    "-i",
    "--",
    ...assignments,
    shellQuote(params.command),
    ...params.args.map(shellQuote),
  ].join(" ");
}

/**
 * The script a stop runs on the runtime host, as the run's own principal.
 *
 * Signals the process GROUP first (an artifact that spawned children leaves
 * them behind otherwise), then the process, then waits for it to actually go
 * before escalating. Exits non-zero while the process is still alive, so the
 * caller can record that the stop was not confirmed rather than assume it.
 */
export function buildRemoteArtifactStopScript(params: { pidFile: string; graceMs?: number }): string {
  const file = shellQuote(params.pidFile);
  const tries = Math.max(1, Math.round((params.graceMs ?? 5_000) / 250));
  return [
    `pid=$(cat ${file} 2>/dev/null || true)`,
    `if [ -z "$pid" ]; then exit 0; fi`,
    `kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true`,
    `i=0`,
    `while [ $i -lt ${tries} ]; do`,
    `  if ! kill -0 "$pid" 2>/dev/null; then rm -f ${file}; exit 0; fi`,
    `  i=$((i+1)); sleep 0.25`,
    `done`,
    `kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true`,
    `if kill -0 "$pid" 2>/dev/null; then exit 1; fi`,
    `rm -f ${file}; exit 0`,
  ].join("\n");
}

/**
 * Drop the artifact's pid file once the process has gone on its own.
 *
 * The remote shell writes the file before `exec` and, until this, only the stop
 * script ever removed it -- so every run that finished naturally left one
 * behind for ever (two live ones observed on mai, 2026-08-31). That is not just
 * litter: the number it holds can be reused by an unrelated process, and the
 * stop script signals a process GROUP by it.
 *
 * Deliberately NOT called on the stop path. There the file is the only handle
 * on a remote process that may have survived an unconfirmed stop, and the stop
 * script removes it itself once the process is confirmed gone.
 */
function removeArtifactPidFile(pidFile: string | undefined): void {
  if (!pidFile) {
    return;
  }
  try {
    nodeFs.rmSync(pidFile, { force: true });
  } catch {
    // Best effort: a file a stop already removed, or a run that never wrote
    // one, is the ordinary case rather than a failure.
  }
}

/**
 * Reach the remote process as the run's own principal and stop it. Resolves
 * true when the host confirmed the process is gone.
 */
function stopIsolatedArtifactProcess(params: { isolation: RuntimeIsolation; pidFile: string }): Promise<boolean> {
  const isolation = params.isolation;
  if (isolation.mode !== "isolated") {
    return Promise.resolve(true);
  }
  const script = buildRemoteArtifactStopScript({ pidFile: params.pidFile });
  return new Promise<boolean>((resolve) => {
    const child = spawn("ssh", runtimeSshArgs(isolation.principal, script), {
      env: {
        PATH: DEFAULT_FLOW_PATH,
        HOME: homedir(),
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
      },
      windowsHide: true,
    });
    child.stdin.end();
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

function runtimeSshArgs(principal: IsolatedAgentRuntimePrincipal, command: string): string[] {
  return [
    "-T",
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
    command,
  ];
}

function spawnWithIsolation(params: {
  isolation: RuntimeIsolation;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Where the remote shell records its pid, so a stop can reach it. */
  pidFile?: string;
}): ChildProcessWithoutNullStreams {
  if (params.isolation.mode === "direct") {
    return spawn(params.command, params.args, {
      cwd: params.cwd,
      env: params.env,
      windowsHide: true,
    });
  }
  const remote = remoteArtifactCommand(params);
  return spawn("ssh", runtimeSshArgs(params.isolation.principal, remote), {
    env: {
      PATH: DEFAULT_FLOW_PATH,
      HOME: homedir(),
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
    windowsHide: true,
  });
}

async function resolveRuntimeIsolation(params: {
  principalId: string;
  workspaceRoot: string;
  additionalWorkspace?: string;
  readOnlyWorkspace?: string;
  legacyCredentialAccess: boolean;
}): Promise<RuntimeIsolation> {
  const dependencies = runtimeDependencies();
  if (dependencies.platform !== "linux") {
    return { mode: "direct", platform: dependencies.platform };
  }
  const workspaceRoot = nodePath.resolve(params.workspaceRoot);
  const resolution = await dependencies.ensurePrincipal({
    agentId: params.principalId,
    workspaceRoot,
    platform: "linux",
    legacyCredentialAccess: params.legacyCredentialAccess,
  });
  if (resolution.status !== "isolated") {
    const reason =
      resolution.status === "unavailable" ? resolution.reason : `unsupported platform ${resolution.platform}`;
    throw new Error(`Flowdown execution denied: Linux runtime isolation is unavailable (${reason})`);
  }
  if (params.additionalWorkspace) {
    const additional = await dependencies.ensurePrincipal({
      agentId: params.principalId,
      workspaceRoot: nodePath.resolve(params.additionalWorkspace),
      platform: "linux",
      legacyCredentialAccess: params.legacyCredentialAccess,
    });
    if (
      additional.status !== "isolated" ||
      additional.principal.runtimeIdentity !== resolution.principal.runtimeIdentity
    ) {
      throw new Error("Flowdown execution denied: app-data isolation could not be established");
    }
  }
  if (params.readOnlyWorkspace) {
    const additional = await dependencies.ensurePrincipal({
      agentId: params.principalId,
      workspaceRoot: nodePath.resolve(params.readOnlyWorkspace),
      workspaceAccess: "readonly",
      platform: "linux",
      legacyCredentialAccess: params.legacyCredentialAccess,
    });
    if (
      additional.status !== "isolated" ||
      additional.principal.runtimeIdentity !== resolution.principal.runtimeIdentity
    ) {
      throw new Error("Flowdown execution denied: accepted-artifact isolation could not be established");
    }
  }
  return { mode: "isolated", platform: "linux", principal: resolution.principal };
}

async function releaseFlowVaultSessions(
  service: VaultService,
  broker: ReturnType<typeof getVaultBrokerControl>,
  sessions: Iterable<FlowVaultInvocationBinding>,
): Promise<void> {
  for (const entry of sessions) {
    await broker.revoke("session", entry.session.id).catch(() => 0);
    try {
      service.releaseUseSession(entry.context, entry.session.id);
    } catch {
      // A broker disconnect or an explicit artifact release may have won the race.
    }
  }
}

/**
 * One declared credential's fate at acceptance (#606).
 *
 * - `openable`: a session opened as the flow principal and was released.
 * - `refused`: definite -- the binding can never open for this principal, now
 *   or later. Only two things are: `binding_mismatch` (no grant re-homes a
 *   principal) and a binding that opens but carries a transport the run path
 *   will refuse (nobody changes that without re-minting). Every other denial
 *   is a state somebody can change.
 * - `pending_approval`: the flow principal has no `use` grant yet -- whether
 *   that surfaces resolving a connectionRef (`requestUse` → policy_denied) or
 *   opening an existing binding (`openUseSession` → policy_denied, the same
 *   condition by a different door). The operator can grant it; the build is
 *   fine. Accept it with activation withheld and say so.
 * - `withheld`: a denial that is true now and may not be at run time
 *   (`binding_unavailable`, `binding_expired`) -- the seal is re-resolved at
 *   start. Not a refusal.
 * - `error`: the probe itself could not run (broker down, runtime dependency
 *   missing). Says nothing about the binding. Never a refusal.
 */
export type FlowVaultDryOpenOutcome =
  | { name: string; status: "openable" }
  | { name: string; status: "refused"; reason: string; message: string }
  | { name: string; status: "pending_approval"; reason: string; message: string }
  | { name: string; status: "withheld"; reason: string; message: string }
  | { name: string; status: "error"; message: string };

// The test for membership here is "nobody can fix this without re-minting",
// not the severity of the code. binding_mismatch is definite because no grant
// re-homes a principal; the transport refusal below is definite because no
// grant changes a minted binding's shape. policy_denied is NOT in this set:
// at the open step it means "no use grant", which an operator can give. If a
// fifth code ever arrives, apply that test rather than pattern-matching on
// the name.
const DEFINITE_DENIALS = new Set(["binding_mismatch"]);
const TRANSIENT_DENIALS = new Set(["binding_unavailable", "binding_expired"]);

function readVaultDenial(cause: unknown): { reason: string; detail?: string } | undefined {
  // By name, not instanceof: the class the plugin imports from the SDK
  // declaration is not necessarily the instance the runtime throws.
  const denial = cause as { name?: unknown; reason?: unknown; detail?: unknown } | null;
  if (!denial || denial.name !== "VaultAccessDeniedError" || typeof denial.reason !== "string") {
    return undefined;
  }
  return {
    reason: denial.reason,
    detail: typeof denial.detail === "string" && denial.detail.trim() ? denial.detail : undefined,
  };
}

/**
 * Open every credential a build declares AS THE FLOW PRINCIPAL, make no call,
 * release. Acceptance used to substitute an empty vault invocation, so
 * "binding gate passed" meant "the JSON parsed", and a build passed 5/5
 * acceptance runs today then failed its first real start with
 * `binding_mismatch` before any Gmail call (#606).
 *
 * The probe is deliberately the run path's own open, not an approximation of
 * it -- same principal derivation, same isolation (so the same
 * `runtimeIdentity`, which `#sessionBinding` requires), same
 * `resolveFlowVaultBindingDefinition` for consumer and purpose (both are part
 * of the binding match; resolving them any other way would produce a false
 * `binding_mismatch` here on a binding that opens fine at run time). A probe
 * that has to differ from the real open is a probe that can disagree with it.
 *
 * What `openable` does NOT promise: the probe never calls `broker.register`,
 * which the run path does after the open. A broker that accepts the session
 * but rejects registration passes here and fails the run. "No call made" is
 * the right scope for acceptance and broker faults are the `error` bucket, so
 * this is stated rather than widened.
 *
 * The project is the build's `executionProjectId`. Acceptance runs start under
 * the Default project, so inheriting theirs would false-refuse any flow that
 * lives in a real one; and a manual start may name a project the flow is not
 * in (#614). The build's own project is the one a build is certain of.
 */
export async function dryOpenFlowVaultBindings(params: {
  workspaceId: string;
  flowName: string;
  projectId: string;
  definitions: FlowVaultBindingDefinition[];
  /** Distinguishes this probe's session from a real run's in the audit log. */
  attemptId: string;
}): Promise<FlowVaultDryOpenOutcome[]> {
  if (params.definitions.length === 0) {
    return [];
  }
  const outcomes: FlowVaultDryOpenOutcome[] = [];
  const basePrincipalId = flowRuntimePrincipalId(params.workspaceId, params.flowName);
  const sessionKey = `flow-build:${params.attemptId}`;

  let service: Awaited<ReturnType<ReturnType<typeof runtimeDependencies>["getService"]>>;
  let broker: ReturnType<typeof getVaultBrokerControl>;
  let isolation: RuntimeIsolation;
  try {
    const dependencies = runtimeDependencies();
    service = await dependencies.getService();
    broker = dependencies.broker ?? getVaultBrokerControl();
    isolation = await resolveRuntimeIsolation({
      principalId: secureAgentRuntimePrincipalId(basePrincipalId),
      workspaceRoot: workspaceLocalPath(params.workspaceId) ?? process.cwd(),
      legacyCredentialAccess: false,
    });
  } catch (cause) {
    // The probe could not even be set up. That is a fact about this host, not
    // about any binding; report it on every credential and refuse none.
    const message = cause instanceof Error ? cause.message : String(cause);
    return params.definitions.map((definition) => ({
      name: definition.name,
      status: "error" as const,
      message: `credential probe unavailable: ${message}`,
    }));
  }
  if (isolation.mode !== "isolated") {
    return params.definitions.map((definition) => ({
      name: definition.name,
      status: "error" as const,
      message: "credential probe needs Linux runtime isolation; this host cannot open vault sessions",
    }));
  }

  for (const definition of params.definitions) {
    // Step 1: resolve. For a connectionRef this is where a missing use grant
    // surfaces -- `requestUse` denies `policy_denied` when the flow principal
    // has no grant yet. That is the same code a real policy refusal carries,
    // so the STEP is the discriminator, not the code: a connection the flow
    // cannot yet resolve is something the operator can grant; an existing
    // binding that will not open is not.
    let resolved: Awaited<ReturnType<typeof resolveFlowVaultBindingDefinition>>;
    try {
      resolved = await resolveFlowVaultBindingDefinition({
        definition,
        principalId: basePrincipalId,
        projectId: params.projectId,
        sessionKey,
      });
    } catch (cause) {
      const denial = readVaultDenial(cause);
      if (denial && definition.connectionRef) {
        outcomes.push({
          name: definition.name,
          status: "pending_approval",
          reason: denial.reason,
          message:
            `connection '${definition.name}' has no use grant for ${basePrincipalId} yet` +
            ` (${denial.reason}${denial.detail ? ` -- ${denial.detail}` : ""}); ` +
            "the build can be accepted and activated once the operator grants it",
        });
        continue;
      }
      outcomes.push({
        name: definition.name,
        status: "error",
        message: `could not resolve '${definition.name}': ${cause instanceof Error ? cause.message : String(cause)}`,
      });
      continue;
    }

    // Step 2: open as the flow principal, then release. The session goes into
    // the release path the instant it opens -- before anything can throw --
    // which is the leak the run path had until 78b04f183 and which a per-build
    // probe would otherwise hit routinely.
    const context: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: basePrincipalId,
      agentId: basePrincipalId,
      projectId: params.projectId,
      sessionKey,
      runtimeIdentity: isolation.principal.runtimeIdentity,
      consumer: resolved.consumer,
      purpose: resolved.purpose,
      mainAgent: false,
      sandboxed: false,
      passthrough: false,
    };
    let opened: Awaited<ReturnType<typeof service.openUseSession>> | undefined;
    try {
      opened = await service.openUseSession(context, { bindingId: resolved.bindingId });
      // The run path enforces the policy shape after the open, and refuses a
      // proxy-transport binding -- which is exactly what a chat-minted one
      // carries (#607). A probe that skipped this would report `openable` on a
      // binding the first real start then rejects, which is #606's own sentence.
      const policy = opened.binding.policy as { protocol?: string; transport?: string };
      if (policy.protocol !== "http" || policy.transport !== "structured") {
        outcomes.push({
          name: definition.name,
          status: "refused",
          reason: "policy_transport",
          message:
            `'${definition.name}' opens for ${basePrincipalId} but carries ` +
            `${policy.protocol ?? "?"}/${policy.transport ?? "?"}; ` +
            "a flow run requires the structured HTTP broker policy, and a binding's transport cannot be changed without re-minting",
        });
      } else {
        outcomes.push({ name: definition.name, status: "openable" });
      }
    } catch (cause) {
      const denial = readVaultDenial(cause);
      const where = `${denial?.reason ?? "error"}${denial?.detail ? ` -- ${denial.detail}` : ""}`;
      if (denial && DEFINITE_DENIALS.has(denial.reason)) {
        outcomes.push({
          name: definition.name,
          status: "refused",
          reason: denial.reason,
          message: `'${definition.name}' can never be opened by ${basePrincipalId}: ${where}`,
        });
      } else if (denial && denial.reason === "policy_denied") {
        // No `use` grant on the item for the flow principal. Grantable; the
        // same condition the resolve step reports, arriving by a different
        // door because the binding already existed.
        outcomes.push({
          name: definition.name,
          status: "pending_approval",
          reason: denial.reason,
          message:
            `'${definition.name}' has no use grant for ${basePrincipalId} yet (${where}); ` +
            "the build can be accepted and activated once the operator grants it",
        });
      } else if (denial && TRANSIENT_DENIALS.has(denial.reason)) {
        outcomes.push({
          name: definition.name,
          status: "withheld",
          reason: denial.reason,
          message: `'${definition.name}' is not openable right now (${where}); the seal is re-resolved at start`,
        });
      } else {
        outcomes.push({
          name: definition.name,
          status: "error",
          message: `probe of '${definition.name}' failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        });
      }
    } finally {
      if (opened) {
        await releaseFlowVaultSessions(service, broker, [
          {
            name: definition.name,
            expiresAt: opened.session.expiresAt,
            runtimeIdentity: isolation.principal.runtimeIdentity,
            context,
            session: opened.session,
            maxConcurrentRequests: opened.binding.limits.maxConcurrentRequests,
            capability: opened.capability,
          },
        ]);
      }
    }
  }
  return outcomes;
}

/** The credential declarations a build carries, for the acceptance probe. */
export function readFlowBuildVaultBindings(artifact: FlowArtifactSpec): FlowVaultBindingDefinition[] {
  return readArtifactVaultBindings(artifact);
}

async function openFlowVaultInvocation(params: {
  run: FlowRun;
  definitions: FlowVaultBindingDefinition[];
  isolation: RuntimeIsolation;
}): Promise<FlowVaultInvocation> {
  if (params.definitions.length === 0) {
    return {
      descriptors: {},
      bindings: new Map(),
      release: async () => undefined,
      cleanup: async () => undefined,
    };
  }
  if (params.isolation.mode !== "isolated") {
    throw new Error(
      "Flowdown vault use requires Linux runtime isolation; Windows development runs cannot use credentials",
    );
  }

  const dependencies = runtimeDependencies();
  const service = await dependencies.getService();
  const broker = dependencies.broker ?? getVaultBrokerControl();
  const principalId = flowRuntimePrincipalId(params.run.workspaceId, params.run.flowName);
  const bindings = new Map<string, FlowVaultInvocationBinding>();
  const descriptors: FlowVaultInvocation["descriptors"] = {};
  const release = async (name: string) => {
    const entry = bindings.get(name);
    if (!entry) {
      return;
    }
    bindings.delete(name);
    delete descriptors[name];
    await releaseFlowVaultSessions(service, broker, [entry]);
  };
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      flowVaultInvocations.delete(params.run.id);
      // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: `release` deletes from the bindings map it is walking.
      for (const name of [...bindings.keys()]) {
        await release(name);
      }
    })());

  try {
    for (const definition of params.definitions) {
      const resolved = await resolveFlowVaultBindingDefinition({
        definition,
        principalId,
        projectId: params.run.projectId,
        sessionKey: `flow-run:${params.run.id}`,
      });
      const context: VaultAuthorizationContext = {
        principalType: "agent",
        principalId,
        agentId: principalId,
        projectId: params.run.projectId,
        sessionKey: `flow-run:${params.run.id}`,
        runtimeIdentity: params.isolation.principal.runtimeIdentity,
        consumer: resolved.consumer,
        purpose: resolved.purpose,
        mainAgent: false,
        sandboxed: false,
        passthrough: false,
      };
      const opened = await service.openUseSession(context, { bindingId: resolved.bindingId });
      const sessionEntry: FlowVaultInvocationBinding = {
        name: definition.name,
        expiresAt: opened.session.expiresAt,
        runtimeIdentity: params.isolation.principal.runtimeIdentity,
        context,
        session: opened.session,
        maxConcurrentRequests: opened.binding.limits.maxConcurrentRequests,
        capability: opened.capability,
      };
      // The session is open from here, and `cleanup` only releases what has
      // reached `bindings`. Anything that throws in between therefore leaks a
      // live vault session until its timeout -- which the policy check below
      // did, for any binding that matched principal, project, consumer and
      // purpose but carried the wrong transport.
      try {
        if (opened.binding.policy.protocol !== "http" || opened.binding.policy.transport !== "structured") {
          throw new Error(`Flowdown vault binding '${definition.name}' must use the structured HTTP broker policy`);
        }
        await broker.register(opened, context);
      } catch (error) {
        await releaseFlowVaultSessions(service, broker, [sessionEntry]);
        throw error;
      }
      bindings.set(definition.name, sessionEntry);
      descriptors[definition.name] = {
        expiresAt: opened.session.expiresAt,
      };
    }
    const invocation = { descriptors, bindings, release, cleanup };
    flowVaultInvocations.set(params.run.id, invocation);
    return invocation;
  } catch (cause) {
    await cleanup();
    throw new Error(
      formatFlowVaultSetupFailure(principalId, cause, {
        projectId: params.run.projectId,
        flowProjectIds: listProjectsForEntity(
          "flow",
          flowProjectEntityId(params.run.workspaceId, params.run.flowName),
        ).map((project) => project.id),
      }),
      { cause },
    );
  }
}

function buildFlowInvocationEnvironment(params: {
  platform: NodeJS.Platform;
  principal?: IsolatedAgentRuntimePrincipal;
  artifactEnv?: Record<string, string>;
  run: FlowRun;
  invocationReason: "trigger" | "direct" | "resume";
  runtimeEndpoint: string;
  runtimeGrantId: string;
  flowdownCliPath: string;
  appDataDir: string;
  inputEnvironment: Record<string, string>;
  resumeEnvironment?: Record<string, string>;
  configPath?: string | null;
  vaultDescriptors?: FlowVaultInvocation["descriptors"];
}): Record<string, string> {
  const installationProfile = runtimeDependencies().installationProfile;
  const artifactEnvironment = { ...params.artifactEnv };
  delete artifactEnvironment[FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV];
  const hasVaultBindings = Boolean(params.vaultDescriptors && Object.keys(params.vaultDescriptors).length > 0);
  const runtimeProfile = hasVaultBindings ? "vault-native" : installationProfile;
  const compatibilityEnvironment =
    runtimeProfile === "legacy-compatible"
      ? buildAgentRuntimeBaseEnv({
          sourceEnv: process.env,
          platform: params.platform,
          installationProfile: runtimeProfile,
        })
      : isolatedIdentityEnvironment(params.platform, params.principal);
  const baseEnvironment = params.principal
    ? applyAgentRuntimePrincipalEnv(compatibilityEnvironment, params.principal)
    : compatibilityEnvironment;
  const env: Record<string, string> = {
    ...baseEnvironment,
    ...(runtimeProfile === "legacy-compatible"
      ? buildAgentRuntimeBaseEnv({
          sourceEnv: artifactEnvironment,
          platform: params.platform,
          installationProfile: runtimeProfile,
        })
      : safeArtifactEnvironment(artifactEnvironment)),
    EASY_RUN_ID: params.run.id,
    EASY_WORKSPACE_ID: params.run.workspaceId,
    EASY_FLOW_NAME: params.run.flowName,
    EASY_AGENT_ID: params.run.agentId,
    EASY_INVOCATION_REASON: params.invocationReason,
    ...params.resumeEnvironment,
    ...params.inputEnvironment,
    FLOWDOWN_RUNTIME_ENDPOINT: params.runtimeEndpoint,
    FLOWDOWN_CAPABILITY_GRANT: params.runtimeGrantId,
    FLOWDOWN_RUNTIME_TRANSPORT: "cli",
    FLOWDOWN_CLI_PATH: params.flowdownCliPath,
    FLOWDOWN_APP_DATA_DIR: params.appDataDir,
    ...(params.configPath ? { FLOWDOWN_FLOW_CONFIG_PATH: params.configPath } : {}),
  };
  // The artifact spec carries compile-time binding definitions in this key.
  // Never expose those definitions to the child as runtime metadata. Only the
  // trusted invocation descriptors below may populate the runtime shape.
  delete env[FLOWDOWN_VAULT_BINDINGS_ENV];
  if (params.vaultDescriptors && Object.keys(params.vaultDescriptors).length > 0) {
    // Names and expiry are informational only. Binding IDs and broker
    // capabilities remain in the gateway-memory invocation registry.
    env[FLOWDOWN_VAULT_BINDINGS_ENV] = JSON.stringify(serialiseFlowVaultChildMetadata(params.vaultDescriptors));
  }
  return env;
}

const activeArtifacts = new Map<string, ActiveArtifact>();
// Wakes that arrived while this run's artifact process was still alive.
//
// The dispatcher consumes a wait (markMatched) BEFORE it asks us to resume, and
// `matched` is terminal — no sweep re-opens it. So a resume we decline is a wake
// nobody will ever send again: the run then exits with no open waits and settles
// `completed` carrying no result, which is how a live flow ends silently and how
// acceptance reports ACCEPTANCE_TERMINAL_RESULT_MISSING (#458). We hold the wake
// here instead and deliver it from the close handler, once the process that was
// in the way has gone.
//
// A queue rather than a slot: a fanout flow can hold several open awaits, and
// each wake carries its own consumed wait, so dropping the second would lose a
// branch. Drained one at a time — each delivery's own exit drains the next.
const deferredResumes = new Map<string, ResumeArtifactRunParams[]>();
const TERMINAL_STATUSES = new Set<FlowRunStatus>(["completed", "failed", "stopped", "cancelled"]);
const MAX_OUTPUT_CHUNK = 16_000;
const DEFAULT_RAW_LLM_AGENT_ID = "passthrough";

// ---------------------------------------------------------------------------
// Public API — shape-dispatched.
//
// `startArtifactRun` / `resumeArtifactRun` are the runtime's entry points for
// running a flow. They dispatch on `shape` to that shape's executor. The
// state-machine executor (today's spawn-`artifact.mjs` path) is registered
// below and is the default; agent + llm-stepped executors plug into the same
// registry in later slices. See ./shape-executor.ts.
// ---------------------------------------------------------------------------

export async function startArtifactRun(params: StartArtifactRunParams): Promise<FlowRun> {
  return getShapeExecutor(params.shape).start(params);
}

export async function resumeArtifactRun(params: ResumeArtifactRunParams): Promise<FlowRun> {
  // The run already exists; its recorded shape decides which executor wakes it.
  const run = getRun(params.runId);
  if (!run) {
    throw new Error(`flow run not found: ${params.runId}`);
  }
  return getShapeExecutor(run.shape).resume(params);
}

// Both the state-machine and the agent shapes execute by spawning an
// `artifact.mjs` and driving it over the runtime bridge — for state-machine
// it is the compiled flow; for agent it is the shared concierge backbone the
// LLM drives via injected replies. They therefore share one spawn-based
// executor implementation, registered under both shapes so each dispatches
// correctly (and can diverge later without touching callers). The llm-stepped
// shape gets a genuinely different executor in its own slice.
const stateMachineExecutor: FlowShapeExecutor = {
  shape: "state-machine",
  start: startSpawnedArtifactRun,
  resume: resumeSpawnedArtifactRun,
};
registerShapeExecutor(stateMachineExecutor);

const agentExecutor: FlowShapeExecutor = {
  shape: "agent",
  start: startSpawnedArtifactRun,
  resume: resumeSpawnedArtifactRun,
};
registerShapeExecutor(agentExecutor);

// llm-stepped: when driven by the conductor backbone (Option A) it is also a
// spawned artifact, so it uses the same spawn/resume executor. The INLINE
// flow_step path doesn't create a flow_runs row and never reaches this executor;
// only a conductor run (spawned via flow_runs_start) does. Registering it
// explicitly (rather than relying on the state-machine fallback) makes the
// dispatch intent clear and keeps resume routing correct for conductor runs.
const llmSteppedExecutor: FlowShapeExecutor = {
  shape: "llm-stepped",
  start: startSpawnedArtifactRun,
  resume: resumeSpawnedArtifactRun,
};
registerShapeExecutor(llmSteppedExecutor);

async function startSpawnedArtifactRun(params: StartArtifactRunParams): Promise<FlowRun> {
  const artifact = normaliseArtifact(params.artifact);
  assertFlowBuildArtifactIntegrity(artifact);
  const agentId = params.agentId?.trim() || "main";
  const projectId = resolveRunProjectId(params);
  const run = createRun({
    flowName: requiredString(params.flowName, "flowName"),
    flowPath: params.flowPath || artifact.cwd || artifact.command,
    inputs: params.input ?? {},
    triggeredBy: {
      kind: params.triggeredBy?.kind || "manual",
      ref: params.triggeredBy?.ref || "flow.runs.start",
    } as any,
    agentId,
    sessionId: `flow-artifact:${agentId}:${newId()}`,
    workspaceId: requiredString(params.workspaceId, "workspaceId"),
    projectId,
    shape: params.shape ?? "state-machine",
    buildId: params.buildId ?? null,
    sourceHash: params.sourceHash ?? null,
    artifactSnapshot: artifact,
    parentRunId: params.parentRunId ?? null,
    callerStep: params.callerStep ?? null,
  });

  // Legacy mutable builds may be repaired. Accepted snapshots are sealed above
  // and fail closed when any pinned runtime byte is missing or changed.
  if (ensureRuntimeVendored(artifact.cwd)) {
    appendRuntimeEvent(run.id, "runtime_log", {
      level: "warn",
      message: "re-vendored flowdown-runtime (the build's pinned copy was missing); recompile to re-pin",
    });
  }

  const grant = createFlowRuntimeGrant(run, {
    ...params.runtimeGrant,
    agents: params.runtimeGrant?.agents ?? Array.from(new Set([run.agentId || "main", DEFAULT_RAW_LLM_AGENT_ID])),
  });
  const triggerSmoke = artifact.env?.FLOWDOWN_ACCEPTANCE_SMOKE === "1" || artifact.env?.FLOWDOWN_TEST_MODE === "1";
  const appDataDir = resolveFlowdownAppDataDir(
    run.workspaceId,
    run.flowName,
    triggerSmoke ? artifact.env?.[FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV] : undefined,
  );
  nodeFs.mkdirSync(appDataDir, { recursive: true });
  // The runtime principal already has this directory as an additional
  // workspace, so it is somewhere the remote shell can write and a stop can
  // read back through the same principal.
  const remotePidFile = nodePath.join(appDataDir, `artifact-${run.id}.pid`);
  const triggerConfigPath = resolveArtifactConfigPath({
    artifact,
    workspaceId: run.workspaceId,
    flowPath: run.flowPath,
    smokeMode: triggerSmoke,
  });
  const inputDelivery = serialiseLargeInput(run.inputs ?? {}, appDataDir, run.id, "input");
  const cwd = nodePath.resolve(artifact.cwd ?? workspaceLocalPath(run.workspaceId) ?? process.cwd());
  let vaultInvocation: FlowVaultInvocation | undefined;
  let child: ChildProcessWithoutNullStreams;
  let isolation: RuntimeIsolation;
  let runtimeEndpoint: string;
  let flowdownCliPath: string;
  try {
    const definitions = readArtifactVaultBindings(artifact);
    const basePrincipalId = flowRuntimePrincipalId(run.workspaceId, run.flowName);
    const secureRuntime = definitions.length > 0;
    isolation = await resolveRuntimeIsolation({
      principalId: secureRuntime ? secureAgentRuntimePrincipalId(basePrincipalId) : basePrincipalId,
      workspaceRoot: workspaceLocalPath(run.workspaceId) ?? cwd,
      additionalWorkspace: appDataDir,
      readOnlyWorkspace: isImmutableFlowBuildArtifactDirectory(cwd) ? cwd : undefined,
      legacyCredentialAccess: !secureRuntime && runtimeDependencies().installationProfile === "legacy-compatible",
    });
    vaultInvocation = triggerSmoke
      ? {
          descriptors: {},
          bindings: new Map(),
          release: async () => undefined,
          cleanup: async () => undefined,
        }
      : await openFlowVaultInvocation({ run, definitions, isolation });
    runtimeEndpoint = await getFlowRuntimeLocalBridgeEndpoint();
    flowdownCliPath = resolveFlowdownCliPath();
    ensureExecutableIfPossible(flowdownCliPath);
    const environment = buildFlowInvocationEnvironment({
      platform: isolation.platform,
      principal: isolation.mode === "isolated" ? isolation.principal : undefined,
      artifactEnv: artifact.env,
      run,
      invocationReason: params.invocationReason ?? "trigger",
      runtimeEndpoint,
      runtimeGrantId: grant.id,
      flowdownCliPath,
      appDataDir,
      inputEnvironment: inputDelivery.env,
      configPath: triggerConfigPath,
      vaultDescriptors: vaultInvocation.descriptors,
    });
    child = runtimeDependencies().spawnArtifactProcess({
      isolation,
      command: artifact.command,
      args: artifact.args ?? [],
      cwd,
      env: environment,
      pidFile: remotePidFile,
    });
  } catch (cause) {
    await vaultInvocation?.cleanup();
    revokeFlowRuntimeGrant(grant.id);
    const message = cause instanceof Error ? cause.message : String(cause);
    await finishRun(run.id, "failed", "artifact_failed", { error: message }, "runtime_isolation_failed");
    throw cause;
  }

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => (cleanupPromise ??= vaultInvocation.cleanup());
  const active: ActiveArtifact = { child, stopping: false, cleanup, isolation, remotePidFile };
  activeArtifacts.set(run.id, active);

  appendRuntimeEvent(run.id, "artifact_started", {
    command: artifact.command,
    args: artifact.args ?? [],
    cwd,
    pid: child.pid ?? null,
    runtimeEndpoint,
    grantId: grant.id,
    flowdownCliPath,
    appDataDir,
    isolation: isolation.mode,
    runtimeIdentity: isolation.mode === "isolated" ? isolation.principal.runtimeIdentity : null,
    vaultBindings: vaultInvocation.bindings.size,
    buildId: params.buildId ?? null,
    sourceHash: params.sourceHash ?? null,
  });

  child.stdout.on("data", (chunk) => appendOutput(run.id, "artifact_stdout", chunk));
  child.stderr.on("data", (chunk) => appendOutput(run.id, "artifact_stderr", chunk));

  child.on("error", (err) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    removeArtifactPidFile(active.remotePidFile);
    const payload = {
      error: err.message,
      code: (err as NodeJS.ErrnoException).code ?? null,
    };
    void active
      .cleanup()
      .then(() => finishRun(run.id, "failed", "artifact_failed", payload, "artifact_error"))
      .then(() => notifyRuntimeError(params, run.id, "artifact_error", err.message, payload))
      .catch(() => undefined);
  });

  child.on("close", (code, signal) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    if (active.stopping) {
      void active.cleanup();
      return;
    }
    removeArtifactPidFile(active.remotePidFile);
    if (code === 0) {
      // v4 exit-and-resume: an artifact that called rt.await exits 0 to suspend;
      // one that called rt.result is already terminal. settleArtifactExit0
      // routes both (open waits → suspended, none → completed).
      void active
        .cleanup()
        .then(() => settleArtifactExit0(run.id, code, signal))
        .catch(() => undefined);
      return;
    }
    const payload = {
      code,
      signal,
    };
    const reason = signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`;
    void active
      .cleanup()
      .then(() => finishRun(run.id, "failed", "artifact_failed", payload, reason))
      .then(() => notifyRuntimeError(params, run.id, "artifact_failed", undefined, payload))
      .catch(() => undefined);
  });

  return run;
}

export function resolveRunProjectId(params: StartArtifactRunParams): string {
  if (params.parentRunId) {
    const parent = getRun(params.parentRunId);
    if (!parent) {
      throw new Error(`parent flow run not found: ${params.parentRunId}`);
    }
    if (params.projectId && params.projectId !== parent.projectId) {
      throw new Error("child_flow_project_mismatch");
    }
    return parent.projectId;
  }

  if (params.projectId) {
    if (!getProject(params.projectId)) {
      throw new Error("project_not_found");
    }
    return params.projectId;
  }

  const memberships = listProjectsForEntity("flow", flowProjectEntityId(params.workspaceId, params.flowName));
  if (memberships.length === 1) {
    return memberships[0].id;
  }
  if (memberships.length > 1) {
    throw new Error("flow_run_project_required");
  }
  return DEFAULT_PROJECT_ID;
}

// Synchronous SQLite via the shared db pool; safe inside the close handler and
// the boot reconciler. We only need the count, so return the array.
function listOpenWaitsForRun(runId: string): unknown[] {
  try {
    return listOpenWaits({ runId });
  } catch {
    return [];
  }
}

function holdWakeForActiveRun(params: ResumeArtifactRunParams): number {
  const queued = deferredResumes.get(params.runId) ?? [];
  queued.push(params);
  deferredResumes.set(params.runId, queued);
  return queued.length;
}

function dropHeldWakes(runId: string): void {
  deferredResumes.delete(runId);
}

/**
 * Deliver one wake that was held while the artifact was busy. Returns true when
 * a resume has been started, in which case the caller must NOT settle the run:
 * that resume owns the run now, and its own exit settles it.
 */
async function deliverHeldWake(runId: string): Promise<boolean> {
  const queued = deferredResumes.get(runId);
  if (!queued || queued.length === 0) {
    deferredResumes.delete(runId);
    return false;
  }
  const run = getRun(runId);
  if (!run || TERMINAL_STATUSES.has(run.status)) {
    // The artifact saved a terminal result before it exited, so the flow is
    // over and the wake has nowhere to go. Recorded, not silently binned.
    appendRuntimeEvent(runId, "artifact_resume_skipped", {
      reason: "run_terminal",
      dropped: queued.length,
    });
    deferredResumes.delete(runId);
    return false;
  }
  const next = queued.shift()!;
  if (queued.length === 0) {
    deferredResumes.delete(runId);
  }
  try {
    await resumeSpawnedArtifactRun(next);
    return true;
  } catch (err) {
    appendRuntimeEvent(runId, "artifact_resume_skipped", {
      reason: "deferred_resume_failed",
      error: (err as Error)?.message ?? String(err),
    });
    return false;
  }
}

/**
 * Settle a run after its artifact process exits cleanly (exit 0). Shared by the
 * start AND resume close handlers so both follow one lifecycle:
 *   - open waits remain → the artifact yielded on an ask/timer/event, so move
 *     the run to `suspended` and let the dispatcher resume it on the next match;
 *   - no open waits → it finished (rt.result already marked it completed, or it
 *     exited without yielding), so settle `completed` (idempotent if terminal).
 *
 * The resume path MUST do this too — its await handler only records the wait, it
 * never transitions the run. Without this a re-suspending resume (a chained ask:
 * the artifact resumes, does its step, then suspends again on a fresh ask) would
 * stay `running` forever and never wake again, stranding the run. Pairs with the
 * resume spawn flipping the run back to `running`, so the active window is
 * observable and a reply landing mid-resume is not dropped by the
 * already_active guard.
 */
export async function settleArtifactExit0(
  runId: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<void> {
  // Another process is already running this run (a resume that started while we
  // were closing). Settling now would terminalise a live run; that process
  // settles it on its own exit.
  if (activeArtifacts.has(runId)) {
    return;
  }
  // A wake held while this process was alive comes first, and before the
  // open-waits branch: its wait is already consumed, so nothing else will ever
  // deliver it, while any wait still open is re-matched by the dispatcher.
  if (await deliverHeldWake(runId)) {
    return;
  }
  const openWaits = listOpenWaitsForRun(runId);
  if (openWaits.length > 0) {
    await applyTransition(runId, (current) => {
      if (TERMINAL_STATUSES.has(current.status)) {
        return { runAfter: current, events: [] };
      }
      return {
        runAfter: { ...current, status: "suspended" },
        events: [
          {
            kind: "artifact_yielded",
            payload: { code, signal, waits: openWaits.length },
            triggeredBy: "runtime",
          },
        ],
      };
    });
    return;
  }
  await finishRun(runId, "completed", "artifact_completed", { code, signal }, "completed");
}

// ---------------------------------------------------------------------------
// Resume — re-spawn the artifact for an existing run with a matched event.
// This is the v4 exit-and-resume entry point. Same lifecycle as
// startArtifactRun (separate process per invocation, same active-artifacts
// tracking, same finish-on-exit semantics), but env carries
// EASY_INVOCATION_REASON=resume and EASY_RESUME_EVENT_JSON so the artifact
// branches into its resume handler.
//
// The caller (the v4 dispatcher) is responsible for ensuring this run is in
// a re-entrable state (the flow_run_waits row that matched is now consumed;
// the run itself stays in 'running' until the artifact returns rt.result
// or terminally fails).
// ---------------------------------------------------------------------------

async function resumeSpawnedArtifactRun(params: ResumeArtifactRunParams): Promise<FlowRun> {
  const run = getRun(params.runId);
  if (!run) {
    throw new Error(`flow run not found: ${params.runId}`);
  }
  if (TERMINAL_STATUSES.has(run.status)) {
    throw new Error(`flow run ${params.runId} is terminal (${run.status}); cannot resume`);
  }
  if (!run.artifactSnapshot) {
    throw new Error(`flow run ${params.runId} has no artifact snapshot; cannot resume`);
  }
  // If a process for this run is already alive (rare; usually exited on
  // await), don't spawn a second one.
  if (activeArtifacts.has(params.runId)) {
    // Held, not dropped: the dispatcher has already consumed this wake's wait,
    // so declining it outright strands the run (#458). The close handler
    // delivers it once this process is gone.
    const queued = holdWakeForActiveRun(params);
    appendRuntimeEvent(params.runId, "artifact_resume_skipped", {
      reason: "already_active",
      deferred: true,
      queued,
    });
    return run;
  }

  // The no-progress cap (resume-progress.ts). Resume -> nothing happens ->
  // re-suspend on a fresh wait -> resume is a perpetual motion machine that
  // needs no restart and no bad row, and every part of it is otherwise
  // correct. Assessed HERE, before the spawn, because refusing to spawn is the
  // only thing that ends it; a run that has spent its allowance is given up on
  // terminally, with its waits orphaned, exactly as boot rehydration gives up
  // on a run it cannot rehydrate.
  const progress = assessResumeProgress(run, params.resumeEvent);
  if (progress.exhausted) {
    await quarantineRun({
      runId: run.id,
      terminalReason: NO_PROGRESS_TERMINAL_REASON,
      detail: {
        resumes: progress.streak,
        cap: MAX_NO_PROGRESS_RESUMES,
        lastWake: progress.signature.wake,
      },
    });
    return getRun(run.id) ?? run;
  }

  const artifact = normaliseArtifact(run.artifactSnapshot as FlowArtifactSpec);
  assertFlowBuildArtifactIntegrity(artifact);

  // Mark the run active again for the duration of this resume. The run was
  // "suspended" while it waited; flipping it to "running" makes the active
  // window observable so the NEXT wakeup is not delivered while THIS resume
  // process is still alive. Without this the run stays "suspended" the whole
  // time a resume runs, so a chained-ask resume (one that suspends again on a
  // fresh ask) looks idle the instant the new wait is registered — and a reply
  // that lands before this process exits is dropped by the already_active guard
  // above, consuming the wait with no resume. The close handler below
  // transitions it back to "suspended" (open waits remain) or to terminal.
  await applyTransition(params.runId, (current) => {
    if (TERMINAL_STATUSES.has(current.status) || current.status === "running") {
      return { runAfter: current, events: [] };
    }
    return { runAfter: { ...current, status: "running" }, events: [] };
  });

  if (ensureRuntimeVendored(artifact.cwd)) {
    appendRuntimeEvent(run.id, "runtime_log", {
      level: "warn",
      message: "re-vendored flowdown-runtime on resume (the build's pinned copy was missing); recompile to re-pin",
    });
  }
  const grant = createFlowRuntimeGrant(run, {
    agents: Array.from(new Set([run.agentId || "main", DEFAULT_RAW_LLM_AGENT_ID])),
  });
  const resumeSmoke = artifact.env?.FLOWDOWN_ACCEPTANCE_SMOKE === "1" || artifact.env?.FLOWDOWN_TEST_MODE === "1";
  const appDataDir = resolveFlowdownAppDataDir(
    run.workspaceId,
    run.flowName,
    resumeSmoke ? artifact.env?.[FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV] : undefined,
  );
  nodeFs.mkdirSync(appDataDir, { recursive: true });
  // The runtime principal already has this directory as an additional
  // workspace, so it is somewhere the remote shell can write and a stop can
  // read back through the same principal.
  const remotePidFile = nodePath.join(appDataDir, `artifact-${run.id}.pid`);
  const resumeConfigPath = resolveArtifactConfigPath({
    artifact,
    workspaceId: run.workspaceId,
    flowPath: run.flowPath,
    smokeMode: resumeSmoke,
  });

  const resumeInputDelivery = serialiseLargeInput(run.inputs ?? {}, appDataDir, run.id, "input-resume");
  const resumeEventDelivery = serialiseLargeInput(params.resumeEvent, appDataDir, run.id, "resume-event", {
    inlineEnv: "EASY_RESUME_EVENT_JSON",
    pathEnv: "EASY_RESUME_EVENT_PATH",
  });
  const cwd = nodePath.resolve(artifact.cwd ?? workspaceLocalPath(run.workspaceId) ?? process.cwd());
  let vaultInvocation: FlowVaultInvocation | undefined;
  let child: ChildProcessWithoutNullStreams;
  let isolation: RuntimeIsolation;
  try {
    const definitions = readArtifactVaultBindings(artifact);
    const basePrincipalId = flowRuntimePrincipalId(run.workspaceId, run.flowName);
    const secureRuntime = definitions.length > 0;
    isolation = await resolveRuntimeIsolation({
      principalId: secureRuntime ? secureAgentRuntimePrincipalId(basePrincipalId) : basePrincipalId,
      workspaceRoot: workspaceLocalPath(run.workspaceId) ?? cwd,
      additionalWorkspace: appDataDir,
      readOnlyWorkspace: isImmutableFlowBuildArtifactDirectory(cwd) ? cwd : undefined,
      legacyCredentialAccess: !secureRuntime && runtimeDependencies().installationProfile === "legacy-compatible",
    });
    vaultInvocation = resumeSmoke
      ? {
          descriptors: {},
          bindings: new Map(),
          release: async () => undefined,
          cleanup: async () => undefined,
        }
      : await openFlowVaultInvocation({ run, definitions, isolation });
    const runtimeEndpoint = await getFlowRuntimeLocalBridgeEndpoint();
    const flowdownCliPath = resolveFlowdownCliPath();
    ensureExecutableIfPossible(flowdownCliPath);
    child = runtimeDependencies().spawnArtifactProcess({
      isolation,
      command: artifact.command,
      args: artifact.args ?? [],
      cwd,
      env: buildFlowInvocationEnvironment({
        platform: isolation.platform,
        principal: isolation.mode === "isolated" ? isolation.principal : undefined,
        artifactEnv: artifact.env,
        run,
        invocationReason: "resume",
        runtimeEndpoint,
        runtimeGrantId: grant.id,
        flowdownCliPath,
        appDataDir,
        inputEnvironment: resumeInputDelivery.env,
        resumeEnvironment: resumeEventDelivery.env,
        configPath: resumeConfigPath,
        vaultDescriptors: vaultInvocation.descriptors,
      }),
      pidFile: remotePidFile,
    });
  } catch (cause) {
    await vaultInvocation?.cleanup();
    revokeFlowRuntimeGrant(grant.id);
    const message = cause instanceof Error ? cause.message : String(cause);
    await finishRun(run.id, "failed", "artifact_failed", { error: message }, "runtime_isolation_failed");
    throw cause;
  }

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => (cleanupPromise ??= vaultInvocation.cleanup());
  const active: ActiveArtifact = { child, stopping: false, cleanup, isolation, remotePidFile };
  activeArtifacts.set(run.id, active);

  appendRuntimeEvent(run.id, "artifact_resumed", {
    command: artifact.command,
    args: artifact.args ?? [],
    cwd,
    pid: child.pid ?? null,
    matchedAwait: params.resumeEvent.matchedAwait,
    eventType: (params.resumeEvent.event as { type?: string }).type ?? null,
    isolation: isolation.mode,
    runtimeIdentity: isolation.mode === "isolated" ? isolation.principal.runtimeIdentity : null,
    vaultBindings: vaultInvocation.bindings.size,
    // The no-progress cap's durable record: this run's comparable state at the
    // moment it was woken, and the verdict on the wake. The counter is derived
    // by reading these back, so nothing is held in memory and a restart neither
    // loses the count nor inflates it.
    progress: resumeProgressRecord(progress),
  });

  child.stdout.on("data", (chunk) => appendOutput(run.id, "artifact_stdout", chunk));
  child.stderr.on("data", (chunk) => appendOutput(run.id, "artifact_stderr", chunk));

  child.on("error", (err) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    removeArtifactPidFile(active.remotePidFile);
    const payload = {
      error: err.message,
      code: (err as NodeJS.ErrnoException).code ?? null,
    };
    void active
      .cleanup()
      .then(() => finishRun(run.id, "failed", "artifact_failed", payload, "artifact_error"))
      .catch(() => undefined);
  });

  child.on("close", (code, signal) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    if (active.stopping) {
      void active.cleanup();
      return;
    }
    removeArtifactPidFile(active.remotePidFile);
    if (code === 0) {
      // Exit 0 from a resume means the artifact either called rt.result
      // (saveResult already marked it completed) OR called rt.await —
      // registering a NEW wait and exiting because it suspended again (a
      // chained ask). The await handler only records the wait; it does NOT
      // transition the run, so settle it here exactly like the start path:
      // open waits → back to "suspended" (the dispatcher resumes on the next
      // match); none → completed. Before this a re-suspending resume was left
      // stuck in "running" forever and never woke again.
      void active
        .cleanup()
        .then(() => settleArtifactExit0(run.id, code, signal))
        .catch(() => undefined);
      return;
    }
    const payload = { code, signal };
    const reason = signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`;
    void active
      .cleanup()
      .then(() => finishRun(run.id, "failed", "artifact_failed", payload, reason))
      .catch(() => undefined);
  });

  return run;
}

export async function stopArtifactRun(runId: string, reason = "stopped_by_request"): Promise<FlowRun> {
  const run = getRun(runId);
  if (!run) {
    throw new Error(`flow run not found: ${runId}`);
  }

  const active = activeArtifacts.get(runId);
  if (active) {
    active.stopping = true;
    activeArtifacts.delete(runId);
  }

  // An isolated artifact is NOT the process this object holds -- that is the
  // local ssh client. `ssh -T` allocates no tty, so sshd never signals the
  // remote command when the client dies: killing the client left the artifact
  // running with the run row already reading `stopped` (verify-58). So the
  // remote process is signalled where it lives, through the run's own
  // principal, and the outcome is recorded rather than assumed.
  let remoteStopConfirmed: boolean | null = null;
  if (active?.isolation?.mode === "isolated" && active.remotePidFile) {
    try {
      remoteStopConfirmed = await runtimeDependencies().stopIsolatedArtifact({
        isolation: active.isolation,
        pidFile: active.remotePidFile,
      });
    } catch {
      remoteStopConfirmed = false;
    }
  }

  const stopped = await finishRun(
    runId,
    "stopped",
    "artifact_stop_requested",
    {
      reason,
      hadActiveProcess: Boolean(active),
      // null when the run was not isolated, so "no remote process to confirm"
      // is distinguishable from "the host did not confirm it went".
      remoteStopConfirmed,
    },
    reason,
  );

  if (active && !active.child.killed) {
    active.child.kill();
  }
  await active?.cleanup();

  return stopped;
}

export async function runIsolatedFlowCheck(params: {
  workspaceId: string;
  flowName: string;
  cwd: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const cwd = nodePath.resolve(params.cwd);
  const isolation = await resolveRuntimeIsolation({
    principalId: secureAgentRuntimePrincipalId(flowRuntimePrincipalId(params.workspaceId, params.flowName)),
    workspaceRoot: cwd,
    legacyCredentialAccess: false,
  });
  const child = runtimeDependencies().spawnArtifactProcess({
    isolation,
    command: params.command,
    args: params.args ?? [],
    cwd,
    env: {
      ...isolatedIdentityEnvironment(
        isolation.platform,
        isolation.mode === "isolated" ? isolation.principal : undefined,
      ),
      ...safeArtifactEnvironment(params.env),
    },
  });
  child.stdin.end();
  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const append = (current: string, chunk: Buffer) => `${current}${chunk.toString("utf8")}`.slice(-1_000_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Flowdown isolated check timed out after ${params.timeoutMs ?? 120_000}ms`));
    }, params.timeoutMs ?? 120_000);
    timer.unref?.();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// Boot rehydration lives in `run-rehydration.ts` now (operator ruling,
// 2026-09-02: flow runs must survive a platform restart). It replaced
// `reconcileOrphanedRunsOnBoot`, whose resumability test read `flow_run_waits`
// alone -- so a run holding an open quorum/approval ask was failed as
// unrecoverable, and a run whose wake had been consumed was left `suspended`
// for ever with nothing listening. That module owns the classification; this
// one owns the processes, and exports the one fact the classifier needs from
// here.
// ---------------------------------------------------------------------------

/**
 * True when THIS process is running an artifact for the run.
 *
 * Rehydration runs after the boot window rather than inside it, so by the time
 * it classifies anything the dispatcher has been live for seconds and may
 * already have spawned a resume. Settling such a run would terminalise a live
 * one. (Not sufficient on its own -- there is a window between the transition
 * to `running` and the spawn -- which is why the classifier also refuses a run
 * touched since this process started.)
 */
export function hasActiveArtifact(runId: string): boolean {
  return activeArtifacts.has(runId);
}

/**
 * The module anchor for this file's shipped-path ladders.
 *
 * NEVER `typeof __dirname === "string" ? __dirname : null`. The runtime ships
 * this module as ESM, where `__dirname` is undefined -- so that idiom handed
 * the ladders a NULL anchor in production and every module-relative rung
 * silently vanished. It went unnoticed for as long as a dead-layout rung
 * (the bare-metal $EXT copy) happened to answer instead; ruling R4 removed
 * that rung, and deploy 77 failed with backbone-not-found on every conductor
 * run start (verify-77 D2). Same shape as pass2.ts's moduleDirectory(): the
 * CJS `__dirname` when a CJS build defines it, else the module's own URL,
 * else the working directory.
 *
 * `cjsDirname` is a parameter so the ESM arm is drivable under vitest, whose
 * transform DEFINES `__dirname` for source files -- the deployed condition is
 * otherwise untestable in-process (flow-backbone-resolution.test.ts pins it).
 */
export function artifactRunnerModuleDir(
  cjsDirname: string | null = typeof __dirname === "string" ? __dirname : null,
): string {
  if (cjsDirname) {
    return cjsDirname;
  }
  try {
    return nodePath.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

function resolveFlowdownCliPath(): string {
  const fromEnv = process.env.FLOWDOWN_CLI_PATH;
  if (fromEnv && nodeFs.existsSync(fromEnv)) {
    return fromEnv;
  }
  const cwd = process.cwd();
  return (
    flowdownCliCandidates({
      moduleDir: artifactRunnerModuleDir(),
      home: process.env.HOME ?? "",
      cwd,
    }).find((candidate) => nodeFs.existsSync(candidate)) ?? flowdownCliFallbackPath(cwd)
  );
}

// ---------------------------------------------------------------------------
// Runtime vendoring (§ stable builds).
//
// A flow artifact imports the runtime as a bare specifier
// (`import … from "flowdown-runtime"`). Rather than symlink each flow dir at a
// single, ever-changing shared runtime — which would let an accepted build's
// behaviour drift when the shared runtime changes underneath it — we COPY the
// runtime into the flow's `node_modules/flowdown-runtime` at build time. The
// accepted build is then self-contained and stable: it runs against exactly the
// runtime it was smoke-tested with until the flow is recompiled. The copy also
// travels with the flow dir (no dangling symlink after a docker image bump) and
// sidesteps Windows symlink-privilege issues. The runtime is small (~0.5 MB, no
// third-party deps) and old builds are GC'd, so the duplication is bounded.
// ---------------------------------------------------------------------------

/** Locate the shipped runtime js package dir (the one exporting flowdown-runtime). */
/**
 * The ordered places the shipped Flowdown runtime is looked for, as data.
 *
 * Pure over its context so the ladder can be inspected and pinned rung by
 * rung -- the resolution has now caused two incidents (#584, and the move of
 * this module out of plugin/src), and both were failures of WHICH rung
 * answered rather than of the probe itself. Order is significant: the first
 * candidate that holds `flowdown-runtime.mjs` wins.
 */
/** True when a candidate directory actually holds the runtime entry. */
export function flowdownRuntimeJsDirHoldsRuntime(dir: string): boolean {
  return nodeFs.existsSync(nodePath.join(dir, "flowdown-runtime.mjs"));
}

export function resolveFlowdownRuntimeJsDir(): string | null {
  const fromEnv = process.env.FLOWDOWN_RUNTIME_JS_DIR;
  if (fromEnv && flowdownRuntimeJsDirHoldsRuntime(fromEnv)) {
    return fromEnv;
  }
  return (
    flowdownRuntimeJsCandidates({
      moduleDir: artifactRunnerModuleDir(),
      home: process.env.HOME ?? "",
      cwd: process.cwd(),
    }).find(flowdownRuntimeJsDirHoldsRuntime) ?? null
  );
}

let _runtimeVersionCache: { dir: string; version: string } | null = null;
/** A stable content hash of the runtime dir — recorded on each build so we can
 *  tell which flows are pinned to an old runtime and need a recompile. */
function computeRuntimeVersion(runtimeDir: string): string {
  if (_runtimeVersionCache?.dir === runtimeDir) {
    return _runtimeVersionCache.version;
  }
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    const entries = nodeFs
      .readdirSync(dir, { withFileTypes: true })
      .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = nodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        hash.update(nodePath.relative(runtimeDir, full));
        hash.update(nodeFs.readFileSync(full));
      }
    }
  };
  try {
    walk(runtimeDir);
  } catch {
    return "unknown";
  }
  const version = hash.digest("hex").slice(0, 16);
  _runtimeVersionCache = { dir: runtimeDir, version };
  return version;
}

/**
 * Copy the shipped runtime into `<flowDir>/node_modules/flowdown-runtime`,
 * replacing any prior symlink or stale copy. Pins the build. Returns the
 * runtime version copied, or null if the runtime source could not be found.
 */
export function vendorRuntimeIntoFlow(flowDir: string): { runtimeVersion: string | null } {
  const src = resolveFlowdownRuntimeJsDir();
  if (!src) {
    return { runtimeVersion: null };
  }
  const dest = nodePath.join(flowDir, "node_modules", "flowdown-runtime");
  try {
    nodeFs.rmSync(dest, { recursive: true, force: true });
    nodeFs.mkdirSync(nodePath.dirname(dest), { recursive: true });
    nodeFs.cpSync(src, dest, { recursive: true, dereference: true });
    return { runtimeVersion: computeRuntimeVersion(src) };
  } catch {
    return { runtimeVersion: null };
  }
}

// ---------------------------------------------------------------------------
// Agent-shape instantiation (no codegen).
//
// An agent flow does not compile its own artifact — it INSTANTIATES the shared
// concierge backbone. Given the flow's source path, we copy the committed
// backbone `artifact.mjs` into the flow dir and read its manifest's entry-point
// schema. The caller (runFlowBuild) then vendors the runtime + registers the
// build exactly like a state-machine build, so the rest of the pipeline is
// uniform across shapes. The charter's goal/skills are runtime concerns the
// driving agent loads (see the concierge / agent-flow skills); they are not
// baked into the artifact.
// ---------------------------------------------------------------------------

/**
 * Locate the shipped agent backbone source dir (containing artifact.mjs +
 * manifest.json). Exported for the deploy-77 wiring pin: the anchor must be
 * `artifactRunnerModuleDir()`, never the bare CJS-only `__dirname` check --
 * see that helper's comment for the incident.
 */
export function resolveBackboneDir(name: string, moduleDir: string = artifactRunnerModuleDir()): string | null {
  const roots = flowBackboneRootCandidates({
    moduleDir,
    home: process.env.HOME ?? "",
    cwd: process.cwd(),
    fromEnv: process.env.FLOWDOWN_BACKBONES_DIR,
  });
  for (const root of roots) {
    const dir = nodePath.join(root, name);
    if (nodeFs.existsSync(nodePath.join(dir, "artifact.mjs"))) {
      return dir;
    }
  }
  return null;
}

function workspaceLocalPath(workspaceId: string): string | null {
  try {
    const row = getDb().prepare("SELECT localPath FROM workspaces WHERE id = ?").get(workspaceId) as
      | { localPath?: string }
      | undefined;
    return row?.localPath?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Instantiate an agent flow's artifact from the shared backbone. Copies the
 * backbone `artifact.mjs` into the flow's source dir and returns the artifact
 * spec + the entry-point schema (the action enum) + the smoke input, ready for
 * runFlowBuild to vendor + smoke + register. Throws if the backbone source or
 * the flow dir can't be resolved.
 */
export function instantiateAgentFlowArtifact(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  backbone?: string;
}): {
  artifact: FlowArtifactSpec;
  entryPointInputSchema: Record<string, unknown> | null;
  smokeInput: Record<string, unknown>;
} {
  const backboneName = params.backbone || "concierge";
  const backboneDir = resolveBackboneDir(backboneName);
  if (!backboneDir) {
    throw new Error(
      `agent backbone '${backboneName}' source not found (looked for flow-backbones/${backboneName}/artifact.mjs)`,
    );
  }

  // Resolve the absolute flow dir. flowPath is either absolute or
  // workspace-relative (e.g. "flows/<name>/FLOW.md").
  const normalised = params.flowPath.replace(/\\/g, "/");
  const flowDirRel = normalised.includes("/") ? normalised.slice(0, normalised.lastIndexOf("/")) : "";
  let flowDir: string;
  if (nodePath.isAbsolute(normalised)) {
    flowDir = nodePath.dirname(normalised);
  } else {
    const wsLocal = workspaceLocalPath(params.workspaceId);
    if (!wsLocal) {
      throw new Error(`cannot resolve workspace '${params.workspaceId}' local path to instantiate agent flow`);
    }
    flowDir = nodePath.resolve(wsLocal, flowDirRel);
  }

  nodeFs.mkdirSync(flowDir, { recursive: true });
  nodeFs.copyFileSync(nodePath.join(backboneDir, "artifact.mjs"), nodePath.join(flowDir, "artifact.mjs"));

  let entryPointInputSchema: Record<string, unknown> | null = null;
  let smokeInput: Record<string, unknown> = { action: "status", campaignRef: "agent-smoke" };
  try {
    const manifest = JSON.parse(nodeFs.readFileSync(nodePath.join(backboneDir, "manifest.json"), "utf8")) as {
      entryPoint?: { inputSchema?: Record<string, unknown> };
      smokeRuns?: Array<{ input?: Record<string, unknown> }>;
    };
    entryPointInputSchema = manifest.entryPoint?.inputSchema ?? null;
    if (manifest.smokeRuns?.[0]?.input) {
      smokeInput = manifest.smokeRuns[0].input;
    }
  } catch {
    // manifest optional — fall back to the defaults above
  }

  return {
    artifact: { command: "node", args: ["artifact.mjs"], cwd: flowDir },
    entryPointInputSchema,
    smokeInput,
  };
}

/**
 * Safety net for legacy mutable builds. Accepted snapshots are checked against
 * their server-computed seal before this function and are never repaired.
 */
function ensureRuntimeVendored(flowDir: string | undefined): boolean {
  if (!flowDir) {
    return false;
  }
  const entry = nodePath.join(flowDir, "node_modules", "flowdown-runtime", "flowdown-runtime.mjs");
  try {
    if (nodeFs.existsSync(entry)) {
      return false;
    }
  } catch {
    // fall through to re-vendor
  }
  if (isImmutableFlowBuildArtifactDirectory(flowDir)) {
    // Never repair an accepted snapshot in place. A missing pinned runtime is
    // an unavailable/corrupt build and the process will fail closed; recompiling
    // creates a fresh snapshot without changing historical bytes.
    return false;
  }
  vendorRuntimeIntoFlow(flowDir);
  return true;
}

// Resolve the per-flow config file path the artifact's loadConfig() will
// read. The runtime owns this resolution (single source of truth) so
// templates don't have to figure out the workspace layout.
//
// Convention:
//   <workspace.localPath>/<flow-source-dir>/bindings.json        (production)
//   <workspace.localPath>/<flow-source-dir>/bindings.smoke.json  (smoke / test)
//
// The smoke variant is preferred when FLOWDOWN_ACCEPTANCE_SMOKE=1 or
// FLOWDOWN_TEST_MODE=1 (the same flags that gate side-effect dry-runs).
// Returns null if neither file exists OR the workspace can't be located —
// the artifact's defaultConfig is then the only source.
function resolveFlowConfigPath(workspaceId: string, flowPath: string, smokeMode: boolean): string | null {
  let workspaceLocalPath: string | null;
  try {
    const row = getDb().prepare("SELECT localPath FROM workspaces WHERE id = ?").get(workspaceId) as
      | { localPath?: string }
      | undefined;
    workspaceLocalPath = row?.localPath?.trim() || null;
  } catch {
    return null;
  }
  if (!workspaceLocalPath) {
    return null;
  }

  // flowPath in v4 runs is workspace-relative ("flows/<name>/FLOW.md");
  // tolerate both "/" and "\" separators on Windows hosts.
  const normalisedFlowPath = flowPath.replace(/\\/g, "/");
  const flowDir = normalisedFlowPath.includes("/")
    ? normalisedFlowPath.slice(0, normalisedFlowPath.lastIndexOf("/"))
    : "";

  const candidates = smokeMode ? ["bindings.smoke.json", "bindings.json"] : ["bindings.json"];
  for (const filename of candidates) {
    const absolute = nodePath.resolve(workspaceLocalPath, flowDir, filename);
    try {
      if (nodeFs.existsSync(absolute)) {
        return absolute;
      }
    } catch {
      // fall through to next candidate
    }
  }
  return null;
}

function resolveArtifactConfigPath(params: {
  artifact: FlowArtifactSpec;
  workspaceId: string;
  flowPath: string;
  smokeMode: boolean;
}): string | null {
  const staged = params.artifact.acceptanceConfigPath?.trim();
  if (params.smokeMode && staged) {
    const resolved = nodePath.resolve(staged);
    const artifactDir = params.artifact.cwd ? nodePath.resolve(params.artifact.cwd) : null;
    const relative = artifactDir ? nodePath.relative(artifactDir, resolved) : "..";
    const insideArtifactDir = Boolean(
      artifactDir &&
      relative &&
      !relative.startsWith(`..${nodePath.sep}`) &&
      relative !== ".." &&
      !nodePath.isAbsolute(relative),
    );
    if (!insideArtifactDir || !/^\.bindings\.patch-[a-f0-9-]+\.json$/i.test(nodePath.basename(resolved))) {
      throw new Error("invalid staged Flowdown acceptance config path");
    }
    // A tape-based smoke may leave an inert suspended validation run behind.
    // Once the patch finishes, its staged file is removed; any later cleanup
    // resume should use the now-current live bindings instead of a dead path.
    if (nodeFs.existsSync(resolved)) {
      return resolved;
    }
  }
  const artifactDir = params.artifact.cwd?.trim();
  if (artifactDir) {
    const candidates = params.smokeMode ? ["bindings.smoke.json", "bindings.json"] : ["bindings.json"];
    for (const filename of candidates) {
      const candidate = nodePath.resolve(artifactDir, filename);
      if (nodeFs.existsSync(candidate)) {
        return candidate;
      }
    }
    // A promoted build is a complete immutable snapshot. Falling back to the
    // mutable source tree would let later edits change an already accepted run.
    if (isImmutableFlowBuildArtifactDirectory(artifactDir)) {
      return null;
    }
  }
  return resolveFlowConfigPath(params.workspaceId, params.flowPath, params.smokeMode);
}

function resolveFlowdownAppDataDir(workspaceId: string, flowName: string, acceptanceAttemptId?: string): string {
  const root = process.env.FLOWDOWN_APP_DATA_ROOT || statePath("flowdown-app-data");
  const flowRoot = nodePath.join(root, safePathPart(workspaceId), safePathPart(flowName));
  const attemptId = normaliseAcceptanceAttemptId(acceptanceAttemptId);
  return attemptId ? nodePath.join(flowRoot, ".acceptance", attemptId) : flowRoot;
}

export function cleanupFlowdownAcceptanceAppData(params: {
  workspaceId: string;
  flowName: string;
  acceptanceAttemptId: string;
}): void {
  const attemptId = normaliseAcceptanceAttemptId(params.acceptanceAttemptId);
  if (!attemptId) {
    throw new Error("Flowdown acceptance attempt id is required");
  }
  nodeFs.rmSync(resolveFlowdownAppDataDir(params.workspaceId, params.flowName, attemptId), {
    recursive: true,
    force: true,
  });
}

function normaliseAcceptanceAttemptId(value: string | undefined): string | null {
  const candidate = value?.trim();
  if (!candidate) {
    return null;
  }
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(candidate)) {
    throw new Error("invalid Flowdown acceptance attempt id");
  }
  return candidate;
}

function safePathPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "unknown";
}

// Spawning an artifact passes the input as an env var. Linux's argv/env
// limit (~128KB total) means large payloads like GitHub push events or
// Stripe Connect bodies hit `spawn E2BIG`. When the serialised payload
// would push us close to that, write it to a file under appDataDir and
// pass the path instead. The SDK reads either form (path takes
// precedence). Threshold is deliberately conservative — env-var
// overhead and other allocations eat into the limit.
const INPUT_INLINE_THRESHOLD_BYTES = 32 * 1024;

function serialiseLargeInput(
  value: unknown,
  appDataDir: string,
  runId: string,
  filenameLabel: string,
  opts: { inlineEnv?: string; pathEnv?: string } = {},
): { env: Record<string, string> } {
  const inlineEnv = opts.inlineEnv ?? "EASY_FLOW_INPUT_JSON";
  const pathEnv = opts.pathEnv ?? "EASY_FLOW_INPUT_PATH";
  const json = JSON.stringify(value ?? {});
  if (Buffer.byteLength(json, "utf8") < INPUT_INLINE_THRESHOLD_BYTES) {
    return { env: { [inlineEnv]: json } };
  }
  const inputsDir = nodePath.join(appDataDir, "spawn-inputs");
  try {
    nodeFs.mkdirSync(inputsDir, { recursive: true });
  } catch {
    // fall through; writeFileSync will surface a clearer error
  }
  const filename = `${safePathPart(runId)}.${filenameLabel}.${Date.now()}.json`;
  const path = nodePath.join(inputsDir, filename);
  nodeFs.writeFileSync(path, json, { encoding: "utf8", mode: 0o600 });
  return { env: { [pathEnv]: path } };
}

function ensureExecutableIfPossible(filePath: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    const current = nodeFs.statSync(filePath).mode;
    const executableBits = 0o111;
    if ((current & executableBits) === executableBits) {
      return;
    }
    nodeFs.chmodSync(filePath, current | executableBits);
  } catch {
    // Artifacts should prefer `node $FLOWDOWN_CLI_PATH`, but if chmod is not
    // possible the child process will surface the real failure in its events.
  }
}

export function hasActiveArtifactRun(runId: string): boolean {
  return activeArtifacts.has(runId);
}

function normaliseArtifact(value: FlowArtifactSpec | undefined): FlowArtifactSpec {
  if (!value || typeof value !== "object") {
    throw new Error("artifact is required");
  }
  const command = requiredString(value.command, "artifact.command");
  const args = value.args == null ? [] : value.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("artifact.args must be an array of strings");
  }
  if (value.cwd != null && typeof value.cwd !== "string") {
    throw new Error("artifact.cwd must be a string");
  }
  if (value.acceptanceConfigPath != null && typeof value.acceptanceConfigPath !== "string") {
    throw new Error("artifact.acceptanceConfigPath must be a string");
  }
  if (value.env != null && (!isPlainObject(value.env) || Object.values(value.env).some((v) => typeof v !== "string"))) {
    throw new Error("artifact.env must be an object of string values");
  }
  if (value.integrityHash != null && !/^[a-f0-9]{64}$/u.test(value.integrityHash)) {
    throw new Error("artifact.integrityHash must be a SHA-256 digest");
  }
  if (value.integrityVersion != null && value.integrityVersion !== 2) {
    throw new Error("artifact.integrityVersion must be 2");
  }
  if (
    value.executableFiles != null &&
    (!Array.isArray(value.executableFiles) || value.executableFiles.some((entry) => typeof entry !== "string"))
  ) {
    throw new Error("artifact.executableFiles must be an array of strings");
  }
  if (value.integrityVersion === 2 && !Array.isArray(value.executableFiles)) {
    throw new Error("artifact.executableFiles is required for integrity version 2");
  }
  return {
    command,
    args,
    cwd: value.cwd,
    env: value.env,
    integrityHash: value.integrityHash,
    integrityVersion: value.integrityVersion,
    executableFiles: value.executableFiles,
    acceptanceConfigPath: value.acceptanceConfigPath,
  };
}

/**
 * Record a chunk of the artifact child's output against its run.
 *
 * This runs from the child's `stdout`/`stderr` `data` handler, which is the
 * top of its own call stack: nothing above it can catch, so a throw here is an
 * uncaught exception that takes the whole process down. `appendRuntimeEvent`
 * throws `flow run not found` for a run the store no longer has, and a child
 * outlives its run row easily -- it is killed asynchronously and its pipes
 * flush afterwards, so any teardown that drops the row (a stop, a purge, a
 * store that was closed and repointed) lands in that window. Release
 * 33892370199 caught two of them from `platform-tests` and reported them as
 * unhandled errors on a run that was otherwise green.
 *
 * Output for a run that is gone has nowhere to be written, so drop the rest of
 * the chunk and stop: it is the only honest outcome, and it is not worth a
 * process. Every other failure still propagates.
 */
function appendOutput(runId: string, kind: "artifact_stdout" | "artifact_stderr", chunk: Buffer): void {
  const text = chunk.toString("utf8");
  for (let i = 0; i < text.length; i += MAX_OUTPUT_CHUNK) {
    try {
      appendRuntimeEvent(runId, kind, {
        text: text.slice(i, i + MAX_OUTPUT_CHUNK),
        truncated: false,
      });
    } catch (err) {
      if (err instanceof FlowRunNotFoundError) {
        return;
      }
      throw err;
    }
  }
}

async function finishRun(
  runId: string,
  status: FlowRunStatus,
  kind: "artifact_completed" | "artifact_failed" | "artifact_stop_requested",
  payload: Record<string, unknown>,
  terminalReason: string,
): Promise<FlowRun> {
  // Terminal is terminal: a wake held for this run has nowhere to be delivered.
  dropHeldWakes(runId);
  return applyTransition(runId, (current) => {
    if (TERMINAL_STATUSES.has(current.status)) {
      return { runAfter: current, events: [] };
    }
    return {
      runAfter: {
        ...current,
        status,
        completedAt: new Date().toISOString(),
        terminalReason,
      },
      events: [
        {
          kind,
          payload,
          triggeredBy: "runtime",
        },
      ],
    };
  });
  // Note: we deliberately do NOT release conversation locks on run end.
  // Each flow run is short-lived (send the prompt, return) but the
  // "conversation is owned by the flow" state persists across runs
  // until the operator replies. Locks expire on their TTL (default 4h)
  // and get refreshed every time the flow sends or processes an
  // inbound on the chat. An artifact that wants to end its ownership
  // earlier should call the (future) flowdown release-conversation
  // command — for now the TTL is the only release path.
}

async function notifyRuntimeError(
  params: StartArtifactRunParams,
  runId: string,
  reason: string,
  error: string | undefined,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!params.onRuntimeError) {
    return;
  }
  await params.onRuntimeError({ runId, reason, error, payload });
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
