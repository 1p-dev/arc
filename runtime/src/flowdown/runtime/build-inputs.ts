/**
 * Reading and validating what a build DECLARES: its acceptance smoke cases,
 * its build info, its coverage contract and its entry invocation.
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
 * `EasyPluginApi` -- `registerFlowRuntimeGateway`, the handler map it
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
import {
  claimConversationForRun,
  clearAllConversationLocks,
  listConversationLocks,
  releaseConversationLock,
  releaseConversationLocksByRunId,
} from "../../channels/flow-conversation-locks.js";
import { askOperator, cancelOperatorRequest, type Urgency } from "../../channels/operator/registry.js";
import { resolveDefaultEmailAccountId, sendRuntimeChannelMessage } from "../../channels/runtime-channel-send.js";
import { getOrchestrationDb as getDb } from "../../easy-db/orchestration-store.js";
import {
  createLoopbackGatewaySubagentBackend,
  createPluginSubagentBackend,
  shouldFallbackToLoopbackSubagent,
} from "../../gateway/loopback/subagent-backend.js";
import { listRuns } from "../../jobs/store/runs.js";
import { type EasyPluginApi } from "../../plugins/types.js";
import { ensureProjectEntityLinked } from "../../projects/entity-links.js";
import { DEFAULT_PROJECT_ID, flowProjectEntityId, projectMembershipSet } from "../../projects/store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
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
import { cleanupFlowBuildArtifacts } from "../builds/artifact-cleanup.js";
import { type FlowArtifactSpec } from "../builds/artifact-spec.js";
import {
  assertFlowBuildArtifactIntegrity,
  makeFlowBuildArtifactTreeWritable,
  rebaseFlowArtifact,
  type StagedFlowBuildArtifact,
  stageFlowBuildArtifact,
} from "../builds/artifacts.js";
import { commitAcceptedFlowBuild } from "../builds/commit.js";
import {
  computeFlowSourceHash,
  createFlowBuild,
  getFlowBuild,
  getLatestSuccessfulFlowBuild,
  listFlowBuilds,
} from "../builds/registry.js";
import { parseFlow } from "../lib/parser.js";
import { DEFAULT_FLOW_SHAPE, type FlowRun, type FlowShape } from "../lib/types.js";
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
import { completeAskWithReply } from "./ask-reply.js";
import { computeReachableFunctions, extractPrimaryFunctionName } from "./build-security.js";
import { isPlainObject } from "./build-shared.js";
import { publishEvent } from "./event-bus.js";
import { validateFlowRuntimeGrant } from "./grants.js";
import { requestFlowRunHealing } from "./healing.js";
import { type FlowRuntimeMethodHandler, startFlowRuntimeLocalBridge } from "./local-bridge.js";
import { listAsks } from "./pending-asks.js";
import {
  collectGroundedAcceptanceWarnings,
  readEntryPointFromManifest,
  validateEntryPointSchema,
  validateRecipientResolution,
  validateRecipientShapes,
} from "./recipient-gate.js";
import { listOpenWaits } from "./run-waits.js";
import { extractLastAssistantText } from "./subagent-messages.js";

export function resolvePersistedAcceptanceSmokeCases(params: {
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
      if (!isPlainObject(parsed)) {
        throw new Error("expected a JSON object");
      }
      info = parsed;
    } catch (error) {
      throw new Error(
        `${params.operation}: cannot repeat the source build's acceptance contract because ${infoPath} is unreadable (${(error as Error).message}). Recompile the source flow first.`,
        { cause: error },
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

  const hasTriggers = Array.isArray(report.triggerSubscriptions) && report.triggerSubscriptions.length > 0;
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

export function hasAcceptanceSmokeDeclaration(value: Record<string, unknown>): boolean {
  if (hasStructuredAcceptanceSmokeDeclaration(value) || isPlainObject(value.smokeInput)) {
    return true;
  }
  const testMode = isPlainObject(value.testMode) ? value.testMode : null;
  return isPlainObject(testMode?.acceptanceSmokeInput) || isPlainObject(testMode?.smokeInput);
}

export function hasStructuredAcceptanceSmokeDeclaration(value: Record<string, unknown>): boolean {
  return Array.isArray(value.smokeRuns) || Array.isArray(value.smokeTape);
}

/** Write a `build-info.json` into the flow dir on each accepted build so the
 *  build provenance (id, accepted time, runtime version, source hash,
 *  direct-callability, acceptance result) lives ALONGSIDE FLOW.md + the compiled
 *  artifact + manifest + REVIEW.md — not only in the flow_builds DB row. Makes
 *  recompiling/reviewing self-contained from the flow directory. Best-effort: a
 *  failed write never fails the build. */
export function writeFlowBuildInfo(
  flowDir: string,
  build: ReturnType<typeof createFlowBuild>,
  acceptance: AcceptanceSmokeResult | null,
  generatedBy: string,
  smokeCases: AcceptanceSmokeCase[] = [],
): void {
  if (!flowDir) {
    return;
  }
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
      ...(["case-input", "legacy-smoke-input"].includes(smokeCase.inputSource) ? { input: smokeCase.input } : {}),
      ...(smokeCase.trigger ? { trigger: smokeCase.trigger } : {}),
      ...(Array.isArray(smokeCase.tape) ? { tape: smokeCase.tape } : {}),
      ...(smokeCase.expectedResultCode ? { expectedResult: { code: smokeCase.expectedResultCode } } : {}),
    }));
    if (smokeCases.length === 1) {
      info.smokeInput = smokeCases[0].input;
      if (Array.isArray(smokeCases[0].tape)) {
        info.smokeTape = smokeCases[0].tape;
      }
    }
  }
  try {
    writeFileSync(join(flowDir, "build-info.json"), `${JSON.stringify(info, null, 2)}\n`);
  } catch (e) {
    console.warn(`[flow.build] could not write build-info.json in ${flowDir}: ${(e as Error).message}`);
  }
}

export function writeTextFileAtomic(filePath: string, content: string): void {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, content, "utf8");
  try {
    renameSync(temporaryPath, filePath);
  } catch {
    copyFileSync(temporaryPath, filePath);
    rmSync(temporaryPath, { force: true });
  }
}

export function assertFlowSourceHash(flowPath: string, expectedHash: string | null): void {
  const currentHash = computeFlowSourceHash(flowPath);
  if (!expectedHash || currentHash !== expectedHash) {
    throw new Error(
      "Flowdown source changed during acceptance. Re-run operator pre-flight and compile the current source.",
    );
  }
}

/** Append a dated correction to the flow's REVIEW.md (creating it if needed) so
 *  a config patch is recorded the same way a manual review note is. */
export function appendReviewAmendment(flowDir: string, note: string, keys: string[]): void {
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
    console.warn(`[flow.patch] could not write REVIEW.md at ${reviewPath}: ${(e as Error).message}`);
  }
}

/**
 * Server-side enforcement of the compiler's concrete coverage evidence.
 * After coding, the worker writes one row per business effect under
 * `coverage:` in compilation-notes.md. Every cell contains a real
 * implementation reference and every confirmation is checked. The plan stays
 * a compact decision context; coverage is generated from the finished code.
 */
export function validateCoverageContract(params: { flowPath: string; artifactCwd?: string }): void {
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

export function resolveCompilationNotesPath(params: { flowPath: string; artifactCwd?: string }): string | null {
  if (!params.flowPath) {
    return null;
  }
  return resolveSnapshotFile(params.flowPath, params.artifactCwd, "compilation-notes.md");
}

export function extractCoverageBlock(content: string): string | null {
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
  if (startIdx < 0) {
    return null;
  }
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

export interface CoverageRow {
  verb: string;
  requiredCall: string;
  implementationRef: string;
  functionName: string;
  confirmed: boolean;
  confirmedRaw: string;
}

export function parseCoverageRows(block: string): CoverageRow[] {
  const rows: CoverageRow[] = [];
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      continue;
    }
    // Skip header row and the separator row (---|---|...).
    if (/^\|[\s\-:|]+\|$/.test(trimmed)) {
      continue;
    }
    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 6) {
      continue;
    }
    // First cell is a row number ("1", "2", "#"). Skip the header row
    // which has a non-numeric first cell that's also a label.
    const firstCell = cells[0];
    if (!/^\d+$/.test(firstCell)) {
      continue;
    }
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
export function validateCoverageReachability(params: { flowPath: string; artifactCwd?: string }): void {
  const notesPath = resolveCompilationNotesPath(params);
  if (!notesPath || !existsSync(notesPath)) {
    return;
  } // coverage check above already errored
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) {
    throw new Error(
      `Flowdown build acceptance failed: artifact.mjs not found at ${artifactPath} for reachability check.`,
    );
  }
  const notes = readFileSync(notesPath, "utf8");
  const coverage = extractCoverageBlock(notes);
  if (!coverage) {
    return;
  }
  const rows = parseCoverageRows(coverage);
  if (rows.length === 0) {
    return;
  }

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
    if (!fnName) {
      continue;
    } // empty / placeholder cells handled by validateCoverageContract
    if (!reachable.has(fnName)) {
      unreachable.push(
        `row ${i + 1} (${row.verb || "verb missing"}): \`${fnName}\` is not a named function in artifact.mjs reachable from \`main()\`. The analyser does not traverse imported modules. Cite the reachable artifact.mjs caller in 'Function name'; 'Implementation reference' may still point to the imported helper.`,
      );
    }
  }

  if (unreachable.length > 0) {
    throw new Error(
      `Flowdown build acceptance failed: coverage evidence has ${unreachable.length} unreachable function(s):\n- ${unreachable.join("\n- ")}\n` +
        `Reachable from main(): ${[...reachable].toSorted().join(", ")}`,
    );
  }
}

export function resolveArtifactPath(params: { flowPath: string; artifactCwd?: string }): string | null {
  if (!params.flowPath) {
    return null;
  }
  return resolveSnapshotFile(params.flowPath, params.artifactCwd, "artifact.mjs");
}

export function resolveSnapshotFile(flowPath: string, artifactCwd: string | undefined, filename: string): string {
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
      throw new Error(`Flowdown build acceptance refused a snapshot path outside artifact.cwd: ${filename}`);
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
export function validateEntryInvocation(params: { flowPath: string; artifactCwd?: string }): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) {
    return;
  } // other gates handle a missing artifact
  const source = readFileSync(artifactPath, "utf8");
  const invokesMain =
    /runArtifact\s*\(\s*main\b/.test(source) || (/import\.meta\.url/.test(source) && /\bmain\s*\(/.test(source));
  if (!invokesMain) {
    throw new Error(
      "Flowdown build acceptance failed: artifact.mjs never invokes main() at module load. " +
        "It is spawned as `node artifact.mjs`, so it must end with `runArtifact(main)` " +
        "(optionally guarded by `import.meta.url`), or it loads and exits 0 without doing anything. " +
        "See flowdown/runtime/js/lib/examples/approval-request/artifact.mjs.",
    );
  }
}
