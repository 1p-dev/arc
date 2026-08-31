/**
 * Patching a flow's config and instantiating a new flow from an existing one.
 *
 * Both rewrite FLOW.md and re-run acceptance, so they share the snapshot and
 * inherited-preamble helpers.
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
  runAcceptanceSmokeSuite,
} from "./acceptance-smoke.js";
import {
  appendReviewAmendment,
  assertFlowSourceHash,
  resolvePersistedAcceptanceSmokeCases,
  writeFlowBuildInfo,
} from "./build-inputs.js";
import {
  resolveWorkspaceId,
  withFlowBuildAcceptanceCopy,
} from "./build-run.js";
import {
  isPlainObject,
  requiredString,
  resolveAcceptedBuildTriggerState,
} from "./build-shared.js";
import {
  writeTextFileAtomic,
} from "./build-inputs.js";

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
export const BACKUP_MONTHS = [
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

export function formatBackupStamp(d: Date = new Date()): string {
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
export function snapshotFlowMdIfChanged(flowDir: string | null | undefined): void {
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
export function buildInheritedPreamble(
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
