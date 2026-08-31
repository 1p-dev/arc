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

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled"]);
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
const CREDENTIAL_EXECUTOR_KEY = Symbol.for("easy.flowdown.runtime.credential-executor");

function credentialExecutorSlot(): { current?: FlowRuntimeCredentialExecutor } {
  return resolveGlobalSingleton<{ current?: FlowRuntimeCredentialExecutor }>(
    CREDENTIAL_EXECUTOR_KEY,
    () => ({}),
  );
}
const FLOWDOWN_BUILD_ADMISSION_MARKER = Symbol("flowdown-build-admission");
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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function resolveWorkspaceId(input: string): string {
  if (UUID_RE.test(input)) return input;
  try {
    const row = getDb().prepare("SELECT id FROM workspaces WHERE slug = ? LIMIT 1").get(input) as
      | { id?: string }
      | undefined;
    if (row?.id) return row.id;
  } catch {
    // fall through to original input
  }
  return input;
}
// Accepted-build mutation boundary. The worker-callable `flow_build` tool
// reaches this only after the server has verified its Flowdown job seal and
// issued an in-process admission capability. Raw gateway RPC is read-only for
// this operation and fails before any build or trigger mutation.
// Resolve the v6 shape to stamp on a build. The source FLOW.md is the source
// of truth (its `## Shape` section); an explicit `params.shape` overrides for
// callers that already know it. Anything unrecognised, or an unreadable
// source, falls back to state-machine so pre-v6 flows build unchanged.
function resolveBuildShape(params: Record<string, unknown>, flowPath: string): FlowShape {
  const known: FlowShape[] = ["state-machine", "agent", "llm-stepped"];
  const explicit = typeof params.shape === "string" ? params.shape.trim() : "";
  if ((known as string[]).includes(explicit)) return explicit as FlowShape;
  try {
    const src =
      typeof params.sourceText === "string" && params.sourceText
        ? params.sourceText
        : existsSync(flowPath)
          ? readFileSync(flowPath, "utf8")
          : "";
    if (src) return parseFlow(src, flowPath).shape;
  } catch {
    // unreadable / unparseable source -- fall through to the default
  }
  return DEFAULT_FLOW_SHAPE;
}
export async function runFlowBuild(
  params: Record<string, unknown>,
  admission: FlowdownBuildAdmission,
): Promise<{
  build: ReturnType<typeof createFlowBuild>;
  acceptance: AcceptanceSmokeResult | null;
  triggers: { registered: number; subscriptions: unknown[] };
  credentials: FlowVaultDryOpenOutcome[];
}> {
  assertFlowdownBuildAdmission(admission);
  // Accept either the canonical workspace UUID or a slug like "main".
  // The channel-message dispatcher (and inbound enrichment) keys on the
  // UUID, so a build registered under a slug is invisible to it — the
  // trigger fires but bounces with `No accepted compiled build exists
  // for this flow.` Resolve aggressively here so callers using either
  // form get a usable build. Caught 2026-05-15 during direct flow.build
  // testing — see engram inbox 2026-05-15-flow-system-direct-build-e2e.
  const workspaceId = resolveWorkspaceId(requiredString(params.workspaceId, "workspaceId"));
  const flowName = requiredString(params.flowName, "flowName");
  const flowPath = requiredString(params.flowPath ?? params.sourcePath, "flowPath");
  const status: "failed" | "built" = params.status === "failed" ? "failed" : "built";
  const executionProjectId =
    status === "built" ? requiredString(params.executionProjectId, "executionProjectId") : null;
  const shape = resolveBuildShape(params, flowPath);
  if (status === "built") {
    assertFlowdownModernBuildAcceptance(params, {
      requireExpectedResultCode: shape === "state-machine",
    });
  }
  let artifact = params.artifact as FlowArtifactSpec;
  const effectiveCompileReport = mergeCompileReportFromManifest(params);
  // A trigger row the registry could not run -- a schedule with no or an
  // invalid expression, or a row that is neither schedule nor ingress -- is
  // refused here, at the tool, rather than surfacing hours later as a trigger
  // that cannot activate. Only an accepting build passes this point.
  if (status === "built") {
    assertCompiledTriggerRowsAcceptable(effectiveCompileReport?.triggerSubscriptions);
  }
  let buildTriggerState =
    status === "built"
      ? resolveAcceptedBuildTriggerState(params.triggerState, effectiveCompileReport)
      : undefined;
  let credentialProbe: FlowVaultDryOpenOutcome[] = [];
  let acceptanceSmoke: AcceptanceSmokeResult | null = null;
  // Pin the build: copy (vendor) the runtime into the flow dir so the accepted
  // build runs against exactly the runtime it was smoke-tested with, instead of
  // a shared symlink that could drift underneath it. Done BEFORE the smoke so
  // the smoke spawn resolves `flowdown-runtime` from the copy.
  let runtimeVersion: string | null = null;
  let agentEntryPoint: Record<string, unknown> | null = null;
  // Persist the normalised cases that actually ran so patch/instantiate can
  // repeat the same acceptance contract instead of falling back to `{}`.
  let smokeCasesUsed: AcceptanceSmokeCase[] = [];
  let stagedArtifact: StagedFlowBuildArtifact | null = null;
  let expectedSourceHash: string | null = null;

  // Agent shape: no compiler. When no artifact was supplied, instantiate the
  // shared backbone (copy its artifact.mjs into the flow dir + read its
  // entry-point schema) so the rest of the build is uniform across shapes.
  let agentSmokeInput: Record<string, unknown> | null = null;
  if (shape === "agent" && !artifact) {
    const inst = instantiateAgentFlowArtifact({ workspaceId, flowName, flowPath });
    artifact = inst.artifact;
    agentEntryPoint = inst.entryPointInputSchema;
    agentSmokeInput = inst.smokeInput;
  }

  if (status === "built") {
    artifact = attachFlowVaultBindings(artifact, resolveFlowVaultBindings(params, artifact));
    expectedSourceHash = computeFlowSourceHash(flowPath);
    if (!expectedSourceHash) {
      throw new Error(`Flowdown build source file does not exist or cannot be read: ${flowPath}`);
    }
    stagedArtifact = stageFlowBuildArtifact(artifact, dirname(flowPath));
    artifact = stagedArtifact.artifact;
  }

  try {
    if (status === "built") {
      validateAgentSafeFlowArtifact({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
        artifactEnv: artifact?.env,
      });
    }

    if (status === "built" && shape === "agent") {
      // Agent build: skip the state-machine acceptance validators (coverage
      // contract / primitive usage / scenarios assume codegen and don't apply).
      // Vendor the runtime, then smoke the backbone so it must start cleanly.
      if (typeof artifact?.cwd === "string" && artifact.cwd.trim()) {
        runtimeVersion = vendorRuntimeIntoFlow(artifact.cwd).runtimeVersion;
      }
      smokeCasesUsed = resolveAcceptanceSmokeCases(params).map((smokeCase) => ({
        ...smokeCase,
        input: {
          ...(agentSmokeInput ?? {}),
          ...smokeCase.input,
        },
      }));
      acceptanceSmoke = await withFlowBuildAcceptanceCopy(stagedArtifact!, (acceptanceArtifact) =>
        runAcceptanceSmokeSuite({
          workspaceId,
          flowName,
          flowPath,
          artifact: acceptanceArtifact,
          shape,
          directCallable: Boolean(
            agentEntryPoint ?? resolveEntryPointInputSchema(params, artifact.cwd),
          ),
          cases: smokeCasesUsed,
          smokeTimeoutMs: resolveSmokeTimeoutMs(params),
        }),
      );
    } else if (status === "built" && shape === "llm-stepped") {
      // llm-stepped build: a hand-written backbone (the conductor), NOT codegen — so
      // skip the state-machine coverage / primitive / scenario validators (they assume
      // a compiled artifact), exactly like the agent branch. But DO run the live-resume
      // smoke with the reply tape so the conductor's spawn -> inject -> report -> resume
      // loop is exercised for real (the same gate that proved the state-machine resume).
      smokeCasesUsed = resolveAcceptanceSmokeCases(params);
      validateBuildAcceptanceInputs({ artifact, smokeCases: smokeCasesUsed });
      if (typeof artifact?.cwd === "string" && artifact.cwd.trim()) {
        runtimeVersion = vendorRuntimeIntoFlow(artifact.cwd).runtimeVersion;
      }
      acceptanceSmoke = await withFlowBuildAcceptanceCopy(stagedArtifact!, (acceptanceArtifact) =>
        runAcceptanceSmokeSuite({
          workspaceId,
          flowName,
          flowPath,
          artifact: acceptanceArtifact,
          shape,
          directCallable: Boolean(resolveEntryPointInputSchema(params, artifact.cwd)),
          cases: smokeCasesUsed,
          smokeTimeoutMs: resolveSmokeTimeoutMs(params),
        }),
      );
    } else if (status === "built") {
      smokeCasesUsed = resolveAcceptanceSmokeCases(params);
      validateBuildAcceptanceInputs({ artifact, smokeCases: smokeCasesUsed });
      validateCoverageContract({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      });
      validateCoverageReachability({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      });
      validateEntryInvocation({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      });
      // A declared credential the artifact never calls is a build that passes
      // every fixture and fails every real run. Read the code, not the table.
      validateDeclaredCredentialsAreUsed({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
        artifact,
      });
      validatePrimitiveUsage({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
        triggerSubscriptions: Array.isArray(params.triggerSubscriptions)
          ? params.triggerSubscriptions
          : [],
      });
      // Recipient gate teeth: the smoke stubs the contact boundary, so enforce
      // the canonical recipient shape + that named lists actually resolve.
      validateRecipientShapes({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      });
      validateRecipientResolution({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      });
      // Entry-point gate: a declared `## Entry Point` must produce an inputSchema,
      // or the build is accepted-but-not_direct_callable.
      validateEntryPointSchema({
        flowPath,
        entryPointInputSchema: resolveEntryPointInputSchema(params, artifact.cwd),
      });
      // Grounded acceptance (Piece 4): the smoke stubs the recipient + grounding
      // boundary, so a flow that would contact no-one, or read a data source that
      // is not there, would still pass. Enforce it. This is a new system (no fleet
      // to migrate) and the catalogue is clean, so it ratchets straight to a hard
      // fail: an accepted build must actually work. Two outcomes downstream:
      //   - code/shape gaps (wrong recipient shape, declares a file it should read
      //     from config) -> the compile/revise loop fixes and re-accepts.
      //   - roster/data gaps (empty list, no channel, file genuinely absent) -> the
      //     compiler cannot invent them; the rejection is escalated to the operator
      //     via the coordinator pre-flight chain (in a test the agent populates the
      //     list itself). Either way "accepted" means "will contact someone".
      const groundedIssues = collectGroundedAcceptanceWarnings({
        flowPath,
        artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      });
      if (groundedIssues.length > 0) {
        throw new Error(
          `Flowdown build acceptance failed (grounded acceptance): ${flowName} would not work as built:\n` +
            groundedIssues.map((w) => `  - ${w}`).join("\n") +
            `\nResolve each: populate the contact list (contact_lists_manage) and give members a channel, ` +
            `provide the missing data file, or switch to a config-default source — then re-accept. ` +
            `In a test you may create + populate the list yourself via the gateway.`,
        );
      }
      if (typeof artifact?.cwd === "string" && artifact.cwd.trim()) {
        runtimeVersion = vendorRuntimeIntoFlow(artifact.cwd).runtimeVersion;
      }
      // Credential acceptance (#606): open every declared binding as the flow
      // principal, no call, release. The smoke below substitutes an empty vault
      // invocation, so without this "binding gate passed" means "the JSON
      // parsed" -- and a build passed 5/5 smoke runs today, then failed its
      // first real start with binding_mismatch before any Gmail call. Runs
      // BEFORE the smoke so a definite refusal costs nothing. Only a definite
      // denial refuses; a missing grant withholds activation and says so; a
      // probe error is reported and refuses nothing.
      credentialProbe = await dryOpenFlowVaultBindings({
        workspaceId,
        flowName,
        projectId: executionProjectId!,
        definitions: readFlowBuildVaultBindings(artifact),
        attemptId: randomUUID(),
      });
      const refusedCredentials = credentialProbe.filter((outcome) => outcome.status === "refused");
      if (refusedCredentials.length > 0) {
        throw new Error(
          `Flowdown build acceptance failed (credential acceptance): ${flowName} declares a credential its own principal can never open:\n` +
            refusedCredentials.map((outcome) => `  - ${outcome.message}`).join("\n") +
            `\nA flow binds what the build chat sealed: a catalogue connection as connectionRef, a long-tail service as a binding minted FOR the flow. ` +
            `A binding minted in a chat belongs to that agent and cannot be re-homed; reseal with the right identity and recompile.`,
        );
      }
      if (credentialProbe.some((outcome) => outcome.status === "pending_approval")) {
        // Accepted, but it cannot run until the operator grants the flow its use.
        buildTriggerState = "disabled";
      }
      acceptanceSmoke = await withFlowBuildAcceptanceCopy(
        stagedArtifact!,
        async (acceptanceArtifact, acceptanceCwd) => {
          await validateScenarios({
            workspaceId,
            flowName,
            flowPath,
            artifactCwd: acceptanceCwd,
          });
          return runAcceptanceSmokeSuite({
            workspaceId,
            flowName,
            flowPath,
            artifact: acceptanceArtifact,
            shape,
            directCallable: Boolean(resolveEntryPointInputSchema(params, artifact.cwd)),
            cases: smokeCasesUsed,
            smokeTimeoutMs: resolveSmokeTimeoutMs(params),
          });
        },
      );
    }

    if (status === "built") {
      assertFlowSourceHash(flowPath, expectedSourceHash);
      artifact = stagedArtifact!.promote();
    }

    const buildParams = {
      workspaceId,
      flowName,
      flowPath,
      executionProjectId,
      shape,
      runtimeVersion,
      expectedSourceHash: expectedSourceHash ?? undefined,
      sourceText: typeof params.sourceText === "string" ? params.sourceText : undefined,
      artifact,
      compileReport: effectiveCompileReport,
      acceptance: acceptanceSmoke,
      specHashes: isPlainObject(params.specHashes)
        ? (params.specHashes as Record<string, string>)
        : undefined,
      status,
      entryPointInputSchema: agentEntryPoint ?? resolveEntryPointInputSchema(params, artifact?.cwd),
    };
    const persisted =
      status === "built"
        ? commitAcceptedFlowBuild({
            build: buildParams,
            triggers: {
              workspaceId,
              flowName,
              flowPath,
              state: buildTriggerState,
            },
          })
        : { build: createFlowBuild(buildParams), triggers: [] };
    const { build, triggers } = persisted;
    if (status === "built") stagedArtifact!.retain();

    if (status === "built") {
      writeFlowBuildInfo(dirname(flowPath), build, acceptanceSmoke, "flow.build", smokeCasesUsed);
      snapshotFlowMdIfChanged(dirname(flowPath));
    }

    return {
      build,
      acceptance: acceptanceSmoke,
      triggers: {
        registered: triggers.length,
        subscriptions: triggers,
      },
      // Per-credential acceptance. `openable` is the good case; `pending_approval`
      // means accepted-with-activation-withheld and names the grant the operator
      // still needs to give; `withheld`/`error` are reported, never refusals.
      credentials: credentialProbe,
    };
  } finally {
    stagedArtifact?.discard();
  }
}
function assertFlowdownBuildAdmission(admission: FlowdownBuildAdmission | undefined): void {
  if (
    admission?.marker !== FLOWDOWN_BUILD_ADMISSION_MARKER ||
    admission.acceptanceMode !== "modern"
  ) {
    throw new Error(
      "flowdown_preflight_required: an accepted Flowdown build requires a live, server-verified compiler job admission.",
    );
  }
}
export function assertFlowdownModernBuildAcceptance(
  params: Record<string, unknown>,
  options: { requireExpectedResultCode?: boolean } = {},
): void {
  if (!Array.isArray(params.smokeRuns) || params.smokeRuns.length === 0) {
    throw new Error(
      "Flowdown build acceptance failed: verified compiler jobs must provide one or more modern smokeRuns cases.",
    );
  }
  if (params.smokeTape !== undefined || params.smokeInput !== undefined) {
    throw new Error(
      "Flowdown build acceptance failed: verified compiler jobs cannot use legacy smokeTape or smokeInput. Put each case's input and tape inside smokeRuns.",
    );
  }
  if (options.requireExpectedResultCode) {
    for (let index = 0; index < params.smokeRuns.length; index += 1) {
      const smokeCase = isPlainObject(params.smokeRuns[index]) ? params.smokeRuns[index] : null;
      const expected =
        smokeCase && isPlainObject(smokeCase.expectedResult) ? smokeCase.expectedResult : null;
      if (typeof expected?.code !== "string" || !expected.code.trim()) {
        throw new Error(
          `Flowdown build acceptance failed: smokeRuns[${index}].expectedResult.code is required for state-machine builds so acceptance can prove the intended business branch.`,
        );
      }
    }
  }
}
async function withFlowBuildAcceptanceCopy<T>(
  stagedArtifact: StagedFlowBuildArtifact,
  run: (artifact: FlowArtifactSpec, cwd: string) => Promise<T>,
): Promise<T> {
  const acceptanceCopy = stagedArtifact.createAcceptanceCopy();
  try {
    return await run(acceptanceCopy.artifact, acceptanceCopy.cwd);
  } finally {
    acceptanceCopy.discard();
  }
}

// ---------------------------------------------------------------------------
// Cheap patch (Piece 3 — config re-accept, no recompile).
//
// Most review corrections are CONFIG-level (a list remap, a threshold, the
// reminder tone, a timeout, a data-source path) — values the artifact already
// reads from bindings.json via loadFlowConfig. Such a correction needs NO
// codegen: edit bindings.json and re-accept the EXISTING artifact. That turns a
// ~30-min recompile into a seconds-long re-accept, which is what makes the
// review back-and-forth feel solid (planning/flow-review/README.md → cheap patch).
//
// Re-accept reuses the latest accepted build's artifact + compileReport +
// entryPoint + shape, runs the config-relevant acceptance gates (recipient
// shape/resolution + entry-point) and a clean-start smoke against the unchanged
// artifact with the new bindings, then writes a new accepted build row. The
// FLOW.md is unchanged so triggers stay tied to it by sourceHash — no
// re-registration. Corrections that touch keys outside the bindings schema (i.e.
// need a code change) are rejected with a clear message: those go through the
// normal recompile (the Tier-1 patch-worker is future work).
// ---------------------------------------------------------------------------
export async function runFlowPatchConfig(params: {
  workspaceId: string;
  flowName: string;
  set: Record<string, unknown>;
  note?: string;
  smokeTimeoutMs?: number;
}): Promise<{
  patched: string[];
  bindingsPath: string;
  build: ReturnType<typeof createFlowBuild>;
  acceptance: AcceptanceSmokeResult;
  triggers: FlowTriggerSubscription[];
}> {
  const workspaceId = resolveWorkspaceId(requiredString(params.workspaceId, "workspaceId"));
  const flowName = requiredString(params.flowName, "flowName");
  const set = isPlainObject(params.set) ? params.set : {};
  const keys = Object.keys(set);
  if (keys.length === 0) {
    throw new Error("flow_patch: `set` must contain at least one bindings key to change.");
  }

  const prior = getLatestSuccessfulFlowBuild({ workspaceId, flowName });
  if (!prior) {
    throw new Error(
      `flow_patch: no accepted build exists for "${flowName}" — a config patch reuses the existing build. ` +
        "Compile the flow first.",
    );
  }
  if (!prior.artifactAvailable) {
    throw new Error(
      `flow_patch: accepted build ${prior.id} has no artifact files. Recompile the flow.`,
    );
  }
  assertFlowSourceHash(prior.flowPath, prior.sourceHash);
  if (prior.shape !== "state-machine") {
    throw new Error(
      `flow_patch: config patch supports state-machine builds; "${flowName}" is shape "${prior.shape}". ` +
        "Use the normal recompile path.",
    );
  }

  const priorArtifact = prior.artifact as FlowArtifactSpec;
  assertFlowBuildArtifactIntegrity(priorArtifact);
  const flowDir = dirname(prior.flowPath);
  const artifactCwd =
    typeof priorArtifact?.cwd === "string" && priorArtifact.cwd.trim()
      ? priorArtifact.cwd
      : flowDir;
  const smokeCases = resolvePersistedAcceptanceSmokeCases({
    compileReport: prior.compileReport,
    flowDir,
    shape: prior.shape,
    operation: "flow_patch",
  });

  // bindings.json is the runtime config the artifact reads (loadFlowConfig ->
  // FLOWDOWN_FLOW_CONFIG_PATH). Editing it changes behaviour with no codegen.
  const bindingsPath = join(artifactCwd, "bindings.json");
  if (!existsSync(bindingsPath)) {
    throw new Error(
      `flow_patch: "${flowName}" has no bindings.json at ${bindingsPath} — it has no externalised config to ` +
        "patch. This correction needs a recompile.",
    );
  }
  let current: Record<string, unknown>;
  let originalBindingsText: string;
  try {
    originalBindingsText = readFileSync(bindingsPath, "utf8");
    current = JSON.parse(originalBindingsText) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`flow_patch: could not parse ${bindingsPath}: ${(e as Error).message}`);
  }

  // A key not in the bindings schema is config the artifact doesn't read, so a
  // patch wouldn't take effect — that correction needs a code change. Reject it
  // (the Tier-0/Tier-1 boundary) so the operator isn't misled into thinking a
  // no-op patch landed.
  const schemaPath = join(artifactCwd, "bindings.schema.json");
  if (existsSync(schemaPath)) {
    try {
      const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
        properties?: Record<string, unknown>;
      };
      if (isPlainObject(schema.properties)) {
        const known = Object.keys(schema.properties);
        const unknown = keys.filter((k) => !known.includes(k));
        if (unknown.length > 0) {
          throw new Error(
            `flow_patch: key(s) not in "${flowName}"'s bindings schema: ${unknown.join(", ")}. ` +
              "A config patch can only change declared bindings; this correction needs a code change (recompile). " +
              `Declared keys: ${known.join(", ")}.`,
          );
        }
      }
    } catch (e) {
      if ((e as Error).message.startsWith("flow_patch:")) throw e;
      // Unparsable schema — skip the check rather than block the patch.
    }
  }

  // Stage the proposed config in the private candidate. The currently accepted
  // artifact remains untouched, while acceptance and promotion seal the same
  // bytes. A rejected patch therefore cannot change live behaviour.
  const stagedBuildArtifact = stageFlowBuildArtifact(priorArtifact, artifactCwd);
  let artifact = stagedBuildArtifact.artifact;
  const next = { ...current, ...set };
  const nextText = `${JSON.stringify(next, null, 2)}\n`;
  const stagedBindingsPath = join(stagedBuildArtifact.stagingCwd, "bindings.json");
  writeTextFileAtomic(stagedBindingsPath, nextText);

  try {
    // Re-accept against the UNCHANGED artifact and staged bindings. The
    // coverage/primitive/scenario gates already passed at compile and the
    // artifact code did not change.
    validateRecipientShapes({
      flowPath: prior.flowPath,
      artifactCwd: stagedBuildArtifact.stagingCwd,
    });
    validateRecipientResolution({
      flowPath: prior.flowPath,
      artifactCwd: stagedBuildArtifact.stagingCwd,
      bindingsPath: stagedBindingsPath,
    });
    validateEntryPointSchema({
      flowPath: prior.flowPath,
      entryPointInputSchema: prior.entryPointInputSchema ?? null,
    });
    const groundedIssues = collectGroundedAcceptanceWarnings({
      flowPath: prior.flowPath,
      artifactCwd: stagedBuildArtifact.stagingCwd,
      bindingsPath: stagedBindingsPath,
    });
    if (groundedIssues.length > 0) {
      throw new Error(
        `Flowdown build acceptance failed (grounded acceptance) on patched "${flowName}":\n` +
          groundedIssues.map((warning) => `  - ${warning}`).join("\n"),
      );
    }

    const acceptance = await withFlowBuildAcceptanceCopy(
      stagedBuildArtifact,
      (acceptanceArtifact, acceptanceCwd) =>
        runAcceptanceSmokeSuite({
          workspaceId,
          flowName,
          flowPath: prior.flowPath,
          artifact: {
            ...acceptanceArtifact,
            acceptanceConfigPath: join(
              acceptanceCwd,
              relative(stagedBuildArtifact.stagingCwd, stagedBindingsPath),
            ),
          },
          shape: prior.shape,
          directCallable: Boolean(prior.entryPointInputSchema),
          cases: smokeCases,
          smokeTimeoutMs: params.smokeTimeoutMs,
        }),
    );

    // Promote only after every gate passed. The old accepted directory is
    // never edited; this patch becomes a new immutable build snapshot.
    assertFlowSourceHash(prior.flowPath, prior.sourceHash);
    artifact = stagedBuildArtifact.promote();

    // Keep the editable source tree aligned for the next compile. Existing
    // runs read their own snapshots, so this does not alter prior builds.
    const sourceBindingsPath = join(flowDir, "bindings.json");
    const originalSourceBindingsText = existsSync(sourceBindingsPath)
      ? readFileSync(sourceBindingsPath, "utf8")
      : null;
    writeTextFileAtomic(sourceBindingsPath, nextText);
    let committed: ReturnType<typeof commitAcceptedFlowBuild>;
    try {
      committed = commitAcceptedFlowBuild({
        build: {
          workspaceId,
          flowName,
          flowPath: prior.flowPath,
          executionProjectId: prior.executionProjectId,
          shape: prior.shape,
          runtimeVersion: prior.runtimeVersion,
          artifact,
          expectedSourceHash: prior.sourceHash ?? undefined,
          compileReport: prior.compileReport,
          acceptance,
          specHashes: prior.specHashes,
          status: "built",
          entryPointInputSchema: prior.entryPointInputSchema ?? null,
        },
        triggers: {
          workspaceId,
          flowName,
          flowPath: prior.flowPath,
          state: resolveAcceptedBuildTriggerState(undefined, prior.compileReport),
        },
      });
    } catch (error) {
      if (originalSourceBindingsText === null) rmSync(sourceBindingsPath, { force: true });
      else writeTextFileAtomic(sourceBindingsPath, originalSourceBindingsText);
      throw error;
    }
    const { build, triggers } = committed;
    stagedBuildArtifact.retain();

    // Record the operator's amendment only once the patch is accepted.
    if (typeof params.note === "string" && params.note.trim()) {
      appendReviewAmendment(flowDir, params.note.trim(), keys);
    }
    writeFlowBuildInfo(flowDir, build, acceptance, "flow.patch", smokeCases);
    snapshotFlowMdIfChanged(flowDir);

    return { patched: keys, bindingsPath: sourceBindingsPath, build, acceptance, triggers };
  } finally {
    stagedBuildArtifact.discard();
  }
}
/** Lowercase month abbreviations for the backup filename format
 *  (`YYYY-mmm-DD-HH-MM-SS.FLOW.md` per the operator's convention). */
const BACKUP_MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
] as const;
function formatBackupStamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${BACKUP_MONTHS[d.getMonth()]}-${pad(d.getDate())}-${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}
/**
 * Snapshot the flow's FLOW.md into `<flowDir>/backups/<timestamp>.FLOW.md` if
 * its content differs from the most recent backup. Idempotent — no-op when the
 * source hasn't changed since the last snapshot. Called automatically on every
 * accepted build (state-machine `flow_build`, `flow_patch`, `flow_instantiate`),
 * so an operator always has a recoverable history of the FLOW.md the build was
 * accepted against. Best-effort: a failed write never breaks the build.
 */
function snapshotFlowMdIfChanged(flowDir: string | null | undefined): void {
  if (!flowDir) return;
  try {
    const sourcePath = join(flowDir, "FLOW.md");
    if (!existsSync(sourcePath)) return;
    const current = readFileSync(sourcePath, "utf8");
    const backupsDir = join(flowDir, "backups");
    if (existsSync(backupsDir)) {
      const prior = readdirSync(backupsDir)
        .filter((f) => f.endsWith(".FLOW.md"))
        .sort()
        .reverse();
      for (const candidate of prior) {
        try {
          if (readFileSync(join(backupsDir, candidate), "utf8") === current) return; // unchanged → no-op
          break; // first readable backup differed; we'll write a new one below
        } catch {
          // unreadable; try the next-most-recent
        }
      }
    } else {
      mkdirSync(backupsDir, { recursive: true });
    }
    writeFileSync(join(backupsDir, `${formatBackupStamp()}.FLOW.md`), current);
  } catch {
    // best-effort; never fail a build on a backup write error
  }
}
/** "Inherited from <source>" preamble we prepend to REVIEW.md / TESTING.md when
 *  a variant is instantiated. Self-explanatory marker — any LLM reading the file
 *  sees provenance + a clear "judge what still applies and prune" instruction. */
function buildInheritedPreamble(
  kind: "REVIEW.md" | "TESTING.md",
  sourceFlowName: string,
  dateIso: string,
): string {
  const label = kind === "REVIEW.md" ? "review" : "testing log";
  const itemName = kind === "REVIEW.md" ? "amendments" : "case statuses";
  return [
    `> **Inherited from \`${sourceFlowName}\` on ${dateIso}.** This ${label} was`,
    `> copied from the parent flow at instantiate time. Some of what's below`,
    `> will still apply to this variant, some won't — anything tied to the`,
    `> bindings the operator changed at instantiate-time may now be stale.`,
    `> Treat as a starting point: keep what's still right, delete what isn't,`,
    `> add new ${itemName} as you discover them. The content below this line is`,
    `> the parent's, not yet vetted for this flow.`,
  ].join("\n");
}
/**
 * Fork a built flow to a new name with binding overrides. Source is untouched
 * (immutability preserved); the variant is its own first-class flow with its own
 * dir, its own build row, its own REVIEW.md / TESTING.md (inherited from the
 * source with a "judge what applies" preamble), and its own scenarios. Reuses
 * the source artifact as-is — no compile LLM, no plan, no worker spawn; just
 * a copy + binding merge + re-accept via the same gate `flow_patch` uses.
 * Seconds, not 15 minutes.
 *
 * Use when you want to RE-USE a flow's behaviour with different config (a
 * second calendar flow for sales with a different list + threshold), keeping
 * the original variant intact. Use `flow_patch` instead when you want to
 * UPDATE the existing flow's config in place.
 */
export async function runFlowInstantiate(params: {
  workspaceId: string;
  sourceFlowName: string;
  newFlowName: string;
  bindings?: Record<string, unknown>;
  note?: string;
  smokeTimeoutMs?: number;
}): Promise<{
  build: ReturnType<typeof createFlowBuild>;
  acceptance: AcceptanceSmokeResult;
  flowName: string;
  flowPath: string;
  flowDir: string;
  inheritedFiles: string[];
  overridesApplied: string[];
  triggers: FlowTriggerSubscription[];
}> {
  const workspaceId = resolveWorkspaceId(requiredString(params.workspaceId, "workspaceId"));
  const sourceFlowName = requiredString(params.sourceFlowName, "sourceFlowName");
  const newFlowName = requiredString(params.newFlowName, "newFlowName");

  // The new name becomes a directory name + a registry key; constrain it to a
  // safe slug so we can't accidentally escape the flows dir or collide with
  // shell-special characters.
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(newFlowName)) {
    throw new Error(
      `flow_instantiate: invalid newFlowName "${newFlowName}" — use kebab-case (letters, digits, dot, dash, underscore).`,
    );
  }
  if (sourceFlowName === newFlowName) {
    throw new Error(
      "flow_instantiate: newFlowName cannot match sourceFlowName. Use flow_patch to mutate the source in place.",
    );
  }

  const prior = getLatestSuccessfulFlowBuild({ workspaceId, flowName: sourceFlowName });
  if (!prior) {
    throw new Error(
      `flow_instantiate: no accepted build exists for source "${sourceFlowName}". Compile the source first.`,
    );
  }
  if (!prior.artifactAvailable) {
    throw new Error(
      `flow_instantiate: accepted source build ${prior.id} has no artifact files. Recompile the source flow.`,
    );
  }
  assertFlowSourceHash(prior.flowPath, prior.sourceHash);
  // All three shapes are supported. State-machine ships the heavy build-time
  // validators (coverage, primitives, recipients); agent + llm-stepped have
  // no compiled artifact to validate — they ride the same backbone the source
  // built with, so the smoke alone is the acceptance gate. Mirrors flow_build.

  const sourceDir = dirname(prior.flowPath);
  const flowsDir = dirname(sourceDir);
  const newDir = join(flowsDir, newFlowName);
  const newFlowPath = join(newDir, "FLOW.md");
  const smokeCases = resolvePersistedAcceptanceSmokeCases({
    compileReport: prior.compileReport,
    flowDir: sourceDir,
    shape: prior.shape,
    operation: "flow_instantiate",
  });

  if (existsSync(newDir)) {
    throw new Error(
      `flow_instantiate: a flow directory already exists at ${newDir}. ` +
        "Choose a different newFlowName, or remove the existing one first.",
    );
  }
  const conflicting = getLatestSuccessfulFlowBuild({ workspaceId, flowName: newFlowName });
  if (conflicting) {
    throw new Error(
      `flow_instantiate: a flow named "${newFlowName}" already has an accepted build. Choose a different name.`,
    );
  }

  // Everything after this point mutates only the newly-created target. A
  // rejected validation or smoke must remove it so the same name can be
  // retried, while the source remains untouched.
  let accepted = false;
  let stagedBuildArtifact: StagedFlowBuildArtifact | null = null;
  try {
    // Copy the exact accepted snapshot, not the mutable compiler workspace.
    // A rejected recompile may already have changed sourceDir/artifact.mjs.
    const sourceArtifact = prior.artifact as FlowArtifactSpec;
    assertFlowBuildArtifactIntegrity(sourceArtifact);
    const acceptedArtifactDir = sourceArtifact.cwd?.trim() || sourceDir;
    cpSync(acceptedArtifactDir, newDir, { recursive: true });
    makeFlowBuildArtifactTreeWritable(
      newDir,
      sourceArtifact.integrityVersion === 2 ? sourceArtifact.executableFiles : undefined,
    );

    // Patch '# Flow: <name>' line in FLOW.md so the source name doesn't shadow the
    // folder/registry name (the flow-test session surfaced exactly this mismatch
    // when I hand-copied a flow earlier — `main` had to reconcile it manually).
    try {
      const flowSrc = readFileSync(newFlowPath, "utf8");
      const patched = flowSrc.replace(/^#\s+Flow:\s+\S+/m, `# Flow: ${newFlowName}`);
      if (patched !== flowSrc) writeFileSync(newFlowPath, patched);
    } catch {
      // Missing FLOW.md will be caught by the gate below.
    }

    // Patch the manifest `name` field if present, for the same reason.
    const manifestPath = join(newDir, "manifest.json");
    if (existsSync(manifestPath)) {
      try {
        const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
        if (typeof m.name === "string" && m.name !== newFlowName) {
          m.name = newFlowName;
          writeFileSync(manifestPath, `${JSON.stringify(m, null, 2)}\n`);
        }
      } catch {
        /* unparsable manifest -> skip */
      }
    }

    // Apply binding overrides (merge into the copied bindings.json).
    const bindingsPath = join(newDir, "bindings.json");
    const overrides = isPlainObject(params.bindings) ? params.bindings : {};
    const overrideKeys = Object.keys(overrides);
    if (overrideKeys.length > 0) {
      if (!existsSync(bindingsPath)) {
        throw new Error(
          `flow_instantiate: "${sourceFlowName}" has no bindings.json to override at ${bindingsPath}.`,
        );
      }
      try {
        const current = JSON.parse(readFileSync(bindingsPath, "utf8")) as Record<string, unknown>;
        const next = { ...current, ...overrides };
        writeFileSync(bindingsPath, `${JSON.stringify(next, null, 2)}\n`);
      } catch (e) {
        throw new Error(
          `flow_instantiate: could not merge bindings overrides into ${bindingsPath}: ${(e as Error).message}`,
        );
      }
    }

    // Prepend "inherited from" preambles to REVIEW.md / TESTING.md if present.
    const inheritedFiles: string[] = [];
    const today = new Date().toISOString().slice(0, 10);
    for (const kind of ["REVIEW.md", "TESTING.md"] as const) {
      const path = join(newDir, kind);
      if (!existsSync(path)) continue;
      try {
        const existing = readFileSync(path, "utf8");
        const preamble = buildInheritedPreamble(kind, sourceFlowName, today);
        writeFileSync(path, `${preamble}\n\n---\n\n${existing}`);
        inheritedFiles.push(kind);
      } catch {
        /* best-effort */
      }
    }

    // Provenance amendment at the end of REVIEW.md.
    const provenance = (() => {
      const base = `instantiated from \`${sourceFlowName}\``;
      const desc =
        overrideKeys.length > 0
          ? `overrides: ${overrideKeys.map((k) => `${k}=${JSON.stringify(overrides[k])}`).join(", ")}`
          : "no binding overrides";
      const extra = typeof params.note === "string" ? params.note.trim() : "";
      return extra ? `${base} (${desc}). ${extra}` : `${base} (${desc})`;
    })();
    try {
      appendReviewAmendment(newDir, provenance, overrideKeys);
    } catch {
      /* best-effort */
    }

    // Build the artifact spec pointing at the new dir (cwd swap; everything else
    // is inherited from the source's accepted artifact).
    const copiedArtifact = rebaseFlowArtifact(sourceArtifact, acceptedArtifactDir, newDir);
    const expectedSourceHash = computeFlowSourceHash(newFlowPath);
    if (!expectedSourceHash) {
      throw new Error(
        `flow_instantiate: copied source is missing or unreadable at ${newFlowPath}.`,
      );
    }
    stagedBuildArtifact = stageFlowBuildArtifact(copiedArtifact, newDir);
    let artifact = stagedBuildArtifact.artifact;

    // State-machine validators check the COMPILED artifact (artifact.mjs) — they
    // exist for that shape only. Agent + llm-stepped have no codegen, so these
    // would silently no-op anyway; gating them explicitly keeps the dispatch
    // honest and mirrors how flow_build branches in this same file.
    if (prior.shape === "state-machine") {
      validateRecipientShapes({
        flowPath: newFlowPath,
        artifactCwd: stagedBuildArtifact.stagingCwd,
      });
      validateRecipientResolution({
        flowPath: newFlowPath,
        artifactCwd: stagedBuildArtifact.stagingCwd,
      });
      validateEntryPointSchema({
        flowPath: newFlowPath,
        entryPointInputSchema: prior.entryPointInputSchema ?? null,
      });
      const groundedIssues = collectGroundedAcceptanceWarnings({
        flowPath: newFlowPath,
        artifactCwd: stagedBuildArtifact.stagingCwd,
      });
      if (groundedIssues.length > 0) {
        throw new Error(
          `Flowdown build acceptance failed (grounded acceptance) on instantiated "${newFlowName}":\n` +
            groundedIssues.map((w) => `  - ${w}`).join("\n") +
            "\nResolve before re-instantiating: populate the contact list / provide the data file / adjust the bindings override.",
        );
      }
    }

    const acceptance = await withFlowBuildAcceptanceCopy(
      stagedBuildArtifact,
      (acceptanceArtifact) =>
        runAcceptanceSmokeSuite({
          workspaceId,
          flowName: newFlowName,
          flowPath: newFlowPath,
          artifact: acceptanceArtifact,
          shape: prior.shape,
          directCallable: Boolean(prior.entryPointInputSchema),
          cases: smokeCases,
          smokeTimeoutMs: params.smokeTimeoutMs,
        }),
    );

    assertFlowSourceHash(newFlowPath, expectedSourceHash);
    artifact = stagedBuildArtifact.promote();

    const { build, triggers } = commitAcceptedFlowBuild({
      build: {
        workspaceId,
        flowName: newFlowName,
        flowPath: newFlowPath,
        executionProjectId: prior.executionProjectId,
        shape: prior.shape,
        runtimeVersion: prior.runtimeVersion,
        artifact,
        expectedSourceHash,
        compileReport: prior.compileReport,
        acceptance,
        specHashes: prior.specHashes,
        status: "built",
        entryPointInputSchema: prior.entryPointInputSchema ?? null,
      },
      triggers: {
        workspaceId,
        flowName: newFlowName,
        flowPath: newFlowPath,
        state: resolveAcceptedBuildTriggerState(undefined, prior.compileReport),
      },
    });
    stagedBuildArtifact.retain();
    accepted = true;
    if (build.executionProjectId) {
      ensureProjectEntityLinked("flow", flowProjectEntityId(workspaceId, newFlowName), [
        build.executionProjectId,
      ]);
    }

    writeFlowBuildInfo(newDir, build, acceptance, "flow.instantiate", smokeCases);
    snapshotFlowMdIfChanged(newDir);

    return {
      build,
      acceptance,
      flowName: newFlowName,
      flowPath: newFlowPath,
      flowDir: newDir,
      inheritedFiles,
      overridesApplied: overrideKeys,
      triggers,
    };
  } catch (error) {
    if (!accepted && existsSync(newDir)) {
      const relativeTarget = relative(resolve(flowsDir), resolve(newDir));
      const insideFlowsDir = Boolean(
        relativeTarget &&
        relativeTarget !== ".." &&
        !relativeTarget.startsWith(`..${pathSeparator}`) &&
        !isAbsolute(relativeTarget),
      );
      if (!insideFlowsDir) {
        throw new Error(
          `flow_instantiate: refused cleanup outside the flows directory after failure at ${newDir}. Original error: ${(error as Error).message}`,
        );
      }
      rmSync(newDir, { recursive: true, force: true });
    }
    throw error;
  } finally {
    stagedBuildArtifact?.discard();
  }
}
function resolvePersistedAcceptanceSmokeCases(params: {
  compileReport: unknown;
  flowDir: string;
  shape: FlowShape;
  operation: "flow_patch" | "flow_instantiate";
}): AcceptanceSmokeCase[] {
  const report = isPlainObject(params.compileReport) ? params.compileReport : {};
  if (hasStructuredAcceptanceSmokeDeclaration(report)) {
    return resolveAcceptanceSmokeCases(report);
  }

  const infoPath = join(params.flowDir, "build-info.json");
  if (existsSync(infoPath)) {
    let info: Record<string, unknown>;
    try {
      const parsed = JSON.parse(readFileSync(infoPath, "utf8")) as unknown;
      if (!isPlainObject(parsed)) throw new Error("expected a JSON object");
      info = parsed;
    } catch (error) {
      throw new Error(
        `${params.operation}: cannot repeat the source build's acceptance contract because ${infoPath} is unreadable (${(error as Error).message}). Recompile the source flow first.`,
      );
    }

    if (hasStructuredAcceptanceSmokeDeclaration(info)) {
      const persisted: Record<string, unknown> = { ...report, ...info };
      // New build-info files keep single-case aliases for old readers. Prefer
      // smokeRuns here so those aliases are not mistaken for a second contract.
      if (Array.isArray(info.smokeRuns)) {
        persisted.smokeTape = undefined;
        persisted.smokeInput = undefined;
      }
      return resolveAcceptanceSmokeCases(persisted);
    }
    if (hasAcceptanceSmokeDeclaration(info)) {
      return resolveAcceptanceSmokeCases({ ...report, ...info });
    }
  }

  if (hasAcceptanceSmokeDeclaration(report)) {
    return resolveAcceptanceSmokeCases(report);
  }

  const hasTriggers =
    Array.isArray(report.triggerSubscriptions) && report.triggerSubscriptions.length > 0;
  if (params.shape === "agent" && !hasTriggers) {
    return [
      {
        index: 0,
        name: "agent-smoke",
        input: {},
        inputSource: "empty",
        trigger: null,
        tape: [],
      },
    ];
  }

  throw new Error(
    `${params.operation}: the accepted source build does not retain its smoke input, trigger fixture, or tape. Recompile the source flow before re-accepting it; an empty fallback would not prove the original behaviour.`,
  );
}
function hasAcceptanceSmokeDeclaration(value: Record<string, unknown>): boolean {
  if (hasStructuredAcceptanceSmokeDeclaration(value) || isPlainObject(value.smokeInput)) {
    return true;
  }
  const testMode = isPlainObject(value.testMode) ? value.testMode : null;
  return isPlainObject(testMode?.acceptanceSmokeInput) || isPlainObject(testMode?.smokeInput);
}
function hasStructuredAcceptanceSmokeDeclaration(value: Record<string, unknown>): boolean {
  return Array.isArray(value.smokeRuns) || Array.isArray(value.smokeTape);
}
/** Write a `build-info.json` into the flow dir on each accepted build so the
 *  build provenance (id, accepted time, runtime version, source hash,
 *  direct-callability, acceptance result) lives ALONGSIDE FLOW.md + the compiled
 *  artifact + manifest + REVIEW.md — not only in the flow_builds DB row. Makes
 *  recompiling/reviewing self-contained from the flow directory. Best-effort: a
 *  failed write never fails the build. */
function writeFlowBuildInfo(
  flowDir: string,
  build: ReturnType<typeof createFlowBuild>,
  acceptance: AcceptanceSmokeResult | null,
  generatedBy: string,
  smokeCases: AcceptanceSmokeCase[] = [],
): void {
  if (!flowDir) return;
  const info: Record<string, unknown> = {
    buildId: build.id,
    flowName: build.flowName,
    workspaceId: build.workspaceId,
    executionProjectId: build.executionProjectId,
    shape: build.shape,
    status: build.status,
    createdAt: build.createdAt,
    acceptedAt: build.acceptedAt,
    runtimeVersion: build.runtimeVersion,
    sourceHash: build.sourceHash,
    directCallable: !!build.entryPointInputSchema,
    entryPointInputSchema: build.entryPointInputSchema ?? null,
    acceptance,
    generatedBy,
    writtenAt: new Date().toISOString(),
  };
  // Keep the exact normalised acceptance contract with the flow so re-accept
  // paths can repeat every case. Single-case aliases keep older readers working.
  if (smokeCases.length > 0) {
    info.smokeRuns = smokeCases.map((smokeCase) => ({
      name: smokeCase.name,
      ...(["case-input", "legacy-smoke-input"].includes(smokeCase.inputSource)
        ? { input: smokeCase.input }
        : {}),
      ...(smokeCase.trigger ? { trigger: smokeCase.trigger } : {}),
      ...(Array.isArray(smokeCase.tape) ? { tape: smokeCase.tape } : {}),
      ...(smokeCase.expectedResultCode
        ? { expectedResult: { code: smokeCase.expectedResultCode } }
        : {}),
    }));
    if (smokeCases.length === 1) {
      info.smokeInput = smokeCases[0].input;
      if (Array.isArray(smokeCases[0].tape)) info.smokeTape = smokeCases[0].tape;
    }
  }
  try {
    writeFileSync(join(flowDir, "build-info.json"), `${JSON.stringify(info, null, 2)}\n`);
  } catch (e) {
    console.warn(
      `[flow.build] could not write build-info.json in ${flowDir}: ${(e as Error).message}`,
    );
  }
}
function writeTextFileAtomic(filePath: string, content: string): void {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, content, "utf8");
  try {
    renameSync(temporaryPath, filePath);
  } catch {
    copyFileSync(temporaryPath, filePath);
    rmSync(temporaryPath, { force: true });
  }
}
function assertFlowSourceHash(flowPath: string, expectedHash: string | null): void {
  const currentHash = computeFlowSourceHash(flowPath);
  if (!expectedHash || currentHash !== expectedHash) {
    throw new Error(
      "Flowdown source changed during acceptance. Re-run operator pre-flight and compile the current source.",
    );
  }
}
/** Append a dated correction to the flow's REVIEW.md (creating it if needed) so
 *  a config patch is recorded the same way a manual review note is. */
function appendReviewAmendment(flowDir: string, note: string, keys: string[]): void {
  const reviewPath = join(flowDir, "REVIEW.md");
  const date = new Date().toISOString().slice(0, 10);
  const line = `- ${date}: (config patch — ${keys.join(", ")}) ${note}\n`;
  try {
    if (existsSync(reviewPath)) {
      const body = readFileSync(reviewPath, "utf8");
      const header = "## Amendments (authoritative — honour over/with FLOW.md)";
      if (body.includes(header)) {
        // Insert right after the Amendments header so newest config notes sit with the others.
        const updated = body.replace(header, `${header}\n${line.trimEnd()}`);
        writeFileSync(reviewPath, updated);
      } else {
        writeFileSync(reviewPath, `${body.trimEnd()}\n\n${header}\n${line}`);
      }
    } else {
      const flowName = flowDir.split(/[\\/]/).filter(Boolean).pop() ?? "flow";
      writeFileSync(
        reviewPath,
        `# Review — ${flowName}\n\n## Amendments (authoritative — honour over/with FLOW.md)\n${line}`,
      );
    }
  } catch (e) {
    // Best-effort: the patch is already accepted; a failed REVIEW.md write
    // should not roll back the working config.
    console.warn(
      `[flow.patch] could not write REVIEW.md at ${reviewPath}: ${(e as Error).message}`,
    );
  }
}
/**
 * Server-side enforcement of the compiler's concrete coverage evidence.
 * After coding, the worker writes one row per business effect under
 * `coverage:` in compilation-notes.md. Every cell contains a real
 * implementation reference and every confirmation is checked. The plan stays
 * a compact decision context; coverage is generated from the finished code.
 */
function validateCoverageContract(params: { flowPath: string; artifactCwd?: string }): void {
  const notesPath = resolveCompilationNotesPath(params);
  if (!notesPath) {
    // No flow path to resolve — skip. The flow_build call's other
    // validators will have already complained about missing flowPath.
    return;
  }
  if (!existsSync(notesPath)) {
    throw new Error(
      `Flowdown build acceptance failed: compilation-notes.md not found at ${notesPath}. ` +
        `The worker must call the flow_compilation_notes tool to write the file (including ` +
        `the concrete coverage table) before calling flow_build. See flowdown-compiler-node ` +
        `SKILL.md section 8.`,
    );
  }
  const content = readFileSync(notesPath, "utf8");
  const coverage = extractCoverageBlock(content);
  if (!coverage) {
    throw new Error(
      `Flowdown build acceptance failed: compilation-notes.md is missing a 'coverage:' section ` +
        `with concrete rows generated from the finished artifact. Add it with flow_compilation_notes, ` +
        `fill every cell and flip every 'Confirmed by worker' box to ☑. See flowdown-compiler-node ` +
        `SKILL.md section 8.`,
    );
  }
  const rows = parseCoverageRows(coverage);
  if (rows.length === 0) {
    throw new Error(
      `Flowdown build acceptance failed: the coverage table in compilation-notes.md has no data rows. ` +
        `Every verb the FLOW.md prose uses needs a row.`,
    );
  }
  const failures: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (
      row.implementationRef.includes("<") ||
      row.implementationRef.trim() === "" ||
      /\bLINE\b/.test(row.implementationRef)
    ) {
      failures.push(
        `row ${i + 1} (${row.verb || "verb missing"}): 'Implementation reference' cell still has a placeholder ('${row.implementationRef}'). Fill in the real <file>:<line>.`,
      );
    }
    if (row.functionName.includes("<") || row.functionName.trim() === "") {
      failures.push(
        `row ${i + 1} (${row.verb || "verb missing"}): 'Function name' cell still has a placeholder ('${row.functionName}').`,
      );
    }
    if (!row.confirmed) {
      failures.push(
        `row ${i + 1} (${row.verb || "verb missing"}): 'Confirmed by worker' box is not ☑ (found '${row.confirmedRaw}').`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `Flowdown build acceptance failed: coverage evidence has ${failures.length} incomplete row(s) ` +
        `in compilation-notes.md:\n- ${failures.join("\n- ")}\n` +
        `Rewrite the artifact, fill the table, and re-call flow_build.`,
    );
  }
}
function resolveCompilationNotesPath(params: {
  flowPath: string;
  artifactCwd?: string;
}): string | null {
  if (!params.flowPath) return null;
  return resolveSnapshotFile(params.flowPath, params.artifactCwd, "compilation-notes.md");
}
function extractCoverageBlock(content: string): string | null {
  // Coverage block starts with a line containing `coverage:` (case-insensitive,
  // either as a heading like `## coverage:` or `### coverage:` or a bare
  // `coverage:` line) and runs to the next heading at the same or higher
  // level, or to EOF.
  const lines = content.split(/\r?\n/);
  let startIdx = -1;
  let startHeadingLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s*coverage\s*:?\s*$/i);
    if (m) {
      startIdx = i;
      startHeadingLevel = m[1].length;
      break;
    }
    if (/^\s*coverage\s*:\s*$/i.test(lines[i])) {
      startIdx = i;
      startHeadingLevel = 99; // any subsequent heading ends the block
      break;
    }
  }
  if (startIdx < 0) return null;
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s/);
    if (m && m[1].length <= startHeadingLevel) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx + 1, endIdx).join("\n");
}
interface CoverageRow {
  verb: string;
  requiredCall: string;
  implementationRef: string;
  functionName: string;
  confirmed: boolean;
  confirmedRaw: string;
}
function parseCoverageRows(block: string): CoverageRow[] {
  const rows: CoverageRow[] = [];
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    // Skip header row and the separator row (---|---|...).
    if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue;
    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 6) continue;
    // First cell is a row number ("1", "2", "#"). Skip the header row
    // which has a non-numeric first cell that's also a label.
    const firstCell = cells[0];
    if (!/^\d+$/.test(firstCell)) continue;
    rows.push({
      verb: cells[1],
      requiredCall: cells[2],
      implementationRef: cells[3],
      functionName: cells[4],
      confirmed: /[☑✅✓x]/i.test(cells[5]),
      confirmedRaw: cells[5],
    });
  }
  return rows;
}
/**
 * Reachability check — every coverage row's cited function must be a named
 * function in artifact.mjs reachable from `main()`. Catches the failure
 * pattern where the worker writes a function (so the row's coverage check
 * passes) but never wires it into the entry-point dispatch (so it never runs
 * in production).
 *
 * Approach: parse artifact.mjs via regex (the compiled artifact follows a
 * predictable JS shape). Build a caller→callee map for its named functions and
 * BFS from `main`. Imported modules are deliberately not traversed, so a row
 * for an imported helper cites the reachable artifact.mjs caller while its
 * implementation reference may point to the helper module.
 *
 * Method calls (`obj.method()`) and dynamically-dispatched calls
 * (`dispatch[step](args)`) are not traced — those false negatives are
 * acceptable because the compiler skill discourages those patterns for
 * action verbs. False positives (a function reachable only via dynamic
 * dispatch) get reported and the worker can either rewire to a direct
 * call or split the row.
 */
function validateCoverageReachability(params: { flowPath: string; artifactCwd?: string }): void {
  const notesPath = resolveCompilationNotesPath(params);
  if (!notesPath || !existsSync(notesPath)) return; // coverage check above already errored
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) {
    throw new Error(
      `Flowdown build acceptance failed: artifact.mjs not found at ${artifactPath} for reachability check.`,
    );
  }
  const notes = readFileSync(notesPath, "utf8");
  const coverage = extractCoverageBlock(notes);
  if (!coverage) return;
  const rows = parseCoverageRows(coverage);
  if (rows.length === 0) return;

  const source = readFileSync(artifactPath, "utf8");
  const reachable = computeReachableFunctions(source, "main");
  if (reachable.size === 0) {
    throw new Error(
      `Flowdown build acceptance failed: artifact.mjs has no \`main\` function entry point. ` +
        `Every compiled artifact must export or define \`async function main()\` as the runtime entry.`,
    );
  }

  const unreachable: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const fnName = extractPrimaryFunctionName(row.functionName);
    if (!fnName) continue; // empty / placeholder cells handled by validateCoverageContract
    if (!reachable.has(fnName)) {
      unreachable.push(
        `row ${i + 1} (${row.verb || "verb missing"}): \`${fnName}\` is not a named function in artifact.mjs reachable from \`main()\`. The analyser does not traverse imported modules. Cite the reachable artifact.mjs caller in 'Function name'; 'Implementation reference' may still point to the imported helper.`,
      );
    }
  }

  if (unreachable.length > 0) {
    throw new Error(
      `Flowdown build acceptance failed: coverage evidence has ${unreachable.length} unreachable function(s):\n- ${unreachable.join("\n- ")}\n` +
        `Reachable from main(): ${[...reachable].sort().join(", ")}`,
    );
  }
}
function resolveArtifactPath(params: { flowPath: string; artifactCwd?: string }): string | null {
  if (!params.flowPath) return null;
  return resolveSnapshotFile(params.flowPath, params.artifactCwd, "artifact.mjs");
}
function resolveSnapshotFile(
  flowPath: string,
  artifactCwd: string | undefined,
  filename: string,
): string {
  if (artifactCwd && isAbsolute(artifactCwd)) {
    const root = resolve(artifactCwd);
    const candidate = resolve(root, filename);
    const relativePath = relative(root, candidate);
    if (
      !relativePath ||
      relativePath === ".." ||
      relativePath.startsWith(`..${pathSeparator}`) ||
      isAbsolute(relativePath)
    ) {
      throw new Error(
        `Flowdown build acceptance refused a snapshot path outside artifact.cwd: ${filename}`,
      );
    }
    return candidate;
  }
  return join(dirname(flowPath), filename);
}
/**
 * Primitive-usage gate (v5, PLAN §7). Closes the adoption gap seen in
 * round 11: the worker had the primitives described but wrote old-style
 * `flowdown-runtime/helpers` plumbing anyway because nothing forced it.
 *
 * Two structural requirements, both deterministic:
 *
 * 1. If the flow has a `channel.message` trigger (human-facing), the
 *    artifact MUST import the routing primitives — at least
 *    `flowdown-runtime/inbound` (normaliseInbound) and
 *    `flowdown-runtime/conversation` (the LLM router). This is what makes
 *    "route via LLM, not regex" structural rather than advisory.
 * 2. If a `scenarios.test.mjs` is present, it MUST import
 *    `flowdown-runtime/scenario-runner` — otherwise a hand-rolled assert
 *    test passes the scenario gate without exercising the primitives'
 *    hooks (the hole that let round 11 through).
 *
 * Absence of a channel.message trigger relaxes (1) — pipeline/cron/webhook
 * flows aren't required to use the conversation primitives.
 */
/**
 * The artifact is spawned as `node artifact.mjs`, so it MUST invoke main() at
 * module load — via `runArtifact(main)` (optionally guarded by `import.meta.url`).
 * A compiler that omits this produces a file that loads, defines main, and exits 0
 * without running anything (a real, observed compiler flake — the smoke imports
 * main directly so it passes, but production never calls it). Reject the build so
 * the no-op artifact never ships and the compiler is forced to regenerate.
 */
function validateEntryInvocation(params: { flowPath: string; artifactCwd?: string }): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) return; // other gates handle a missing artifact
  const source = readFileSync(artifactPath, "utf8");
  const invokesMain =
    /runArtifact\s*\(\s*main\b/.test(source) ||
    (/import\.meta\.url/.test(source) && /\bmain\s*\(/.test(source));
  if (!invokesMain) {
    throw new Error(
      "Flowdown build acceptance failed: artifact.mjs never invokes main() at module load. " +
        "It is spawned as `node artifact.mjs`, so it must end with `runArtifact(main)` " +
        "(optionally guarded by `import.meta.url`), or it loads and exits 0 without doing anything. " +
        "See flowdown/runtime/js/lib/examples/approval-request/artifact.mjs.",
    );
  }
}
/**
 * A credential the manifest declares must be one the artifact actually calls.
 *
 * Acceptance proves the binding can be OPENED (the dry-open, #606 part 2); it
 * did not prove the artifact opens it. On 2026-08-23 a build declared
 * `frank_gmail`, passed the dry-open ("openable"), passed 5/5 acceptance cases
 * on injected fixtures, and its artifact never called `rt.credentials` at all
 * -- it read `data.pages` from the input and threw `mailbox_unavailable` on
 * every real run. The coverage table said `rt.credentials.use` on a line that
 * held no such call. A self-report the gate cannot see is the thing that fails
 * last; this reads the code instead.
 *
 * The runtime exposes `rt.credentials` and its alias `rt.vault`, each with
 * `use(name, …)` and `request(name, …)`; `release(name)` alone is not a use.
 * The call may live in a local module the artifact imports, so the scan walks
 * the artifact's relative-import graph, not one file. Any of these forms with
 * the declared name as a string literal first argument counts:
 *
 *   rt.credentials.use("gmail_readonly", …)     credentials.use('x', …)
 *   rt.vault.request("x", …)                     vault.use(`x`, …)
 *
 * A name bound to a local variable first (`const name = "x"`) is not seen; the
 * compiler skill tells the worker to pass the literal, and a build that does
 * not can say so by naming the call in the coverage table -- which this gate
 * will then contradict, loudly, which is the point.
 */
export function validateDeclaredCredentialsAreUsed(params: {
  flowPath: string;
  artifactCwd?: string;
  artifact: FlowArtifactSpec;
}): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) return; // other gates handle a missing artifact
  let declared: FlowVaultBindingDefinition[];
  try {
    declared = readFlowBuildVaultBindings(params.artifact);
  } catch {
    return; // parseFlowVaultBindingDefinitions reports a malformed declaration itself
  }
  if (declared.length === 0) return;

  // Walk the artifact's local import graph: artifact.mjs plus every ./x.mjs it
  // (transitively) imports. Bounded by the same 256-file scan limit the
  // security scan uses; a flow with more local modules than that has bigger
  // problems than this gate.
  const visited = new Set<string>();
  const queue = [artifactPath];
  const sources: string[] = [];
  while (queue.length > 0 && visited.size < 256) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    sources.push(text);
    for (const match of text.matchAll(
      /\bfrom\s+["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
    )) {
      const rel = match[1] ?? match[2];
      if (!rel) continue;
      const target = resolve(dirname(file), rel);
      if (existsSync(target)) queue.push(target);
      else if (existsSync(`${target}.mjs`)) queue.push(`${target}.mjs`);
    }
  }
  const corpus = sources.join("\n");

  const unused: string[] = [];
  for (const definition of declared) {
    const name = definition.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const called = new RegExp(
      `\\b(?:credentials|vault)\\s*\\.\\s*(?:use|request)\\s*\\(\\s*["'\`]${name}["'\`]`,
    );
    if (!called.test(corpus)) unused.push(definition.name);
  }
  if (unused.length > 0) {
    throw new Error(
      `Flowdown build acceptance failed (credential use): the manifest declares ${unused.map((n) => `'${n}'`).join(", ")} ` +
        `but no artifact module calls ${unused.map((n) => `rt.credentials.use("${n}", …)`).join(" or ")}. ` +
        "Acceptance opened the binding as the flow and it was openable; the artifact then has to use it -- " +
        "a build that reads only injected fixtures and throws on a real run is not a build. " +
        "Make the real call in the production branch and inject fixtures only under FLOWDOWN_TEST_MODE; " +
        "the call's line is what the compilation-notes coverage row must point at.",
    );
  }
}
function validatePrimitiveUsage(params: {
  flowPath: string;
  artifactCwd?: string;
  triggerSubscriptions: unknown[];
}): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) return; // other gates handle a missing artifact
  const source = readFileSync(artifactPath, "utf8");

  const hasChannelTrigger = params.triggerSubscriptions.some((sub) => {
    const eventType = (sub as { eventType?: unknown })?.eventType;
    return typeof eventType === "string" && eventType.includes("channel.message");
  });

  if (hasChannelTrigger) {
    const importsInbound =
      /from\s+["']flowdown-runtime\/inbound["']/.test(source) ||
      /normaliseInbound\s*\(/.test(source);
    const importsConversation =
      /from\s+["']flowdown-runtime\/conversation["']/.test(source) ||
      /AgentConversation\b/.test(source);
    const missing: string[] = [];
    if (!importsInbound) missing.push("flowdown-runtime/inbound (normaliseInbound)");
    if (!importsConversation)
      missing.push("flowdown-runtime/conversation (AgentConversation router)");
    if (missing.length > 0) {
      throw new Error(
        `Flowdown build acceptance failed: this flow has a channel.message trigger but artifact.mjs does not use the v5 routing primitives (${missing.join(", ")}). ` +
          `Route inbound via normaliseInbound + an AgentConversation router — do NOT hand-roll payload parsing or regex routing. ` +
          `See the reference flow at flowdown/runtime/js/lib/examples/approval-request/.`,
      );
    }
  }

  // Scenario gate integrity: a present scenarios.test.mjs must use the runner.
  const scenariosPath = resolveSnapshotFile(
    params.flowPath,
    params.artifactCwd,
    "scenarios.test.mjs",
  );
  if (existsSync(scenariosPath)) {
    const sc = readFileSync(scenariosPath, "utf8");
    // The scenario test must exercise the artifact through the primitives'
    // test hooks — either via the ScenarioRunner wrapper OR directly
    // (AgentConversation.__test.feed / resetConversationTestState / etc.).
    // What we reject is a trivial assert-only test that never touches the
    // primitives. Both shapes are fine; a bare assert test is not.
    const usesRunner = /ScenarioRunner\b/.test(sc);
    const usesHooks =
      /__test\b/.test(sc) ||
      /resetConversationTestState\b/.test(sc) ||
      /resetStateTestStore\b/.test(sc);
    const importsArtifact = /artifact\.mjs/.test(sc);
    if (!usesRunner && !(usesHooks && importsArtifact)) {
      throw new Error(
        `Flowdown build acceptance failed: scenarios.test.mjs must drive the artifact through the primitives' test hooks — ` +
          `either ScenarioRunner (from "flowdown-runtime/scenario-runner") OR direct hooks ` +
          `(AgentConversation.__test.feed / resetConversationTestState) while importing ./artifact.mjs. ` +
          `A bare assert test that never touches the primitives defeats the scenario gate. ` +
          `See flowdown/runtime/js/lib/examples/approval-request/scenarios.test.mjs.`,
      );
    }
  }
}
export interface FlowArtifactSecurityFinding {
  file: string;
  line: number;
  rule: string;
  message: string;
}
const FLOW_ARTIFACT_SECURITY_RULES: Array<{
  rule: string;
  pattern: RegExp;
  message: string;
}> = [
  {
    rule: "credential_file",
    pattern: /CREDENTIALS_PATH|config[\\/]+credentials|credentials[\\/][^\s"']+\.json/iu,
    message: "credential files are retired; use an approved broker binding",
  },
  {
    rule: "raw_secret_environment",
    pattern:
      /process\.env(?:\.[A-Za-z0-9_]*(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY)|\[\s*["'][^"']*(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY)[^"']*["']\s*\])/iu,
    message: "raw key, token, password and secret environment variables are forbidden",
  },
  {
    rule: "credential_header",
    pattern:
      /(?:["'`]?(?:authorization|x-api-key|api-key)["'`]?\s*:|(?:set|append)\(\s*["'](?:authorization|x-api-key|api-key)["'])/iu,
    message: "credential headers belong to the broker policy, not generated code",
  },
  {
    rule: "vault_resolve",
    pattern: /vault[_-]?resolve|resolveForIntegration|consumeLease/iu,
    message:
      "model-readable vault resolution is forbidden; use the structured broker request surface",
  },
  {
    rule: "environment_inheritance",
    pattern: /\.\.\.\s*process\.env|env\s*:\s*process\.env|Object\.assign\([^\n]*process\.env/iu,
    message: "child processes must use a clean allowlisted environment",
  },
  {
    rule: "broker_capability_access",
    pattern: /FLOWDOWN_VAULT_SESSIONS_JSON|capabilityPath/iu,
    message:
      "broker capability projection is retired; call rt.credentials with an approved binding name",
  },
];
export function collectFlowArtifactSecurityFindings(params: {
  flowPath: string;
  artifactCwd?: string;
  artifactEnv?: Record<string, string>;
}): FlowArtifactSecurityFinding[] {
  const root = resolve(
    params.artifactCwd && isAbsolute(params.artifactCwd)
      ? params.artifactCwd
      : dirname(params.flowPath),
  );
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name === ".flowdown-state"
      )
        continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !/\.(?:mjs|cjs|js|ts|sh|py)$/iu.test(entry.name)) continue;
      if (/(?:^|\.)test\.|^scenarios\.test\./iu.test(entry.name)) continue;
      files.push(path);
      if (files.length > 256) {
        throw new Error(
          "Flowdown build acceptance failed: artifact source exceeds the 256-file security scan limit",
        );
      }
    }
  };
  walk(root);

  const findings: FlowArtifactSecurityFinding[] = [];
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    if (Buffer.byteLength(source, "utf8") > 1_000_000) {
      throw new Error(
        `Flowdown build acceptance failed: ${relative(root, path)} exceeds the 1 MB security scan limit`,
      );
    }
    const lines = source.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
      for (const rule of FLOW_ARTIFACT_SECURITY_RULES) {
        if (!rule.pattern.test(lines[index] ?? "")) continue;
        findings.push({
          file: relative(root, path).replaceAll("\\", "/"),
          line: index + 1,
          rule: rule.rule,
          message: rule.message,
        });
      }
    }
  }
  for (const key of Object.keys(params.artifactEnv ?? {})) {
    if (key === FLOWDOWN_VAULT_BINDINGS_ENV) continue;
    if (/(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY|CREDENTIALS_PATH)/iu.test(key)) {
      findings.push({
        file: "<artifact.env>",
        line: 1,
        rule: "raw_secret_environment",
        message: `artifact env '${key}' is a forbidden secret source`,
      });
    }
  }
  return findings;
}
export function validateAgentSafeFlowArtifact(params: {
  flowPath: string;
  artifactCwd?: string;
  artifactEnv?: Record<string, string>;
}): void {
  const findings = collectFlowArtifactSecurityFindings(params);
  if (findings.length === 0) return;
  const details = findings
    .slice(0, 12)
    .map((finding) => `${finding.file}:${finding.line} [${finding.rule}] ${finding.message}`)
    .join("\n  - ");
  throw new Error(
    "Flowdown build acceptance failed (agent-safe credentials):\n" +
      `  - ${details}\n` +
      "Load heal-vault-migration for old credential-file or environment bindings, then use rt.credentials with an approved exact broker binding.",
  );
}
/**
 * Scenario gate (v5 testing pattern, PLAN §5d). If the flow ships a
 * `scenarios.test.mjs`, run it BEFORE smoke. Zero scenario failures is a
 * prerequisite for accepting the build.
 *
 * scenarios.test.mjs uses ScenarioRunner (flowdown/runtime/js/lib/
 * scenario-runner.mjs); it drives the artifact in FLOWDOWN_TEST_MODE=1,
 * reads the primitives' __test hooks, and exits non-zero on any failed
 * scenario. We just run `node scenarios.test.mjs` and reject the build if
 * it fails.
 *
 * Absence of scenarios.test.mjs is allowed (older flows, pipeline-only
 * flows that rely on smoke). When present, it is load-bearing.
 */
async function validateScenarios(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifactCwd?: string;
}): Promise<void> {
  const flowDir = dirname(params.flowPath);
  const scenariosPath = resolveSnapshotFile(
    params.flowPath,
    params.artifactCwd,
    "scenarios.test.mjs",
  );
  if (!existsSync(scenariosPath)) return; // no scenarios -> smoke is the only gate

  const cwd = params.artifactCwd && isAbsolute(params.artifactCwd) ? params.artifactCwd : flowDir;
  const result = await runIsolatedFlowCheck({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    cwd,
    command: process.execPath,
    args: [scenariosPath],
    env: {
      FLOWDOWN_TEST_MODE: "1",
      FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
    },
    timeoutMs: 120_000,
  });

  if (result.status !== 0) {
    const out = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(
      `Flowdown build acceptance failed: scenarios.test.mjs reported failures (exit ${result.status}).\n${out.slice(-2000)}`,
    );
  }
}
/**
 * If the worker put a method-style or qualified reference in the Function name
 * cell (e.g. `Module.runOperatorCampaign`, `obj.method`, `runOperatorCampaign / handleResume`),
 * use only the leaf identifier for the reachability lookup. Worker-friendly:
 * the cell can be a primary symbol with parenthetical context.
 */
function extractPrimaryFunctionName(raw: string): string | null {
  if (!raw) return null;
  let trimmed = raw.replace(/`/g, "").trim();
  if (!trimmed || trimmed.includes("<")) return null;
  // Drop parenthetical context so a descriptive cell reduces to its primary
  // reference: `handleTrigger (reads inbound)` -> `handleTrigger`,
  // `n/a (manifest)` -> `n/a`. Without this the last-identifier heuristic below
  // would pick the word inside the parentheses (`inbound` / `manifest`) and
  // report it as an unreachable function — the exact false positive that
  // rejected a valid whatsapp-ping build (a manifest-level triggerSubscriptions
  // row legitimately has no runtime function).
  trimmed = trimmed.replace(/\([^)]*\)/g, " ").trim();
  if (!trimmed) return null;
  // Rows that map to config rather than a runtime function (a manifest-level
  // trigger subscription, a binding, etc.) carry a not-applicable marker in the
  // Function name cell. There is no call-graph node to check, so skip
  // reachability for them. Compare on letters/digits only so `n/a`, `N / A`,
  // `none` and `n.a.` all collapse to the same marker token.
  const marker = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (NON_FUNCTION_CELL_MARKERS.has(marker)) return null;
  // Take an identifier-looking token (drop method-qualifier prefix).
  const match = trimmed.match(/[A-Za-z_$][\w$]*/g);
  if (!match || match.length === 0) return null;
  // For `Module.foo` style, the leaf is more discriminating; for `foo / bar`
  // (multi-row), prefer the first.
  const tokens = match.filter((t) => !RESERVED_JS_KEYWORDS.has(t));
  return tokens[tokens.length - 1] ?? tokens[0] ?? null;
}
/**
 * Function-name cells that mean "this row maps to config, not a runtime
 * function" — reachability does not apply. Matched against the cell with all
 * non-alphanumerics stripped (`n/a` -> `na`), after parenthetical context has
 * been removed, so `n/a (manifest)` and a bare `manifest` both resolve here.
 */
const NON_FUNCTION_CELL_MARKERS = new Set([
  "na", // n/a, N/A, n / a, n.a.
  "none",
  "nil",
  "null",
  "skip",
  "placeholder",
  "tbd",
  "notapplicable",
  "manifest", // a manifest.json row (e.g. triggerSubscriptions): config, not code
  "bindings", // a bindings row: config, not code
]);
const RESERVED_JS_KEYWORDS = new Set([
  "async",
  "await",
  "function",
  "const",
  "let",
  "var",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "throw",
  "try",
  "catch",
  "finally",
  "new",
  "this",
  "class",
  "extends",
  "static",
  "import",
  "export",
  "from",
  "default",
  "true",
  "false",
  "null",
  "undefined",
]);
/**
 * Build a forward call graph and BFS from `entry`. Returns the set of all
 * function names reachable from `entry` (including `entry` itself).
 *
 * Function definitions matched:
 *   async function foo(...)
 *   function foo(...)
 *   const foo = async function ...
 *   const foo = function ...
 *   const foo = async (...) => ...
 *   const foo = (...) => ...
 *
 * Calls matched: bare-identifier call sites `foo(` where `foo` is one of the
 * defined names. Method calls (`obj.foo(`) are NOT traced — the LHS is what
 * matters, not the rightmost identifier.
 */
function computeReachableFunctions(source: string, entry: string): Set<string> {
  const defs = extractFunctionDefinitions(source);
  if (!defs.has(entry)) return new Set();

  // Build caller -> callees
  const callees = new Map<string, Set<string>>();
  for (const [name, body] of defs.entries()) {
    callees.set(name, extractCalledIdentifiers(body, defs));
  }

  const reachable = new Set<string>([entry]);
  const queue: string[] = [entry];
  while (queue.length > 0) {
    const next = queue.shift()!;
    const out = callees.get(next);
    if (!out) continue;
    for (const target of out) {
      if (!reachable.has(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }
  return reachable;
}
function extractFunctionDefinitions(source: string): Map<string, string> {
  const defs = new Map<string, string>();
  // function decl: optional `async`, then `function name(` then body until matching `}`.
  // We use a regex to locate the start, then bracket-match the body.
  const declRe = /(?:^|[\n;{])\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(source)) !== null) {
    const name = m[1];
    // declRe ends at the params `(`; sliceBalancedBody must start just INSIDE
    // the body `{` (it counts braces, not parens). Find the body brace after
    // the param list — matching the const/arrow path below. Starting at the
    // post-paren index made it count from mid-signature and over-consume past
    // the body, intermittently returning null so the function (even `main`)
    // dropped out of the call graph.
    const body = sliceBalancedBody(source, source.indexOf("{", m.index + m[0].length) + 1);
    if (body !== null) defs.set(name, body);
  }
  // const|let|var assigned: `(?:export\s+)?(?:const|let|var)\s+name\s*=\s*(?:async\s+)?(?:function|\()...`
  const assignRe =
    /(?:^|[\n;{])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\()/g;
  while ((m = assignRe.exec(source)) !== null) {
    const name = m[1];
    if (defs.has(name)) continue;
    // Move past `=` then capture from the function start
    const startAfterEq = m.index + m[0].length;
    const body = sliceBalancedBody(source, source.indexOf("{", startAfterEq) + 1);
    if (body !== null) defs.set(name, body);
  }
  return defs;
}
/**
 * Starting just inside a `{` (caller passes the index AFTER the opening brace),
 * walk forward respecting brace nesting and string/regex/comment context, and
 * return the body content up to the matching `}` (exclusive).
 *
 * Approximate — handles the common JS shapes the compiled artifacts use.
 * Edge cases (regex containing `{`, templates with nested expressions) may
 * undercount nesting but won't crash; worst case: a function body is slightly
 * truncated and a call inside it gets missed, producing a false-negative
 * (the row gets reported as unreachable when it actually is). Worker amends
 * with a different wiring or splits the row.
 */
function sliceBalancedBody(source: string, openIdx: number): string | null {
  if (openIdx < 0 || openIdx >= source.length) return null;
  let depth = 1;
  let i = openIdx;
  let inString: '"' | "'" | "`" | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < source.length && depth > 0) {
    const c = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (c === "\n") inLineComment = false;
    } else if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
    } else if (inString) {
      if (c === "\\") {
        i++;
      } else if (c === inString) inString = null;
    } else {
      if (c === "/" && next === "/") inLineComment = true;
      else if (c === "/" && next === "*") inBlockComment = true;
      else if (c === '"' || c === "'" || c === "`") inString = c as '"' | "'" | "`";
      else if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    i++;
  }
  if (depth !== 0) return null;
  return source.slice(openIdx, i - 1);
}
function extractCalledIdentifiers(body: string, defs: Map<string, string>): Set<string> {
  const out = new Set<string>();
  // Match `name(` not preceded by `.` (i.e. not a method call).
  const callRe = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(body)) !== null) {
    const name = m[2];
    if (!defs.has(name)) continue; // only count calls to functions defined in this file
    if (RESERVED_JS_KEYWORDS.has(name)) continue;
    out.add(name);
  }
  return out;
}
function validateBuildAcceptanceInputs(params: {
  artifact: FlowArtifactSpec;
  smokeCases: AcceptanceSmokeCase[];
}): void {
  const errors: string[] = [];

  if (params.smokeCases.length === 0) {
    errors.push("at least one normalised smoke case is required for build acceptance.");
  }

  if (
    !params.artifact ||
    typeof params.artifact.command !== "string" ||
    !params.artifact.command.trim()
  ) {
    errors.push("artifact.command is required and must be a non-empty string.");
  }
  if (!Array.isArray(params.artifact?.args)) {
    errors.push("artifact.args is required and must be an array.");
  }

  // Every channel-message fixture MUST have envelope fields inside
  // payload.message — the canonical shape buildChannelMessageTriggerInput
  // emits at fire time. Check the normalised start input so this covers both
  // smokeRuns[].trigger and legacy for:"trigger:..." tape entries.
  for (const smokeCase of params.smokeCases) {
    const trigger = isPlainObject(smokeCase.input.trigger) ? smokeCase.input.trigger : null;
    const declaration = trigger && isPlainObject(trigger.declaration) ? trigger.declaration : null;
    if (declaration?.eventType !== "channel.message") continue;
    const payload = isPlainObject(smokeCase.input.payload) ? smokeCase.input.payload : null;
    const message = payload && isPlainObject(payload.message) ? payload.message : null;
    if (!message) {
      errors.push(
        `smoke case "${smokeCase.name}" is missing payload.message — channel-message triggers receive the inbound at payload.message.{channel,accountId,senderId,messageType,text,...}.`,
      );
      continue;
    }
    const missing = ["channel", "accountId", "senderId", "messageType"].filter(
      (key) => typeof message[key] !== "string",
    );
    if (missing.length > 0) {
      const topLevelHas = missing.filter((key) => typeof payload?.[key] === "string");
      const hint =
        topLevelHas.length > 0
          ? ` — those fields exist at payload.* top-level but the artifact's validator reads payload.message.*. The runtime canonicalises real inbound via buildChannelMessageTriggerInput which puts them at payload.message.*.`
          : "";
      errors.push(
        `smoke case "${smokeCase.name}" payload.message is missing envelope fields: ${missing.join(", ")}${hint}`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(`Flowdown build acceptance failed:\n- ${errors.join("\n- ")}`);
  }
}
interface RunAcceptanceSmokeParams {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifact: FlowArtifactSpec;
  shape?: FlowShape;
  invocationReason?: "trigger" | "direct";
  smokeInput: Record<string, unknown>;
  smokeTape?: unknown[] | null;
  requireAgentFixtures?: boolean;
  expectedResultCode?: string | null;
  acceptanceAttemptId?: string;
  smokeTimeoutMs?: number;
}
export async function runAcceptanceSmoke(
  params: RunAcceptanceSmokeParams,
): Promise<AcceptanceSmokeRunResult> {
  const acceptanceAttemptId = params.acceptanceAttemptId ?? randomUUID();
  try {
    return await runAcceptanceSmokeAttempt({
      ...params,
      acceptanceAttemptId,
    });
  } finally {
    if (!params.acceptanceAttemptId) {
      cleanupFlowdownAcceptanceAppData({
        workspaceId: params.workspaceId,
        flowName: params.flowName,
        acceptanceAttemptId,
      });
    }
  }
}
async function runAcceptanceSmokeAttempt(
  params: RunAcceptanceSmokeParams & { acceptanceAttemptId: string },
): Promise<AcceptanceSmokeRunResult> {
  const timeoutMs = clampSmokeTimeoutMs(params.smokeTimeoutMs);
  const agentFixtureEnvironment = buildAcceptanceAgentFixtureEnvironment({
    tape: params.smokeTape,
    required: params.requireAgentFixtures === true,
  });
  // Compatibility mode: a legacy top-level smokeTape may prove only that the
  // artifact reached a suspension. Modern smokeRuns must finish every case and
  // save a terminal semantic result.
  // ask_*/await on its trigger invocation and exit-0-with-open-waits
  // ("suspended"). Full in-process tape replay is the longer-term goal
  // (SURFACE.md § 9); this bridge accepts "suspended" as proof that the
  // artifact's state machine started cleanly. Trigger-only flows that
  // call rt.result without suspending end up "completed" — also accepted.
  const v4Mode = Array.isArray(params.smokeTape);
  const modernMode = params.requireAgentFixtures === true;
  const run = await startArtifactRun({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    projectId: DEFAULT_PROJECT_ID,
    flowPath: params.flowPath,
    artifact: {
      ...params.artifact,
      env: {
        ...(params.artifact.env ?? {}),
        FLOWDOWN_TEST_MODE: "1",
        FLOWDOWN_ACCEPTANCE_SMOKE: "1",
        FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
        [FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV]: params.acceptanceAttemptId,
        ...agentFixtureEnvironment,
      },
    },
    shape: params.shape,
    input: params.smokeInput,
    agentId: "passthrough",
    triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
    invocationReason: params.invocationReason ?? "trigger",
  });
  let final = await waitForTerminalRun(run.id, timeoutMs, { acceptSuspended: v4Mode });
  throwAcceptanceAgentFixtureFailure(run.id);

  const subFlowFixtures = resolveAcceptanceRuntimeFixtures(params.smokeTape).filter((fixture) =>
    fixture.marker.startsWith("ask_flow:"),
  );
  if (v4Mode && subFlowFixtures.length > 0) {
    final = await waitForAcceptanceFixtureProgress(
      run.id,
      timeoutMs,
      subFlowFixtures.map((fixture) => parseAcceptanceFlowFixtureMarker(fixture.marker)),
    );
    throwAcceptanceAgentFixtureFailure(run.id);
  }

  // Live-resume build check. If the smokeTape carries scripted replies, drive the
  // suspended run to COMPLETION through the real reply path (completeAskWithReply —
  // the same code a live inbound takes: schema-parse → ask.completed → resume) and
  // require it to finish. A broken suspend/resume/parse/decode then fails the build
  // instead of a live run. Opt-in + additive: tapes with no replies behave as
  // before (the older "suspended is proof it started" acceptance).
  const tapeReplies = extractTapeReplies(params.smokeTape);
  if (v4Mode && tapeReplies.length > 0) {
    // Track which asks we've answered by correlationId. Completing an ask wakes the
    // run ASYNCHRONOUSLY (publish ask.completed -> dispatcher resumes a fresh
    // artifact process), so right after completeAskWithReply the run is still in its
    // OLD "suspended" state for a beat. We must wait for genuine progress — the run
    // reaching a terminal state, or suspending on a NEW (unanswered) ask — not accept
    // that stale suspend (which used to make the check give up one tick before the
    // flow actually completed).
    const answered = new Set<string>();
    const isOpenHuman = (a: { kind?: string; status?: string; correlationId: string }) =>
      a.kind === "human" &&
      !["completed", "timed_out", "cancelled", "failed"].includes(String(a.status)) &&
      !answered.has(a.correlationId);
    let guard = 0;
    while (!TERMINAL_STATUSES.has(final.status) && guard++ < 16) {
      const open = listAsks({ ownerRunId: run.id }).filter(isOpenHuman);
      if (open.length === 0) break; // suspended on a timer/webhook, not a human ask
      let delivered = 0;
      for (const ask of open) {
        const reply = matchTapeReply(tapeReplies, ask);
        if (reply == null) continue;
        await completeAskWithReply(
          {
            correlationId: ask.correlationId,
            ownerRunId: ask.ownerRunId,
            ownerStep: ask.ownerStep,
            metadata: ask.metadata,
            schema: ask.schema,
          },
          reply,
        );
        answered.add(ask.correlationId);
        delivered++;
      }
      if (delivered === 0) {
        throw new Error(
          "Flowdown live-resume check: the run suspended on ask(s) with no matching smokeTape reply, so the resume path is untested. " +
            `Add a tape entry { for, reply } for: ${open.map((a) => `"${String(a.ownerStep ?? a.goal ?? a.correlationId).slice(0, 40)}"`).join(", ")}.`,
        );
      }
      final = await waitForResumeOrNextAsk(run.id, answered, timeoutMs);
      throwAcceptanceAgentFixtureFailure(run.id);
    }
    if (final.status !== "completed") {
      throw new Error(
        `Flowdown live-resume check: the flow did not complete after its replies (status=${final.status}). ` +
          "The suspend/resume path is broken — a real reply would not drive this flow to completion.",
      );
    }
  }

  const events = listEvents({ runId: run.id, limit: 10_000 });
  const okStatuses = v4Mode && !modernMode ? ["completed", "suspended"] : ["completed"];
  if (!okStatuses.includes(final.status)) {
    const lastError = events
      .slice()
      .reverse()
      .find(
        (event) =>
          event.kind === "runtime_log" ||
          event.kind === "artifact_failed" ||
          event.kind === "artifact_stderr",
      );
    throw new Error(
      `Flowdown acceptance smoke failed for run ${run.id}: ${final.terminalReason ?? final.status}${lastError ? ` (${JSON.stringify(lastError.payload)})` : ""}`,
    );
  }
  // A process can exit zero after saving a semantic failure. Inspect the durable
  // result for every acceptance mode, not only the live-resume branch.
  const resultEvents = listEvents({ runId: run.id, kinds: ["result_saved"], limit: 10_000 });
  const result = summariseAcceptanceResult(resultEvents, final.output);
  if (result.failureReason) {
    throw new Error(
      `Flowdown acceptance smoke failed for run ${run.id}: terminal result reported ${result.failureReason}.`,
    );
  }
  if (modernMode && (result.source === "none" || result.ok !== true)) {
    const detail =
      result.source === "none"
        ? "completed without saving a terminal result"
        : "saved a terminal result that did not explicitly report ok:true";
    throw new Error(
      `Flowdown acceptance smoke failed for run ${run.id}: the modern smoke case ${detail}.`,
    );
  }
  if (params.expectedResultCode && result.code !== params.expectedResultCode) {
    throw new Error(
      `Flowdown acceptance smoke failed for run ${run.id}: business outcome mismatch; expected result code "${params.expectedResultCode}", received ${result.code ? `"${result.code}"` : "no code"}.`,
    );
  }
  return {
    status: "passed",
    runId: run.id,
    events: events.length,
    runtimeStatus: final.status,
    result,
  };
}
export async function runAcceptanceSmokeSuite(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifact: FlowArtifactSpec;
  shape?: FlowShape;
  directCallable?: boolean;
  cases: AcceptanceSmokeCase[];
  smokeTimeoutMs?: number;
}): Promise<AcceptanceSmokeResult> {
  if (params.cases.length === 0) {
    throw new Error("Flowdown build acceptance failed: no smoke cases were provided.");
  }
  const acceptanceAttemptId = randomUUID();
  try {
    const runs: AcceptanceSmokeResult["runs"] = [];
    for (const smokeCase of params.cases) {
      try {
        const run = await runAcceptanceSmoke({
          workspaceId: params.workspaceId,
          flowName: params.flowName,
          flowPath: params.flowPath,
          artifact: params.artifact,
          shape: params.shape,
          invocationReason:
            params.directCallable === true &&
            smokeCase.inputSource !== "trigger-fixture" &&
            smokeCase.inputSource !== "trigger-tape"
              ? "direct"
              : "trigger",
          smokeInput: smokeCase.input,
          smokeTape: smokeCase.tape,
          requireAgentFixtures: smokeCase.agentFixturesRequired === true,
          expectedResultCode: smokeCase.expectedResultCode,
          acceptanceAttemptId,
          smokeTimeoutMs: params.smokeTimeoutMs,
        });
        runs.push({
          ...run,
          caseIndex: smokeCase.index,
          caseName: smokeCase.name,
          inputSource: smokeCase.inputSource,
          ...(smokeCase.expectedResultCode
            ? { expectedResultCode: smokeCase.expectedResultCode }
            : {}),
        });
      } catch (error) {
        throw new Error(
          `Flowdown acceptance case ${smokeCase.index + 1} ("${smokeCase.name}") failed: ${(error as Error).message}`,
        );
      }
    }
    const primary = runs[0];
    return {
      status: "passed",
      runId: primary.runId,
      events: primary.events,
      runs,
    };
  } finally {
    cleanupFlowdownAcceptanceAppData({
      workspaceId: params.workspaceId,
      flowName: params.flowName,
      acceptanceAttemptId,
    });
  }
}
/** Pull `{ for?, reply }` entries out of a smokeTape — the scripted replies that
 *  drive the live-resume build check. Entries without a `reply` string are ignored
 *  (a normal trigger-payload tape), so the check is opt-in per flow. */
function extractTapeReplies(tape: unknown): { for?: string; reply: string }[] {
  if (!Array.isArray(tape)) return [];
  const out: { for?: string; reply: string }[] = [];
  for (const e of tape) {
    if (e && typeof e === "object" && typeof (e as { reply?: unknown }).reply === "string") {
      const forVal = (e as { for?: unknown }).for;
      out.push({
        for: typeof forVal === "string" ? forVal : undefined,
        reply: (e as { reply: string }).reply,
      });
    }
  }
  return out;
}
/** Pick the scripted reply for an open ask: by `for` (matched against the ask's
 *  step or goal), else the first reply with no `for` (a single-ask flow). */
function matchTapeReply(
  replies: { for?: string; reply: string }[],
  ask: { ownerStep?: string | null; goal?: string | null; correlationId: string },
): string | null {
  for (const r of replies) {
    if (!r.for) continue;
    const stepMarker = ask.ownerStep ? `ask_human:step=${ask.ownerStep}` : null;
    if (
      ask.ownerStep === r.for ||
      stepMarker === r.for ||
      (typeof ask.goal === "string" && ask.goal.includes(r.for))
    )
      return r.reply;
  }
  const wildcard = replies.find((r) => !r.for);
  return wildcard ? wildcard.reply : null;
}
/**
 * Wait for a resumed run to make real progress: return when it reaches a terminal
 * state, OR when it suspends on a NEW human ask we haven't answered yet (a
 * multi-ask flow). A bare "suspended" on an already-answered ask is NOT progress —
 * the resume just hasn't fired in this tick — so we keep polling. This closes the
 * race where completeAskWithReply wakes the run asynchronously and the check would
 * otherwise read the pre-resume "suspended" status and give up too early.
 */
async function waitForResumeOrNextAsk(
  runId: string,
  answered: Set<string>,
  timeoutMs: number,
): Promise<FlowRun> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) throw new Error(`flow run not found: ${runId}`);
    if (TERMINAL_STATUSES.has(run.status)) return run;
    if (run.status === "suspended") {
      const openNew = listAsks({ ownerRunId: runId }).some(
        (a) =>
          a.kind === "human" &&
          !["completed", "timed_out", "cancelled", "failed"].includes(String(a.status)) &&
          !answered.has(a.correlationId),
      );
      if (openNew) return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Flowdown acceptance smoke timed out after ${timeoutMs}ms for run ${runId}.`);
}
/**
 * A sub-flow acceptance fixture is delivered only after the original
 * correlation wait exists. Do not accept that first suspension as success:
 * wait until the run reaches a terminal state or suspends again on a new wait.
 */
async function waitForAcceptanceFixtureProgress(
  runId: string,
  timeoutMs: number,
  expectedFixtures: Array<{ flowName: string; step: string | null }>,
): Promise<FlowRun> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) throw new Error(`flow run not found: ${runId}`);
    const flowAsks = listAsks({ ownerRunId: runId }).filter((ask) => ask.kind === "flow");
    const matchedAsks = expectedFixtures.map((fixture) =>
      flowAsks.filter(
        (ask) =>
          isPlainObject(ask.target) &&
          ask.target.flowName === fixture.flowName &&
          (fixture.step === null || ask.ownerStep === fixture.step),
      ),
    );
    const everyFixtureCreated = matchedAsks.every((asks) => asks.length > 0);
    const everyFixtureSettled =
      everyFixtureCreated &&
      matchedAsks.every((asks) =>
        asks.some((ask) => ["completed", "timed_out", "cancelled", "failed"].includes(ask.status)),
      );
    if (TERMINAL_STATUSES.has(run.status)) {
      if (everyFixtureSettled) return run;
      throw new Error(
        "Flowdown acceptance ended without creating and settling every declared ask_flow fixture.",
      );
    }
    if (run.status === "suspended" && everyFixtureSettled) {
      const settledFlowIds = new Set(
        matchedAsks
          .flatMap((asks) => asks)
          .filter((ask) => ["completed", "timed_out", "cancelled", "failed"].includes(ask.status))
          .map((ask) => ask.correlationId),
      );
      const hasOpenFlowAsk = flowAsks.some(
        (ask) => !["completed", "timed_out", "cancelled", "failed"].includes(ask.status),
      );
      const openWaits = listOpenWaits({ runId, limit: 5_000 });
      const stillOnSettledFixture = openWaits.some((wait) =>
        Array.from(settledFlowIds).some((correlationId) =>
          matcherContainsCorrelation(wait.matcher, correlationId),
        ),
      );
      if (!hasOpenFlowAsk && openWaits.length > 0 && !stillOnSettledFixture) {
        return run;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Flowdown acceptance smoke timed out after ${timeoutMs}ms waiting for sub-flow fixture continuation for run ${runId}.`,
  );
}
function parseAcceptanceFlowFixtureMarker(marker: string): {
  flowName: string;
  step: string | null;
} {
  const match = marker.match(/^ask_flow:flowName=([^:]+)(?::step=(.+))?$/u);
  if (!match?.[1])
    throw new Error(`Invalid Flowdown acceptance sub-flow fixture marker: ${marker}`);
  return { flowName: match[1], step: match[2] ?? null };
}
function matcherContainsCorrelation(matcher: unknown, correlationId: string): boolean {
  if (!isPlainObject(matcher)) return false;
  if (matcher.kind === "correlation") return matcher.id === correlationId;
  if (matcher.kind !== "any_of" || !Array.isArray(matcher.matchers)) return false;
  return matcher.matchers.some((child) => matcherContainsCorrelation(child, correlationId));
}
async function waitForTerminalRun(
  runId: string,
  timeoutMs: number,
  opts: { acceptSuspended?: boolean } = {},
): Promise<FlowRun> {
  const acceptStatuses: Set<string> = opts.acceptSuspended
    ? new Set([...TERMINAL_STATUSES, "suspended"])
    : TERMINAL_STATUSES;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) throw new Error(`flow run not found: ${runId}`);
    if (acceptStatuses.has(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Flowdown acceptance smoke timed out after ${timeoutMs}ms for run ${runId}.`);
}
function clampSmokeTimeoutMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1_000, Math.min(value, 120_000))
    : 20_000;
}
function resolveSmokeTimeoutMs(params: Record<string, unknown>): number | undefined {
  if (typeof params.smokeTimeoutMs === "number") return params.smokeTimeoutMs;
  const report = isPlainObject(params.compileReport) ? params.compileReport : null;
  const testMode = report && isPlainObject(report.testMode) ? report.testMode : null;
  const fromTestMode = testMode?.acceptanceSmokeTimeoutMs;
  if (typeof fromTestMode === "number") return fromTestMode;
  return undefined;
}
function mergeCompileReportFromManifest(
  params: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const fromCompileReport = isPlainObject(params.compileReport)
    ? { ...params.compileReport }
    : undefined;
  const merged: Record<string, unknown> = fromCompileReport ?? {};

  // The manifest is the contract accepted by this call. compileReport retains
  // historical analysis, but it must never override a promoted manifest field:
  // acceptance execution, trigger registration and later replay all read the
  // merged report. An empty top-level array/object is authoritative too.
  const promotedFields: Array<{
    key: string;
    accepts: (value: unknown) => boolean;
  }> = [
    { key: "triggerSubscriptions", accepts: Array.isArray },
    { key: "smokeInput", accepts: isPlainObject },
    { key: "smokeRuns", accepts: Array.isArray },
    { key: "smokeTape", accepts: Array.isArray },
    { key: "bindings", accepts: isPlainObject },
    { key: "entryPoint", accepts: isPlainObject },
    { key: "description", accepts: (value) => typeof value === "string" },
  ];

  const smokeFields = new Set(["smokeInput", "smokeRuns", "smokeTape"]);
  const hasTopLevelSmokeContract = promotedFields.some(
    ({ key, accepts }) => smokeFields.has(key) && accepts(params[key]),
  );
  if (hasTopLevelSmokeContract) {
    // smokeInput, smokeRuns and smokeTape are one logical contract. Remove any
    // stale nested alias that was not supplied at the top level, otherwise a
    // replay could execute a different case set from the one just accepted.
    for (const { key, accepts } of promotedFields) {
      if (smokeFields.has(key) && !accepts(params[key])) delete merged[key];
    }
  }

  for (const { key, accepts } of promotedFields) {
    if (accepts(params[key])) merged[key] = params[key];
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}
function resolveEntryPointInputSchema(
  params: Record<string, unknown>,
  artifactCwd?: string,
): Record<string, unknown> | null {
  // Manifest top-level `entryPoint.inputSchema` is the canonical place.
  // Workers writing the manifest should emit it when the source FLOW.md
  // declared a `## Entry Point` section (the linter populates the schema
  // and stashes it on the parsed flow; the compiler reads it through).
  const ep = params.entryPoint;
  if (isPlainObject(ep) && isPlainObject(ep.inputSchema)) {
    return ep.inputSchema as Record<string, unknown>;
  }
  // Fallback: read the on-disk manifest.json in the flow dir. A REVISE that
  // edits business-logic and calls flow_build WITHOUT re-passing entryPoint
  // would otherwise lose the schema and fail the entry-point gate (a costly
  // retry — observed on the first real revise). Reading the existing manifest
  // makes "don't touch the manifest" deterministically preserve the entry
  // point, so a logic-only edit re-accepts in one pass.
  const artifact = isPlainObject(params.artifact) ? params.artifact : undefined;
  const cwd =
    artifactCwd?.trim() ||
    (artifact && typeof artifact.cwd === "string" && artifact.cwd.trim()
      ? artifact.cwd
      : undefined);
  const flowPath =
    typeof params.flowPath === "string"
      ? params.flowPath
      : typeof params.sourcePath === "string"
        ? params.sourcePath
        : undefined;
  const dir = cwd ?? (flowPath ? dirname(flowPath) : undefined);
  return dir ? readEntryPointFromManifest(dir) : null;
}
function resolveFlowVaultBindings(
  params: Record<string, unknown>,
  artifact: FlowArtifactSpec | undefined,
): FlowVaultBindingDefinition[] {
  if (isPlainObject(params.bindings)) {
    return parseFlowVaultBindingDefinitions(params.bindings);
  }
  const directory =
    artifact?.cwd && isAbsolute(artifact.cwd)
      ? artifact.cwd
      : typeof params.flowPath === "string"
        ? dirname(params.flowPath)
        : undefined;
  if (!directory) return [];
  const manifestPath = join(directory, "manifest.json");
  if (!existsSync(manifestPath)) return [];
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw new Error(`Flowdown manifest is invalid JSON: ${manifestPath}`, { cause });
  }
  const bindings =
    isPlainObject(manifest) && isPlainObject(manifest.bindings) ? manifest.bindings : undefined;
  return parseFlowVaultBindingDefinitions(bindings);
}
function attachFlowVaultBindings(
  artifact: FlowArtifactSpec | undefined,
  definitions: FlowVaultBindingDefinition[],
): FlowArtifactSpec {
  if (!artifact) throw new Error("artifact is required");
  const env = { ...(artifact.env ?? {}) };
  if (definitions.length > 0) {
    env[FLOWDOWN_VAULT_BINDINGS_ENV] = JSON.stringify(definitions);
  } else {
    delete env[FLOWDOWN_VAULT_BINDINGS_ENV];
  }
  return {
    ...artifact,
    env: Object.keys(env).length > 0 ? env : undefined,
  };
}
/**
 * External ingress is always registered inert. Activation is a separate
 * readiness-gated action, so an omitted, misspelt or explicitly active state
 * cannot expose a channel, webhook, poller or provider event during build.
 */
export function resolveAcceptedBuildTriggerState(
  explicitState: unknown,
  compileReport: unknown,
): FlowTriggerRuntimeState {
  const report = isPlainObject(compileReport) ? compileReport : {};
  // State is a first-class flow_build argument. Historical values nested in a
  // compile report are audit metadata, not permission to arm a route.
  const supplied = explicitState;
  const parsed = parseTriggerState(supplied);
  if (supplied !== undefined && !parsed) {
    throw new Error("flow_build: triggerState must be active, draft, or disabled.");
  }

  const subscriptions = Array.isArray(report.triggerSubscriptions)
    ? report.triggerSubscriptions
    : [];
  if (subscriptions.some(flowTriggerRequiresStagedActivation)) {
    if (parsed === "active") {
      throw new Error(
        "flow_build: external trigger subscriptions must be registered disabled. " +
          "Run the activation readiness check, then enable them with flow_triggers_set_state.",
      );
    }
    return parsed ?? "disabled";
  }
  return parsed ?? "active";
}
function parseTriggerState(value: unknown): FlowTriggerRuntimeState | null {
  return value === "active" || value === "draft" || value === "disabled" ? value : null;
}
/**
 * Would an inbound email FROM `address` be let through the account's allowFrom
 * spam gate? Mirrors the email channel's filter: allowFrom is a case-insensitive
 * glob list (`*` wildcard); an empty/absent list means "allow everyone". Returns
 * true on any uncertainty (no config, unknown account, parse error) so callers
 * only ever warn when we are CONFIDENT the address is blocked — never a false
 * alarm. Used to flag the dead-end where a flow emails a contact and then awaits
 * a reply that the gate would silently drop. See .local/email-testers.md.
 */
export function isEmailSenderAllowed(
  accountIdInput: string | null | undefined,
  address: string,
): boolean {
  try {
    const addr = address.trim().toLowerCase();
    if (!addr) return true;
    const cfgPath = resolveEasyConfigPath();
    if (!existsSync(cfgPath)) return true;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      channels?: { email?: { accounts?: Record<string, { filters?: { allowFrom?: unknown } }> } };
    };
    const accounts = cfg.channels?.email?.accounts ?? {};
    const accountId = accountIdInput?.trim() || resolveDefaultEmailAccountId() || undefined;
    const allow = accountId ? accounts[accountId]?.filters?.allowFrom : undefined;
    if (!Array.isArray(allow) || allow.length === 0) return true; // empty list = allow all
    return allow.some((entry) => {
      if (typeof entry !== "string" || !entry.trim()) return false;
      const pat = entry
        .trim()
        .toLowerCase()
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*");
      return new RegExp(`^${pat}$`).test(addr);
    });
  } catch {
    return true;
  }
}
function throwAcceptanceAgentFixtureFailure(runId: string): void {
  const fixtureFailure = listEvents({ runId, limit: 10_000 }).find((event) => {
    if (event.kind !== "agent_call_failed" || !isPlainObject(event.payload)) return false;
    return (
      event.payload.status === "acceptance_fixture_missing" ||
      event.payload.status === "acceptance_fixture_invalid"
    );
  });
  if (!fixtureFailure || !isPlainObject(fixtureFailure.payload)) return;
  throw new Error(
    `Flowdown acceptance smoke failed for run ${runId}: ${String(fixtureFailure.payload.message ?? fixtureFailure.payload.status)}`,
  );
}
function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value;
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}