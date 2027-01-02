/**
 * Running a flow build: resolve the shape, compile, accept, register.
 *
 * A sibling of `build-gateway.ts`, split under rule 10: every declaration is
 * exported here, and what is INTERNAL to the build runtime is internal by
 * being absent from that entry point's surface rather than by a keyword.
 */

/**
 * Compiling, accepting and smoke-testing a Flowdown build.
 *
 * The 75 api-free declarations of `plugin/src/flowRuntimeGateway.ts`, moved
 * verbatim under rule 10's two controls (coverage: every non-blank line lands
 * in exactly one module; identity: each body re-derived from the original's
 * line ranges and compared). What stayed is the 31 that reach
 * `PlayerOnePluginApi` -- `registerFlowRuntimeGateway`, the handler map it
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
 * every other crossing registry in this chunk is: the loader evaluates runtime
 * modules a second time, and the plugin's boot writes through the seam.
 */
import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import {
  type AcceptanceSmokeCase,
  type AcceptanceSmokeResult,
  resolveAcceptanceSmokeCases,
} from "../builds/acceptance.js";
import { type FlowArtifactSpec } from "../builds/artifact-spec.js";
import { flowSourceRoot, type StagedFlowBuildArtifact, stageFlowBuildArtifact } from "../builds/artifacts.js";
import { commitAcceptedFlowBuild } from "../builds/commit.js";
import { computeFlowSourceHash, createFlowBuild } from "../builds/registry.js";
import { resolveFlowRuntimeAgents } from "../capability-inventory.js";
import { parseFlow } from "../lib/parser.js";
import { DEFAULT_FLOW_SHAPE, type FlowShape } from "../lib/types.js";
import { assertCompiledTriggerRowsAcceptable } from "../store/trigger-registry.js";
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
  dryOpenFlowVaultBindings,
  type FlowVaultDryOpenOutcome,
  instantiateAgentFlowArtifact,
  vendorRuntimeIntoFlow,
} from "./artifact-runner.js";
import { FLOWDOWN_BUILD_ADMISSION_MARKER, FlowdownBuildAdmission } from "./build-admission.js";
import {
  assertFlowSourceHash,
  validateCoverageContract,
  validateCoverageReachability,
  validateEntryInvocation,
  writeFlowBuildInfo,
} from "./build-inputs.js";
import { snapshotFlowMdIfChanged } from "./build-patch.js";
import {
  validateAgentSafeFlowArtifact,
  validateDeclaredCredentialsAreUsed,
  validatePrimitiveUsage,
  validateScenarios,
} from "./build-security.js";
import { isPlainObject, requiredString, resolveAcceptedBuildTriggerState } from "./build-shared.js";
import {
  findUngrantedFlowConnections,
  requestFlowConnectionApprovals,
  type FlowConnectionApprovalRequestOutcome,
} from "./flow-connection-facts.js";
import {
  collectGroundedAcceptanceWarnings,
  validateEntryPointSchema,
  validateRecipientResolution,
  validateRecipientShapes,
} from "./recipient-gate.js";
import { readFlowBuildVaultBindings } from "./vault-binding-defs.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveWorkspaceId(input: string): string {
  if (UUID_RE.test(input)) {
    return input;
  }
  try {
    const row = getDb().prepare("SELECT id FROM workspaces WHERE slug = ? LIMIT 1").get(input) as
      | { id?: string }
      | undefined;
    if (row?.id) {
      return row.id;
    }
  } catch {
    // fall through to original input
  }
  return input;
}

/**
 * The Workspace's registered root, for the guards that must know where a
 * candidate is allowed to live.
 *
 * The row is PERSISTED, so it carries whichever spelling of the config home
 * was current when the Workspace was registered -- `~/.1p/workspaces/...`
 * on an install registered before the 2026-09-02 resolver flip, `~/.1p/...`
 * after it, for one and the same directory. It is handed on as it is stored
 * and compared through the canon API, never rewritten: the comparison knows
 * about the two spellings, and a stored row that is quietly renormalised is
 * how a healthy binding starts reading as a root that moved.
 */
export function resolveWorkspaceRoot(workspaceId: string): string | undefined {
  try {
    const row = getDb().prepare("SELECT localPath FROM workspaces WHERE id = ? LIMIT 1").get(workspaceId) as
      | { localPath?: string }
      | undefined;
    const localPath = row?.localPath?.trim();
    return localPath ? localPath : undefined;
  } catch {
    return undefined;
  }
}

// Accepted-build mutation boundary. The worker-callable `flow_build` tool
// reaches this only after the server has verified its Flowdown job seal and
// issued an in-process admission capability. Raw runtime RPC is read-only for
// this operation and fails before any build or trigger mutation.
// Resolve the v6 shape to stamp on a build. The source FLOW.md is the source
// of truth (its `## Shape` section); an explicit `params.shape` overrides for
// callers that already know it. Anything unrecognised, or an unreadable
// source, falls back to state-machine so pre-v6 flows build unchanged.
export function resolveBuildShape(params: Record<string, unknown>, flowPath: string): FlowShape {
  const known: FlowShape[] = ["state-machine", "agent", "llm-stepped"];
  const explicit = typeof params.shape === "string" ? params.shape.trim() : "";
  if ((known as string[]).includes(explicit)) {
    return explicit as FlowShape;
  }
  try {
    const src =
      typeof params.sourceText === "string" && params.sourceText
        ? params.sourceText
        : existsSync(flowPath)
          ? readFileSync(flowPath, "utf8")
          : "";
    if (src) {
      return parseFlow(src, flowPath).shape;
    }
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
  connectionApprovals?: FlowConnectionApprovalRequestOutcome[];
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
  // The root a staged build's folder must be inside for its runtime to be vendored into it (#151): the build store.
  const vendorRoot = (cwd: string) => flowSourceRoot(cwd, resolveWorkspaceRoot(workspaceId)) ?? cwd;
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
  // The compiler never decides which agents a flow may call; the sealed FLOW.md
  // does, below (#919). Whatever the compiler put here is dropped, accepted
  // build or failed one.
  let artifact = withoutRuntimeAgents(params.artifact as FlowArtifactSpec);
  const effectiveCompileReport = mergeCompileReportFromManifest(params);
  // A trigger row the registry could not run -- a schedule with no or an
  // invalid expression, or a row that is neither schedule nor ingress -- is
  // refused here, at the tool, rather than surfacing hours later as a trigger
  // that cannot activate. Only an accepting build passes this point.
  if (status === "built") {
    assertCompiledTriggerRowsAcceptable(effectiveCompileReport?.triggerSubscriptions);
  }
  let buildTriggerState =
    status === "built" ? resolveAcceptedBuildTriggerState(params.triggerState, effectiveCompileReport) : undefined;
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
    artifact = {
      ...artifact,
      runtimeAgents: resolveSealedRuntimeAgents({ flowName, flowPath, sourceHash: expectedSourceHash }),
    };
    stagedArtifact = await stageFlowBuildArtifact(artifact, dirname(flowPath), {
      workspaceRoot: resolveWorkspaceRoot(workspaceId),
    });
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
        runtimeVersion = (await vendorRuntimeIntoFlow(artifact.cwd, vendorRoot(artifact.cwd))).runtimeVersion;
      }
      smokeCasesUsed = resolveAcceptanceSmokeCases(params).map((smokeCase) => ({
        ...smokeCase,
        input: {
          ...agentSmokeInput,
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
          directCallable: Boolean(agentEntryPoint ?? resolveEntryPointInputSchema(params, artifact.cwd)),
          cases: smokeCasesUsed,
          smokeTimeoutMs: resolveSmokeTimeoutMs(params),
          makerOrigin: admission.makerOrigin,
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
        runtimeVersion = (await vendorRuntimeIntoFlow(artifact.cwd, vendorRoot(artifact.cwd))).runtimeVersion;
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
          makerOrigin: admission.makerOrigin,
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
        triggerSubscriptions: Array.isArray(params.triggerSubscriptions) ? params.triggerSubscriptions : [],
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
        runtimeVersion = (await vendorRuntimeIntoFlow(artifact.cwd, vendorRoot(artifact.cwd))).runtimeVersion;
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
      const declaredConnectionNames = new Set(
        readFlowBuildVaultBindings(artifact)
          .filter((def) => Boolean(def.connectionRef))
          .map((def) => def.name),
      );
      if (
        credentialProbe.some(
          (outcome) =>
            outcome.status === "pending_approval" ||
            (declaredConnectionNames.has(outcome.name) && outcome.status !== "openable"),
        )
      ) {
        // Accepted, but it cannot run until the operator grants the flow its use
        // (fail closed if the connection probe could not confirm an openable grant).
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
            makerOrigin: admission.makerOrigin,
          });
        },
      );
    }

    if (status === "built" && (shape === "agent" || shape === "llm-stepped")) {
      const connectionDefs = readFlowBuildVaultBindings(artifact).filter((def) => Boolean(def.connectionRef));
      if (connectionDefs.length > 0 && executionProjectId) {
        const missing = await findUngrantedFlowConnections({
          workspaceId,
          flowName,
          projectId: executionProjectId,
          definitions: connectionDefs,
        }).catch(() =>
          connectionDefs.map((def) => ({
            itemId: def.connectionRef!.id,
            adapter: def.connectionRef!.adapter,
            names: [def.name],
          })),
        );
        if (missing.length > 0) {
          buildTriggerState = "disabled";
        }
      }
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
      specHashes: isPlainObject(params.specHashes) ? (params.specHashes as Record<string, string>) : undefined,
      status,
      entryPointInputSchema: agentEntryPoint ?? resolveEntryPointInputSchema(params, artifact?.cwd),
      // The flow's maker, from the admission the compiler tool made in-process; never from `params`.
      makerOrigin: admission.makerOrigin ?? null,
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
    if (status === "built") {
      stagedArtifact!.retain();
    }

    if (status === "built") {
      const workspaceRoot = resolveWorkspaceRoot(workspaceId);
      writeFlowBuildInfo(dirname(flowPath), build, acceptanceSmoke, "flow.build", smokeCasesUsed, workspaceRoot);
      snapshotFlowMdIfChanged(dirname(flowPath), workspaceRoot);
    }

    let connectionApprovals: FlowConnectionApprovalRequestOutcome[] = [];
    const buildSandboxed = params.sandboxed === true;
    const buildPassthrough = params.passthrough === true;
    if (
      status === "built" &&
      executionProjectId &&
      admission.makerOrigin === "operator" &&
      !buildSandboxed &&
      !buildPassthrough
    ) {
      const declaredConnections = readFlowBuildVaultBindings(artifact).filter((def) => Boolean(def.connectionRef));
      const needsApprovalFromProbe = new Set(
        credentialProbe.filter((outcome) => outcome.status !== "openable").map((outcome) => outcome.name),
      );
      const defsToRequest =
        shape === "state-machine"
          ? declaredConnections.filter((def) => needsApprovalFromProbe.has(def.name))
          : declaredConnections;
      if (defsToRequest.length > 0) {
        const requesterAgentId =
          typeof params.requesterAgentId === "string" && params.requesterAgentId.trim()
            ? params.requesterAgentId.trim()
            : undefined;
        const sessionKey =
          typeof params.sessionKey === "string" && params.sessionKey.trim() ? params.sessionKey.trim() : undefined;
        const requested = await requestFlowConnectionApprovals({
          workspaceId,
          flowName,
          projectId: executionProjectId,
          definitions: defsToRequest,
          requesterAgentId,
          sessionKey,
          sandboxed: buildSandboxed,
          passthrough: buildPassthrough,
          reason: `Let the flow ${flowName} use this connected account`,
        }).catch(() => ({ pending: [], alreadyGranted: [], errors: [] }));
        connectionApprovals = requested.pending;
      }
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
      ...(connectionApprovals.length > 0 ? { connectionApprovals } : {}),
    };
  } finally {
    stagedArtifact?.discard();
  }
}

function withoutRuntimeAgents(artifact: FlowArtifactSpec | undefined): FlowArtifactSpec {
  if (!artifact || typeof artifact !== "object" || !("runtimeAgents" in artifact)) {
    return artifact as FlowArtifactSpec;
  }
  const stripped = { ...artifact };
  delete stripped.runtimeAgents;
  return stripped;
}

/**
 * The named agents an accepted build may call: every `agent:<id>` the sealed
 * FLOW.md declares (#919), read through the capability inventory so the
 * capability report and the runtime grant agree by construction.
 *
 * It parses the very bytes the build hashed, and refuses before acceptance when
 * a declared agent does not exist, rather than accepting a build whose first
 * call to that agent can only fail.
 */
export function resolveSealedRuntimeAgents(params: {
  flowName: string;
  flowPath: string;
  sourceHash: string;
}): string[] {
  const source = readFileSync(params.flowPath, "utf8");
  if (computeFlowSourceHash(params.flowPath, source) !== params.sourceHash) {
    throw new Error(
      "Flowdown source changed during the build. Re-run operator pre-flight and compile the current source.",
    );
  }
  const { agentIds, missing } = resolveFlowRuntimeAgents(parseFlow(source, params.flowPath));
  if (missing.length > 0) {
    const names = missing.map((name) => `\`agent:${name}\``).join(", ");
    throw new Error(
      `Flowdown build refused before acceptance: ${params.flowName} names ${names} under ## Requires, ` +
        `and no such agent exists on this instance. Create the agent, or correct the name in FLOW.md, then rebuild.`,
    );
  }
  return agentIds;
}

export function assertFlowdownBuildAdmission(admission: FlowdownBuildAdmission | undefined): void {
  if (admission?.marker !== FLOWDOWN_BUILD_ADMISSION_MARKER || admission.acceptanceMode !== "modern") {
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
      const expected = smokeCase && isPlainObject(smokeCase.expectedResult) ? smokeCase.expectedResult : null;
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
