/**
 * The build-admission marker and the trusted credential-execution seam.
 *
 * The executor's variable, setter and reader are one unit on a process-wide
 * slot: a setter split from its reader is two variables and an executor that is
 * silently unavailable.
 *
 * A sibling of `build-gateway.ts`, split under rule 10: every declaration is
 * exported here, and what is INTERNAL to the build gateway is internal by
 * being absent from that entry point's surface rather than by a keyword.
 */

/**
 * Compiling, accepting and smoke-testing a Flowdown build.
 *
 * The 75 api-free declarations of `plugin/src/flowRuntimeGateway.ts`, moved
 * verbatim under rule 10's two controls (coverage: every non-blank line lands
 * in exactly one module; identity: each body re-derived from the original's
 * line ranges and compared). What stayed is the 31 that reach
 * `OpenClawPluginApi` -- `registerFlowRuntimeGateway`, the handler map it
 * installs, `injectMessageIntoSession`, `callAgent` -- which wait on the boot
 * wiring's retirement.
 *
 * The boundary is DIRECT api use, not reachability. A pure helper an api
 * function happens to call is still pure, and the whole reachable set would
 * have stranded 1,700 lines. This only became true when `_gatewayApi` died in
 * the previous series: one module-level handle, used for one call, pinned all
 * of this to the plugin.
 *
 * The credential executor moved as a unit -- variable, setter and reader --
 * because a setter split from its reader is two variables and an executor that
 * is silently unavailable. It is on a process-wide slot for the same reason
 * every other crossing registry in this chunk is: the loader evaluates gateway
 * modules a second time, and the plugin's boot writes through the seam.
 */
import { randomUUID } from "crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep as pathSeparator } from "node:path";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  claimConversationForRun,
  clearAllConversationLocks,
  listConversationLocks,
  releaseConversationLock,
  releaseConversationLocksByRunId,
} from "../../channels/flow-conversation-locks.js";
import {
  askOperator,
  cancelOperatorRequest,
  type Urgency,
} from "../../channels/operator/registry.js";
import {
  resolveDefaultEmailAccountId,
  sendRuntimeChannelMessage,
} from "../../channels/runtime-channel-send.js";
import {
  createLoopbackGatewaySubagentBackend,
  createPluginSubagentBackend,
  shouldFallbackToLoopbackSubagent,
} from "../../gateway/loopback/subagent-backend.js";
import {
  listRuns,
} from "../../jobs/store/runs.js";
import {
  type OpenClawPluginApi,
} from "../../plugins/types.js";
import {
  type AcceptanceSmokeCase,
  type AcceptanceSmokeResult,
  type AcceptanceSmokeRunResult,
  buildAcceptanceAgentFixtureEnvironment,
  FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV,
  FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV,
  resolveAcceptanceRuntimeFixtures,
  resolveAcceptanceSmokeCases,
  summariseAcceptanceResult,
} from "../builds/acceptance.js";
import {
  cleanupFlowBuildArtifacts,
} from "../builds/artifact-cleanup.js";
import {
  type FlowArtifactSpec,
} from "../builds/artifact-spec.js";
import {
  assertFlowBuildArtifactIntegrity,
  makeFlowBuildArtifactTreeWritable,
  rebaseFlowArtifact,
  type StagedFlowBuildArtifact,
  stageFlowBuildArtifact,
} from "../builds/artifacts.js";
import {
  commitAcceptedFlowBuild,
} from "../builds/commit.js";
import {
  computeFlowSourceHash,
  createFlowBuild,
  getFlowBuild,
  getLatestSuccessfulFlowBuild,
  listFlowBuilds,
} from "../builds/registry.js";
import {
  appendRuntimeEvent,
  applyTransition,
  CLEAR_RUNS_SCOPES,
  clearRuns,
  countRuns,
  getRun,
  listEvents,
  newId,
  saveRunResult,
} from "../store/runs.js";
import {
  assertCompiledTriggerRowsAcceptable,
  flowTriggerRequiresStagedActivation,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "../store/trigger-registry.js";
import {
  cleanupFlowdownAcceptanceAppData,
  configureFlowConnectionRuntime,
  dryOpenFlowVaultBindings,
  FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV,
  FLOWDOWN_VAULT_BINDINGS_ENV,
  type FlowVaultBindingDefinition,
  type FlowVaultDryOpenOutcome,
  getFlowVaultInvocationBinding,
  instantiateAgentFlowArtifact,
  parseFlowVaultBindingDefinitions,
  readFlowBuildVaultBindings,
  releaseFlowVaultInvocationBinding,
  runIsolatedFlowCheck,
  startArtifactRun,
  stopArtifactRun,
  vendorRuntimeIntoFlow,
} from "./artifact-runner.js";
import {
  publishEvent,
} from "./event-bus.js";
import {
  validateFlowRuntimeGrant,
} from "./grants.js";
import {
  requestFlowRunHealing,
} from "./healing.js";
import {
  type FlowRuntimeMethodHandler,
  startFlowRuntimeLocalBridge,
} from "./local-bridge.js";
import {
  listAsks,
} from "./pending-asks.js";
import {
  collectGroundedAcceptanceWarnings,
  readEntryPointFromManifest,
  validateEntryPointSchema,
  validateRecipientResolution,
  validateRecipientShapes,
} from "./recipient-gate.js";
import {
  listOpenWaits,
} from "./run-waits.js";
import {
  extractLastAssistantText,
} from "./subagent-messages.js";
import { completeAskWithReply } from "./ask-reply.js";

import { getOrchestrationDb as getDb } from "../../easy-db/orchestration-store.js";
import {
  DEFAULT_FLOW_SHAPE,
  type FlowRun,
  type FlowShape,
} from "../lib/types.js";
import { parseFlow } from "../lib/parser.js";
import {
  DEFAULT_PROJECT_ID,
  flowProjectEntityId,
  projectMembershipSet,
} from "../../projects/store.js";
import { ensureProjectEntityLinked } from "../../projects/entity-links.js";


export interface FlowRuntimeCredentialExecutorInput {
  /** Present for normal flow runs; provider runtimes use the same broker executor. */
  run?: FlowRun;
  bindingName: string;
  runtimeIdentity: string;
  /** Trusted gateway memory only. Never return or log this capability. */
  capability: string;
  sessionId: string;
  /** Mirrors the approved broker binding width so FIFO admission never exceeds it. */
  maxConcurrentRequests: number;
  request: Record<string, unknown>;
}

export type FlowRuntimeCredentialExecutor = (
  input: FlowRuntimeCredentialExecutorInput,
) => Promise<unknown>;

/**
 * The trusted credential-execution seam, on a process-wide slot rather than a
 * module variable. The plugin installs it at boot through the seam and every
 * reader here is gateway-side; the loader evaluates this module a second time,
 * so a module variable would leave the installer writing one copy and the
 * readers finding none.
 */
export const CREDENTIAL_EXECUTOR_KEY = Symbol.for("easy.flowdown.runtime.credential-executor");

export function credentialExecutorSlot(): { current?: FlowRuntimeCredentialExecutor } {
  return resolveGlobalSingleton<{ current?: FlowRuntimeCredentialExecutor }>(
    CREDENTIAL_EXECUTOR_KEY,
    () => ({}),
  );
}

export const FLOWDOWN_BUILD_ADMISSION_MARKER = Symbol("flowdown-build-admission");

export type FlowdownBuildAdmission = Readonly<{
  marker: symbol;
  acceptanceMode: "modern";
}>;

/**
 * Issue the in-process capability consumed by the accepted-build mutation
 * boundary. The Flowdown compiler tool calls this only after it has verified
 * the persisted job, dispatch, run, task and worker seal. JSON RPC callers
 * cannot reproduce the marker.
 */
export function createFlowdownCompilerBuildAdmission(): FlowdownBuildAdmission {
  return Object.freeze({
    marker: FLOWDOWN_BUILD_ADMISSION_MARKER,
    acceptanceMode: "modern" as const,
  });
}

/**
 * Main supplies the narrow broker/helper implementation. It must execute as
 * input.runtimeIdentity and must never expose input.capability to the artifact.
 */
export function setFlowRuntimeCredentialExecutor(
  executor: FlowRuntimeCredentialExecutor | undefined,
): void {
  credentialExecutorSlot().current = executor;
}

/** Shared trusted execution seam for flow and trigger-provider runtimes. */
export function executeInstalledFlowRuntimeCredentialRequest(
  input: FlowRuntimeCredentialExecutorInput,
): Promise<unknown> {
  if (!credentialExecutorSlot().current) {
    throw new Error("Flowdown credential executor is unavailable");
  }
  return credentialExecutorSlot().current!(input);
}
