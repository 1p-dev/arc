/**
 * The agent-safe artifact scan and the declared-credentials-are-used gate.
 *
 * These are the checks that decide whether a compiled artifact may be accepted
 * at all, so they read the artifact's own source rather than trusting a
 * manifest.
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
import { resolveArtifactPath, resolveSnapshotFile } from "./build-inputs.js";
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
  if (!artifactPath || !existsSync(artifactPath)) {
    return;
  } // other gates handle a missing artifact
  let declared: FlowVaultBindingDefinition[];
  try {
    declared = readFlowBuildVaultBindings(params.artifact);
  } catch {
    return; // parseFlowVaultBindingDefinitions reports a malformed declaration itself
  }
  if (declared.length === 0) {
    return;
  }

  // Walk the artifact's local import graph: artifact.mjs plus every ./x.mjs it
  // (transitively) imports. Bounded by the same 256-file scan limit the
  // security scan uses; a flow with more local modules than that has bigger
  // problems than this gate.
  const visited = new Set<string>();
  const queue = [artifactPath];
  const sources: string[] = [];
  while (queue.length > 0 && visited.size < 256) {
    const file = queue.shift()!;
    if (visited.has(file)) {
      continue;
    }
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
      if (!rel) {
        continue;
      }
      const target = resolve(dirname(file), rel);
      if (existsSync(target)) {
        queue.push(target);
      } else if (existsSync(`${target}.mjs`)) {
        queue.push(`${target}.mjs`);
      }
    }
  }
  const corpus = sources.join("\n");

  const unused: string[] = [];
  for (const definition of declared) {
    const name = definition.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const called = new RegExp(`\\b(?:credentials|vault)\\s*\\.\\s*(?:use|request)\\s*\\(\\s*["'\`]${name}["'\`]`);
    if (!called.test(corpus)) {
      unused.push(definition.name);
    }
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

export function validatePrimitiveUsage(params: {
  flowPath: string;
  artifactCwd?: string;
  triggerSubscriptions: unknown[];
}): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) {
    return;
  } // other gates handle a missing artifact
  const source = readFileSync(artifactPath, "utf8");

  const hasChannelTrigger = params.triggerSubscriptions.some((sub) => {
    const eventType = (sub as { eventType?: unknown })?.eventType;
    return typeof eventType === "string" && eventType.includes("channel.message");
  });

  if (hasChannelTrigger) {
    const importsInbound =
      /from\s+["']flowdown-runtime\/inbound["']/.test(source) || /normaliseInbound\s*\(/.test(source);
    const importsConversation =
      /from\s+["']flowdown-runtime\/conversation["']/.test(source) || /AgentConversation\b/.test(source);
    const missing: string[] = [];
    if (!importsInbound) {
      missing.push("flowdown-runtime/inbound (normaliseInbound)");
    }
    if (!importsConversation) {
      missing.push("flowdown-runtime/conversation (AgentConversation router)");
    }
    if (missing.length > 0) {
      throw new Error(
        `Flowdown build acceptance failed: this flow has a channel.message trigger but artifact.mjs does not use the v5 routing primitives (${missing.join(", ")}). ` +
          `Route inbound via normaliseInbound + an AgentConversation router — do NOT hand-roll payload parsing or regex routing. ` +
          `See the reference flow at flowdown/runtime/js/lib/examples/approval-request/.`,
      );
    }
  }

  // Scenario gate integrity: a present scenarios.test.mjs must use the runner.
  const scenariosPath = resolveSnapshotFile(params.flowPath, params.artifactCwd, "scenarios.test.mjs");
  if (existsSync(scenariosPath)) {
    const sc = readFileSync(scenariosPath, "utf8");
    // The scenario test must exercise the artifact through the primitives'
    // test hooks — either via the ScenarioRunner wrapper OR directly
    // (AgentConversation.__test.feed / resetConversationTestState / etc.).
    // What we reject is a trivial assert-only test that never touches the
    // primitives. Both shapes are fine; a bare assert test is not.
    const usesRunner = /ScenarioRunner\b/.test(sc);
    const usesHooks =
      /__test\b/.test(sc) || /resetConversationTestState\b/.test(sc) || /resetStateTestStore\b/.test(sc);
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

export const FLOW_ARTIFACT_SECURITY_RULES: Array<{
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
    message: "model-readable vault resolution is forbidden; use the structured broker request surface",
  },
  {
    rule: "environment_inheritance",
    pattern: /\.\.\.\s*process\.env|env\s*:\s*process\.env|Object\.assign\([^\n]*process\.env/iu,
    message: "child processes must use a clean allowlisted environment",
  },
  {
    rule: "broker_capability_access",
    pattern: /FLOWDOWN_VAULT_SESSIONS_JSON|capabilityPath/iu,
    message: "broker capability projection is retired; call rt.credentials with an approved binding name",
  },
];

export function collectFlowArtifactSecurityFindings(params: {
  flowPath: string;
  artifactCwd?: string;
  artifactEnv?: Record<string, string>;
}): FlowArtifactSecurityFinding[] {
  const root = resolve(
    params.artifactCwd && isAbsolute(params.artifactCwd) ? params.artifactCwd : dirname(params.flowPath),
  );
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".flowdown-state") {
        continue;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !/\.(?:mjs|cjs|js|ts|sh|py)$/iu.test(entry.name)) {
        continue;
      }
      if (/(?:^|\.)test\.|^scenarios\.test\./iu.test(entry.name)) {
        continue;
      }
      files.push(path);
      if (files.length > 256) {
        throw new Error("Flowdown build acceptance failed: artifact source exceeds the 256-file security scan limit");
      }
    }
  };
  walk(root);

  const findings: FlowArtifactSecurityFinding[] = [];
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    if (Buffer.byteLength(source, "utf8") > 1_000_000) {
      throw new Error(`Flowdown build acceptance failed: ${relative(root, path)} exceeds the 1 MB security scan limit`);
    }
    const lines = source.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
      for (const rule of FLOW_ARTIFACT_SECURITY_RULES) {
        if (!rule.pattern.test(lines[index] ?? "")) {
          continue;
        }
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
    if (key === FLOWDOWN_VAULT_BINDINGS_ENV) {
      continue;
    }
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
  if (findings.length === 0) {
    return;
  }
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
export async function validateScenarios(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifactCwd?: string;
}): Promise<void> {
  const flowDir = dirname(params.flowPath);
  const scenariosPath = resolveSnapshotFile(params.flowPath, params.artifactCwd, "scenarios.test.mjs");
  if (!existsSync(scenariosPath)) {
    return;
  } // no scenarios -> smoke is the only gate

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
export function extractPrimaryFunctionName(raw: string): string | null {
  if (!raw) {
    return null;
  }
  let trimmed = raw.replace(/`/g, "").trim();
  if (!trimmed || trimmed.includes("<")) {
    return null;
  }
  // Drop parenthetical context so a descriptive cell reduces to its primary
  // reference: `handleTrigger (reads inbound)` -> `handleTrigger`,
  // `n/a (manifest)` -> `n/a`. Without this the last-identifier heuristic below
  // would pick the word inside the parentheses (`inbound` / `manifest`) and
  // report it as an unreachable function — the exact false positive that
  // rejected a valid whatsapp-ping build (a manifest-level triggerSubscriptions
  // row legitimately has no runtime function).
  trimmed = trimmed.replace(/\([^)]*\)/g, " ").trim();
  if (!trimmed) {
    return null;
  }
  // Rows that map to config rather than a runtime function (a manifest-level
  // trigger subscription, a binding, etc.) carry a not-applicable marker in the
  // Function name cell. There is no call-graph node to check, so skip
  // reachability for them. Compare on letters/digits only so `n/a`, `N / A`,
  // `none` and `n.a.` all collapse to the same marker token.
  const marker = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (NON_FUNCTION_CELL_MARKERS.has(marker)) {
    return null;
  }
  // Take an identifier-looking token (drop method-qualifier prefix).
  const match = trimmed.match(/[A-Za-z_$][\w$]*/g);
  if (!match || match.length === 0) {
    return null;
  }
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
export const NON_FUNCTION_CELL_MARKERS = new Set([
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

export const RESERVED_JS_KEYWORDS = new Set([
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
export function computeReachableFunctions(source: string, entry: string): Set<string> {
  const defs = extractFunctionDefinitions(source);
  if (!defs.has(entry)) {
    return new Set();
  }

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
    if (!out) {
      continue;
    }
    for (const target of out) {
      if (!reachable.has(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }
  return reachable;
}

export function extractFunctionDefinitions(source: string): Map<string, string> {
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
    if (body !== null) {
      defs.set(name, body);
    }
  }
  // const|let|var assigned: `(?:export\s+)?(?:const|let|var)\s+name\s*=\s*(?:async\s+)?(?:function|\()...`
  const assignRe =
    /(?:^|[\n;{])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\()/g;
  while ((m = assignRe.exec(source)) !== null) {
    const name = m[1];
    if (defs.has(name)) {
      continue;
    }
    // Move past `=` then capture from the function start
    const startAfterEq = m.index + m[0].length;
    const body = sliceBalancedBody(source, source.indexOf("{", startAfterEq) + 1);
    if (body !== null) {
      defs.set(name, body);
    }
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
export function sliceBalancedBody(source: string, openIdx: number): string | null {
  if (openIdx < 0 || openIdx >= source.length) {
    return null;
  }
  let depth = 1;
  let i = openIdx;
  let inString: '"' | "'" | "`" | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < source.length && depth > 0) {
    const c = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (c === "\n") {
        inLineComment = false;
      }
    } else if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
    } else if (inString) {
      if (c === "\\") {
        i++;
      } else if (c === inString) {
        inString = null;
      }
    } else {
      if (c === "/" && next === "/") {
        inLineComment = true;
      } else if (c === "/" && next === "*") {
        inBlockComment = true;
      } else if (c === '"' || c === "'" || c === "`") {
        inString = c;
      } else if (c === "{") {
        depth++;
      } else if (c === "}") {
        depth--;
      }
    }
    i++;
  }
  if (depth !== 0) {
    return null;
  }
  return source.slice(openIdx, i - 1);
}

export function extractCalledIdentifiers(body: string, defs: Map<string, string>): Set<string> {
  const out = new Set<string>();
  // Match `name(` not preceded by `.` (i.e. not a method call).
  const callRe = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(body)) !== null) {
    const name = m[2];
    if (!defs.has(name)) {
      continue;
    } // only count calls to functions defined in this file
    if (RESERVED_JS_KEYWORDS.has(name)) {
      continue;
    }
    out.add(name);
  }
  return out;
}
