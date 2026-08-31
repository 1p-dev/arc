/**
 * Running a flow build: resolve the shape, compile, accept, register.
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

import {
  attachFlowVaultBindings,
  mergeCompileReportFromManifest,
  resolveEntryPointInputSchema,
  resolveFlowVaultBindings,
  resolveSmokeTimeoutMs,
  runAcceptanceSmokeSuite,
  validateBuildAcceptanceInputs,
} from "./acceptance-smoke.js";
import {
  FLOWDOWN_BUILD_ADMISSION_MARKER,
  FlowdownBuildAdmission,
} from "./build-admission.js";
import {
  assertFlowSourceHash,
  validateCoverageContract,
  validateCoverageReachability,
  validateEntryInvocation,
  writeFlowBuildInfo,
} from "./build-inputs.js";
import {
  snapshotFlowMdIfChanged,
} from "./build-patch.js";
import {
  validateAgentSafeFlowArtifact,
  validateDeclaredCredentialsAreUsed,
  validatePrimitiveUsage,
  validateScenarios,
} from "./build-security.js";
import {
  isPlainObject,
  requiredString,
  resolveAcceptedBuildTriggerState,
} from "./build-shared.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveWorkspaceId(input: string): string {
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
export function resolveBuildShape(params: Record<string, unknown>, flowPath: string): FlowShape {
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

export function assertFlowdownBuildAdmission(admission: FlowdownBuildAdmission | undefined): void {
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

export async function withFlowBuildAcceptanceCopy<T>(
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
