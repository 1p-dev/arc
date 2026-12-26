// Agent tool: flow_runs_start.
//
// Operators want to fire a v4 flow from chat (e.g. "main, run my
// hello-flow"). The runtime exposes flow.runs.start as an RPC, but
// there's no plugin tool that wraps it — so an LLM that wants to
// fire a flow falls back to ad-hoc shell commands or misuses
// Player One's `runtime` built-in (which is for process management,
// not RPC calls).
//
// This tool is the missing piece. It accepts the same params as
// flow.runs.start (workspaceId, flowName, input?, artifact?) and
// returns the run handle (runId + flowName + status). For
// hand-written demo flows that aren't in a build registry, the
// caller passes `artifact: {command, args, cwd}` directly. For
// compiled flows, the runtime resolves the latest accepted build
// from workspaceId+flowName.
//
// Pairs with `flow_runs_get` (status check) for observability after
// firing.

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { readRunTurnOrigin } from "../../../agents/turn-origin.js";
import { getLatestSuccessfulFlowBuild, isDeletedFlow } from "../../../flowdown/builds/registry.js";
// The one Entry Point rule, shared with the artifact runtime and the UI (#584).
import { checkEntryPointInput } from "../../../flowdown/entry-point-schema.mjs";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import type { FlowRunStatus, FlowEventKind } from "../../../flowdown/lib/types.js";
import {
  maskCommandTextForResponse,
  maskFlowEventForResponse,
  maskFlowRunTreeForResponse,
} from "../../../flowdown/runtime/artifact-response-mask.js";
import {
  instantiateAgentFlowArtifact,
  startArtifactRun,
  vendorRuntimeIntoWorkspaceFlow,
} from "../../../flowdown/runtime/artifact-runner.js";
import {
  clearRuns,
  getRun,
  getRunTree,
  listEvents,
  listRuns,
  type UnreadableRun,
} from "../../../flowdown/store/runs.js";
import { getSessionProjectId } from "../../../projects/store.js";
import { turnIsInside } from "../../../sessions/message-origin.js";

type ToolResult = { status: "ok"; [k: string]: unknown } | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}

function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

/** The paging ceilings this surface serves. The store applies the same numbers. */
const RUN_LIST_LIMIT_MAX = 500;
const EVENT_LIST_LIMIT_MAX = 10_000;

type PagingBound = { ok: true; value: number | undefined } | { ok: false; message: string };

/**
 * Read one paging bound, or say why it cannot be read.
 *
 * `flow_runs_list({limit: -5})` answered `ok` on 0.3.210 (shakedown of
 * tenant-1a2b3c4e, abnormality 5). The store folds a non-positive limit to 1, so
 * the call served one row and reported nothing about the number it was given:
 * the caller reads that single run as the answer to the question they asked.
 *
 * Above the ceiling we clamp, because "give me everything" is a fair thing to
 * ask and the ceiling is the honest answer to it. At or below the floor we
 * refuse and name the parameter, because there is no honest answer to serve.
 *
 * The parameter schemas below carry the FLOOR and never the ceiling, and the
 * two halves of that are deliberate. The model runner validates arguments
 * against the schema before `execute` runs, so whatever the schema refuses, the
 * tool never sees. A schema `minimum` therefore AGREES with the floor refusal
 * here -- both say no, one just says it earlier. A schema `maximum` would
 * CONTRADICT the clamp: the model would be refused the very value this helper
 * exists to serve. The int-9 probe of 0.3.211 read exactly that (FAIL 2):
 * `flow_runs_list({limit: 100000})` answered `Validation failed for tool
 * "flow_runs_list": - limit: must be <= 500`, and `Math.min(raw, max)` was dead
 * code for every model caller. Do not re-add `maximum`; the ceiling belongs in
 * the parameter description, where it informs without refusing.
 */
function readPagingBound(raw: unknown, field: string, min: number, max: number): PagingBound {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return {
      ok: false,
      message: `${field} must be a whole number between ${min} and ${max}; got ${JSON.stringify(raw)}`,
    };
  }
  if (raw < min) {
    return { ok: false, message: `${field} must be at least ${min}; got ${raw}` };
  }
  return { ok: true, value: Math.min(raw, max) };
}

const PLACEHOLDER_RUN_IDS = new Set([
  "do_not_use",
  "placeholder",
  "test",
  "x",
  "xx",
  "xxx",
  "todo",
  "fixme",
  "null",
  "undefined",
  "none",
  "fake",
  "dummy",
  "example",
  "your_run_id_here",
  "<run_id>",
  "{runid}",
]);

export function createFlowRunsStartTool(driverSessionKey?: string, callerRunId?: string) {
  return {
    name: "flow_runs_start",
    label: "Start Flow Run",
    description:
      "Invoke a compiled Flowdown flow directly with typed input. ONLY works for flows that declared a " +
      "`## Entry Point` section in their source — others return `not_direct_callable` with a pointer to " +
      "fire via their trigger or recompile. Always call `flow_describe({workspaceId, flowName})` FIRST to " +
      "get the entry-point schema; build input to match; this tool validates before spawning. For " +
      "hand-written ad-hoc artifacts (demos/smoke tapes only, no compiled build), pass `artifact: " +
      "{command, args, cwd}` and the gate is skipped. Returns {run: {id, flowName, status}}; pair with " +
      "`flow_runs_events` to watch progress. See the `flowdown-invoke` skill for the full " +
      "discover-then-call pattern.",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName"],
      properties: {
        workspaceId: { type: "string", description: "Target workspace id (e.g. 'default')." },
        flowName: {
          type: "string",
          description: "Flow name (matches a built flow OR a hand-written artifact name).",
        },
        input: {
          type: "object",
          description: "Optional input object passed to the artifact via PLAYER_ONE_FLOW_INPUT_JSON.",
        },
        artifact: {
          type: "object",
          description:
            "Required when no compiled build exists. Shape: {command: string, args?: string[], cwd?: string}.",
          properties: {
            command: { type: "string" },
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
          },
        },
        agentId: {
          type: "string",
          description: "Optional agentId to attribute the run to (defaults to 'main').",
        },
        flowPath: {
          type: "string",
          description: "Optional FLOW.md path (informational; defaults to the artifact's cwd/command).",
        },
        backbone: {
          type: "string",
          enum: ["conductor"],
          description:
            "Optional. For an llm-stepped flow, pass 'conductor' to run it via the SPAWNED conductor backbone " +
            "(durable position; it injects each step into your session and you report via flow_step) instead " +
            "of the inline flow_step loop. Omit for the default inline behaviour.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const workspaceId = optString(params.workspaceId);
      const flowName = optString(params.flowName);
      if (!workspaceId) {
        return err("missing_field", "workspaceId is required");
      }
      if (!flowName) {
        return err("missing_field", "flowName is required");
      }

      const explicitArtifact = isPlainObject(params.artifact) ? params.artifact : null;
      const build = explicitArtifact ? null : getLatestSuccessfulFlowBuild({ workspaceId, flowName });
      if (build && !build.artifactAvailable) {
        return err("artifact_unavailable", `Build ${build.id} for ${workspaceId}/${flowName} has no artifact files`);
      }
      if (!explicitArtifact && !build && isDeletedFlow({ workspaceId, flowName })) {
        return err("flow_deleted", `${workspaceId}/${flowName} was deleted, so it cannot be started.`);
      }
      if (!explicitArtifact && !build) {
        return err(
          "no_artifact",
          `No accepted build for ${workspaceId}/${flowName} and no explicit artifact spec provided. Either compile the flow or pass artifact={command, args, cwd}.`,
        );
      }

      const input = isPlainObject(params.input) ? params.input : {};

      // The llm-stepped shape runs in one of two ways:
      //  - inline (default): the caller drives it via flow_step in its own session;
      //  - conductor (Option A, gated): flow_runs_start SPAWNS the conductor
      //    backbone, which injects step 1 into the CALLER's session and owns the
      //    durable control loop; the driver reports each step via flow_step
      //    (conductor mode). Gated behind FLOWDOWN_CONDUCTOR_SPAWN so the proven
      //    inline path stays default until the spawned path is verified live, and
      //    we only spawn when we know the caller's session (driverSessionKey).
      if (build && build.shape === "llm-stepped") {
        // Opt into the conductor either per call (`backbone:"conductor"`) or
        // globally (`FLOWDOWN_CONDUCTOR_SPAWN=1`). Default (neither) keeps the
        // proven inline flow_step path. We also need the caller's session to
        // inject step 1 back into (Option A).
        const wantConductor =
          optString(params.backbone) === "conductor" || process.env.FLOWDOWN_CONDUCTOR_SPAWN === "1";
        if (wantConductor && driverSessionKey) {
          try {
            return await startConductorRun({
              workspaceId,
              flowName,
              build,
              input,
              driverSessionKey,
              agentId: optString(params.agentId) || undefined,
            });
          } catch (e) {
            return err("conductor_start_failed", (e as Error).message);
          }
        }
        if (wantConductor && !driverSessionKey) {
          return err(
            "no_driver_session",
            "Conductor mode needs the caller's session (driverSessionKey) to inject steps into, but none was available.",
          );
        }
        return err(
          "use_flow_step",
          `Flow '${flowName}' is an llm-stepped flow — it runs inline, not as a spawned run. ` +
            `Drive it with flow_step({action:"start", flowName:"${flowName}"}) and complete each step ` +
            `with flow_step({action:"complete", runId, result}). See the llm-stepped-flow-router skill.`,
        );
      }

      // Direct invocation requires the flow to have opted in via a
      // `## Entry Point` section in the source. The compiler embeds
      // the parsed schema on the build row at flow_build time. If
      // it's missing, the artifact has no "direct" branch in main()
      // and would exit silently — refuse the call with a clear
      // pointer to the right action. Ad-hoc artifacts (no build at
      // all, just an explicit {command, args, cwd}) bypass this gate
      // — they're test/smoke shapes, not compiled flows.
      if (build && !build.entryPointInputSchema) {
        return err(
          "not_direct_callable",
          `Flow '${flowName}' is not direct-callable — its source has no '## Entry Point' section. ` +
            `Options: (1) fire it via its existing trigger using flow_triggers_fire, or ` +
            `(2) add a '## Entry Point' section to the FLOW.md and recompile. ` +
            `Use flow_describe({workspaceId, flowName}) to see the flow's trigger types and the howToInvoke hint.`,
        );
      }

      // The same rule the flow.runs.start RPC applies (#582): one derivation,
      // so the two starters cannot drift apart again. The tool is direct by
      // definition, so for a build this only ever validates the input.
      const invocation = resolveStartInvocation({ build, input, explicitReason: "direct" });
      if (!invocation.ok) {
        return err(
          invocation.code,
          `${invocation.message}. Use flow_describe({workspaceId, flowName}) to see the schema and the exampleCall hint.`,
        );
      }

      const callerTurn = readRunTurnOrigin(callerRunId);
      // An owner agent's inside turn running an explicit artifact has no build row;
      // stamp starterOrigin "operator" so its grant stays unrestricted on start and resume.
      const ownerExplicitArtifact =
        explicitArtifact !== null && callerTurn.sessionRefused !== true && turnIsInside(callerTurn);

      try {
        const run = await startArtifactRun({
          workspaceId,
          flowName,
          projectId: driverSessionKey ? getSessionProjectId(driverSessionKey) : undefined,
          artifact: (explicitArtifact ?? build?.artifact) as any,
          shape: build?.shape,
          input,
          agentId: optString(params.agentId) || undefined,
          flowPath: optString(params.flowPath) || build?.flowPath,
          buildId: build?.id,
          sourceHash: build?.sourceHash,
          starterOrigin: ownerExplicitArtifact ? "operator" : undefined,
          ...(ownerExplicitArtifact ? { runtimeGrant: { enforceAskAgentGrant: false } } : {}),
          triggeredBy: { kind: "manual", ref: "agent.flow_runs_start" },
          invocationReason: invocation.reason,
        });
        return ok({
          run: {
            id: run.id,
            flowName: run.flowName,
            status: run.status,
            agentId: run.agentId,
            workspaceId: run.workspaceId,
            startedAt: run.startedAt,
          },
          ...(build ? { buildId: build.id, sourceHash: build.sourceHash } : {}),
        });
      } catch (e) {
        return err("start_failed", maskCommandTextForResponse(e instanceof Error ? e.message : String(e)));
      }
    },
  };
}

/**
 * Spawn the conductor backbone for an llm-stepped flow (Option A). The runtime
 * pre-parses the FLOW.md once and passes the parsed `steps` so the spawned
 * artifact vendors only the stepper (not the parser). The conductor injects step
 * 1 into `driverSessionKey` (the caller's session) and owns the durable loop;
 * resume happens when the driver reports via flow_step (conductor mode), which
 * completes the conductor's open ask. Returns the run handle.
 */
async function startConductorRun(args: {
  workspaceId: string;
  flowName: string;
  build: { flowPath: string; id?: string; sourceHash?: string | null };
  input: Record<string, unknown>;
  driverSessionKey: string;
  agentId?: string;
}): Promise<ToolResult> {
  const flowPath = args.build.flowPath;
  if (!flowPath) {
    throw new Error(`build for '${args.flowName}' has no flowPath to read steps from`);
  }

  // Parse the source FLOW.md → steps (the shape the conductor's vendored stepper reads).
  let steps: unknown[];
  try {
    const src = nodeFs.readFileSync(flowPath, "utf8");
    steps = parseFlow(src, nodePath.basename(flowPath)).steps;
  } catch (e) {
    throw new Error(`could not read/parse FLOW.md at ${flowPath}: ${(e as Error).message}`, { cause: e });
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error(`flow '${args.flowName}' has no steps`);
  }

  // Instantiate the conductor backbone into the flow dir + vendor its runtime
  // (idempotent: same artifact.mjs / runtime each call).
  const inst = instantiateAgentFlowArtifact({
    workspaceId: args.workspaceId,
    flowName: args.flowName,
    flowPath,
    backbone: "conductor",
  });
  if (typeof inst.artifact.cwd === "string" && inst.artifact.cwd.trim()) {
    await vendorRuntimeIntoWorkspaceFlow(inst.artifact.cwd, args.workspaceId);
  }

  const run = await startArtifactRun({
    workspaceId: args.workspaceId,
    flowName: args.flowName,
    projectId: getSessionProjectId(args.driverSessionKey),
    flowPath,
    shape: "llm-stepped",
    artifact: inst.artifact,
    input: {
      driverSessionKey: args.driverSessionKey,
      flowName: args.flowName,
      steps,
      inputs: args.input,
    },
    agentId: args.agentId,
    buildId: args.build.id,
    sourceHash: args.build.sourceHash ?? undefined,
    triggeredBy: { kind: "manual", ref: "agent.flow_runs_start.conductor" },
    invocationReason: "direct",
  });

  return ok({
    run: {
      id: run.id,
      flowName: run.flowName,
      status: run.status,
      agentId: run.agentId,
      workspaceId: run.workspaceId,
      startedAt: run.startedAt,
    },
    backbone: "conductor",
    driverSessionKey: args.driverSessionKey,
    steps: steps.length,
    ...(args.build.id ? { buildId: args.build.id } : {}),
  });
}

// Minimal JSON-Schema-ish input validation for the flow_runs_start
// gate. We don't ship a full draft-07 validator here -- the goal is to
// catch obvious mistakes (missing required field, wrong basic type)
// before spawning the artifact. The artifact itself can do deeper
// validation via flowdown/runtime/js/helpers.mjs validateEntryPointInput
// if needed.
/**
 * Which `PLAYER_ONE_INVOCATION_REASON` a start should carry, and whether it may
 * start at all. ONE rule for both starters -- the `flow_runs_start` tool and
 * the `flow.runs.start` RPC -- because they drifted (#582): the tool passed
 * "direct" and the RPC passed nothing, so an Entry Point flow started from the
 * UI or a script ran as "trigger", its artifact refused with
 * UNSUPPORTED_REASON in a warn-level log, and the run read `completed`.
 *
 *   build with an Entry Point schema  -> "direct", input validated here;
 *   build without one                 -> "trigger" (the only branch the
 *                                        artifact has), refused if input was
 *                                        supplied, since it would be dropped;
 *   ad-hoc artifact, no build         -> the caller's explicit reason, else
 *                                        "trigger" (smoke and probe shapes).
 */
/**
 * Does the flow's SOURCE declare an Entry Point? (#590)
 *
 * The row is not the authority and cannot be: builds compiled before
 * 2026-05-22 carry neither `entryPointInputSchema` nor `compileReport.entryPoint`,
 * so a pre-migration Entry Point flow is byte-identical to a trigger-only one
 * as far as the database is concerned.
 * The FLOW.md on disk has always said which, and `flow_describe` has always
 * read it; this is the same read, exported so the list and the start agree.
 *
 * A source that cannot be read answers false. That is the safe direction: it
 * leaves the caller on the path it is on today rather than refusing a flow on
 * the strength of a file we could not open.
 */
export function sourceDeclaresEntryPoint(flowPath: string | null | undefined): boolean {
  return extractFlowMdSection(flowPath, "Entry Point").length > 0;
}

export function resolveStartInvocation(params: {
  build:
    | {
        entryPointInputSchema?: Record<string, unknown> | null;
        /** Read when the row carries no schema, to tell pre-migration from trigger-only. */
        flowPath?: string | null;
      }
    | null
    | undefined;
  input: Record<string, unknown>;
  explicitReason?: unknown;
}): { ok: true; reason: "direct" | "trigger" } | { ok: false; code: string; message: string } {
  const explicit =
    params.explicitReason === "direct" || params.explicitReason === "trigger" ? params.explicitReason : null;
  if (!params.build) {
    return { ok: true, reason: explicit ?? "trigger" };
  }
  const schema = params.build.entryPointInputSchema ?? null;
  if (schema) {
    const validation = validateInputAgainstSchema(params.input, schema);
    if (!validation.ok) {
      return {
        ok: false,
        code: "invalid_input",
        message: `input does not match the flow's entryPoint schema: ${validation.errors.join("; ")}`,
      };
    }
    return { ok: true, reason: "direct" };
  }
  // No schema on the row, and the source says there should be one: this build
  // predates input prompting. Refuse rather than run the trigger branch, which
  // is what produced a green run that had done nothing (#590). The operator's
  // ruling: refuse rather than run the wrong branch.
  // Only a DIRECT start is refused. A trigger firing of the same build is not
  // broken and must not be: these flows have been running off their triggers
  // for months. Refusing them here
  // would take a legacy fleet offline to fix a UI affordance.
  if (explicit !== "trigger" && sourceDeclaresEntryPoint(params.build.flowPath)) {
    return {
      ok: false,
      code: "not_direct_callable",
      message:
        "this flow declares an '## Entry Point' but was built before input prompting existed, so the " +
        "artifact carries no schema to validate against and starting it would silently run its trigger " +
        "branch instead. Recompile the flow, then start it again.",
    };
  }
  if (Object.keys(params.input).length > 0) {
    return {
      ok: false,
      code: "not_direct_callable",
      message:
        "input was supplied but the flow's source has no '## Entry Point' section, so the artifact has no direct branch and the input would be dropped. Fire it via its trigger, or add an Entry Point and recompile.",
    };
  }
  // A caller cannot talk a trigger-only artifact into a direct branch it does
  // not have: that is the green-but-did-nothing shape this exists to remove.
  return { ok: true, reason: "trigger" };
}

/**
 * The RPC's gate, now a thin call into the ONE rule (#584). The body that used
 * to live here checked `required`, `type` and `additionalProperties` and
 * nothing else, so `enum`, `minimum` and `minLength` were declared by the
 * compiler and enforced by nobody -- and it did not apply `default`, which the
 * artifact did, so the same input was two different inputs depending on which
 * validator saw it first.
 *
 * The rule is plain `.mjs` because the artifact runtime is run by node and
 * cannot import TypeScript; `flowdown/runtime/js/entry-point-schema.d.mts`
 * gives it types here. Note what an edit to it reaches: this gate picks it up
 * at once, while a compiled artifact carries a vendored copy and adopts it on
 * rebuild. The gate standing in front of every start is what makes that safe.
 */
export function validateInputAgainstSchema(
  input: Record<string, unknown>,
  schema: Record<string, unknown>,
): { ok: true } | { ok: false; errors: string[] } {
  const result = checkEntryPointInput(input, schema);
  return result.ok ? { ok: true } : { ok: false, errors: result.errors };
}

// ---------------------------------------------------------------------------
// flow_describe — return a flow's call signature for consuming agents
// ---------------------------------------------------------------------------
// The discover-before-call surface for direct-invocation flows. Consuming
// agents call this BEFORE flow_runs_start so they know what `input` shape
// to build from the operator's natural-language request. Returns:
//   { name, description, triggers, entryPoint? }
// entryPoint is present iff the source FLOW.md declared a `## Entry Point`
// section. triggers is the manifest's triggerSubscriptions list (empty for
// direct-only flows).
//
// Pairs with flow_runs_start (the canonical invoke tool) — flow_describe
// shows the shape, flow_runs_start passes the typed input.

/**
 * Pull a named `## <Heading>` section body out of the flow's source FLOW.md.
 * Returns the prose between the heading and the next `##` heading (trimmed),
 * or "" if the file/section is missing. Used by flow_describe to surface
 * sections the manifest doesn't carry (the long Description, the Setup steps).
 */
function extractFlowMdSection(flowPath: string | null | undefined, heading: string): string {
  if (!flowPath || typeof flowPath !== "string") {
    return "";
  }
  try {
    const src = nodeFs.readFileSync(flowPath, "utf8");
    const safe = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^##\\s+${safe}\\s*$`, "im");
    const start = src.search(re);
    if (start < 0) {
      return "";
    }
    const afterHeading = src.indexOf("\n", start) + 1;
    if (afterHeading <= 0) {
      return "";
    }
    const rest = src.slice(afterHeading);
    const next = rest.search(/^##\s/m);
    return (next >= 0 ? rest.slice(0, next) : rest).trim();
  } catch {
    return "";
  }
}

export function createFlowDescribeTool() {
  return {
    name: "flow_describe",
    label: "Describe Flow",
    description:
      "Discover-before-call. Returns {flow: {name, description, longDescription, requirements, setup, " +
      "triggers, entryPoint?, directCallable, howToInvoke}}. `description` is the one-line tagline; " +
      "`longDescription` is the full `## Description` section (what the flow IS FOR, in the operator's own " +
      "words); `requirements` is the `## What This Process Needs` section (external dependencies the flow " +
      "expects to exist); `setup` is the `## Setup` section (plain-English instructions for YOU to follow " +
      "before the flow can run for the first time — e.g. \"collect the team's emails and add them to " +
      '`contact-list:team`"). If `setup` is non-empty, do those steps (or escalate to the operator) BEFORE ' +
      "calling flow_runs_start; otherwise the flow will park or fail on its first real run. Check " +
      "`directCallable` FIRST — if false, the flow can't be started via flow_runs_start with input; read " +
      "`howToInvoke` for what to do instead (usually: fire its trigger, or add a `## Entry Point` to the " +
      "FLOW.md and recompile). If true, `entryPoint.inputSchema` is the input contract and " +
      "`entryPoint.exampleCall` shows a natural-language model. Always run this before flow_runs_start on " +
      "a flow you haven't called this session. See the `flowdown-invoke` skill.",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName"],
      properties: {
        workspaceId: { type: "string", description: "Target workspace id." },
        flowName: {
          type: "string",
          description: "Flow name (matches the source FLOW.md directory).",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const workspaceId = optString(params.workspaceId);
      const flowName = optString(params.flowName);
      if (!workspaceId) {
        return err("missing_field", "workspaceId is required");
      }
      if (!flowName) {
        return err("missing_field", "flowName is required");
      }

      const build = getLatestSuccessfulFlowBuild({ workspaceId, flowName });
      if (!build) {
        return err("not_found", `No accepted build for ${workspaceId}/${flowName}`);
      }

      // Pull triggers + entryPoint metadata from compileReport (the manifest
      // we persisted at flow_build time). Fall back gracefully if anything's
      // missing — the response shape stays consistent.
      const report = (build as { compileReport?: unknown }).compileReport;
      const triggers =
        isPlainObject(report) && Array.isArray(report.triggerSubscriptions)
          ? (report.triggerSubscriptions as unknown[])
          : [];
      const description = isPlainObject(report) && typeof report.description === "string" ? report.description : "";
      const longDescription = extractFlowMdSection(build.flowPath, "Description");
      const setup = extractFlowMdSection(build.flowPath, "Setup");
      const requirements = extractFlowMdSection(build.flowPath, "What This Process Needs");
      const entryPoint = build.entryPointInputSchema
        ? {
            inputSchema: build.entryPointInputSchema,
            exampleCall:
              isPlainObject(report) &&
              isPlainObject(report.entryPoint) &&
              typeof report.entryPoint.exampleCall === "string"
                ? report.entryPoint.exampleCall
                : undefined,
          }
        : undefined;

      const directCallable = Boolean(entryPoint);
      const triggerKinds = triggers
        .map((t) => (isPlainObject(t) && typeof t.eventType === "string" ? t.eventType : null))
        .filter((t): t is string => t !== null);
      const howToInvoke = directCallable
        ? `Call flow_runs_start({workspaceId, flowName, input}) with input matching entryPoint.inputSchema. See the flowdown-invoke skill.`
        : triggerKinds.length > 0
          ? `Trigger-only — NOT callable via flow_runs_start with arbitrary input. Fire via its trigger: ${triggerKinds.join(", ")}. To make it direct-callable, add a ## Entry Point section to the FLOW.md and recompile.`
          : `No trigger declared and no ## Entry Point — flow cannot be invoked. Add either a ## Trigger or a ## Entry Point to the FLOW.md and recompile.`;

      return ok({
        flow: {
          name: build.flowName,
          workspaceId: build.workspaceId,
          flowPath: build.flowPath,
          buildId: build.id,
          sourceHash: build.sourceHash,
          shape: build.shape,
          description,
          longDescription,
          requirements,
          setup,
          triggers,
          ...(entryPoint ? { entryPoint } : {}),
          /** True iff this flow can be started directly via flow_runs_start with `input`. */
          directCallable,
          /** Plain-English guidance on how to fire this flow. */
          howToInvoke,
        },
      });
    },
  };
}

export function createFlowRunsGetTool() {
  return {
    name: "flow_runs_get",
    label: "Get Flow Run",
    description:
      "Look up a flow run by id. Returns status, terminalReason, output, and pause/wait state. Use to poll " +
      "after flow_runs_start, or to inspect why a run is suspended/failed. The runId comes from " +
      "flow_runs_start, flow_runs_list, or flow_build.acceptance.smokeRunId — NOT a flow_build_* id.",
    parameters: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description:
            "Run id from flow_runs_start / flow_runs_list / flow_build.acceptance.smokeRunId. " +
            "Not a flow_build_* id (those are build ids).",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const runId = optString(params.runId);
      if (!runId) {
        return err("missing_field", "runId is required");
      }
      if (runId.startsWith("flow_build_")) {
        return err(
          "wrong_id_kind",
          `'${runId}' is a build id, not a run id. Get the smoke run id from flow_build.acceptance.smokeRunId, or use flow_runs_list to find run ids.`,
        );
      }
      if (PLACEHOLDER_RUN_IDS.has(runId.toLowerCase())) {
        return err(
          "placeholder_id",
          `'${runId}' is a placeholder, not a real run id. To make sure a tool is attached, call tools_load({tools:["flow_runs_get"]}); don't invoke the tool with a fake id.`,
        );
      }
      const run = getRun(runId);
      if (!run) {
        return err("not_found", `Run ${runId} not found`);
      }
      return ok({
        run: {
          id: run.id,
          flowName: run.flowName,
          status: run.status,
          shape: run.shape,
          // runCode is the human-quotable reference (safe to surface). runKey
          // is the private secret and is deliberately NOT returned here.
          code: (run as { runCode?: string | null }).runCode ?? null,
          terminalReason: (run as { terminalReason?: string }).terminalReason ?? null,
          output: (run as { output?: unknown }).output ?? null,
          waitState: (run as { waitState?: unknown }).waitState ?? null,
          startedAt: run.startedAt,
          completedAt: (run as { completedAt?: string }).completedAt ?? null,
          agentId: run.agentId,
          workspaceId: run.workspaceId,
        },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// flow_runs_list
// ---------------------------------------------------------------------------

export function createFlowRunsListTool() {
  return {
    name: "flow_runs_list",
    label: "List Flow Runs",
    description:
      "List recent flow runs, most recent first. Filter by workspaceId / flowName / status " +
      "(single string or array). Default limit 50, max 500. Use to find a run id when " +
      "debugging ('which runs of zendesk-draft-replies failed in the last hour?'), then " +
      "follow up with flow_runs_get / flow_runs_events for detail. A stored row that cannot " +
      "be read is skipped and counted as `skippedUnreadable` rather than failing the page.",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "Filter by workspace id." },
        flowName: { type: "string", description: "Filter by flow name (kebab-case)." },
        status: {
          oneOf: [
            {
              type: "string",
              enum: ["running", "suspended", "awaiting_child", "completed", "failed", "stopped", "cancelled"],
            },
            {
              type: "array",
              items: {
                type: "string",
                enum: ["running", "suspended", "awaiting_child", "completed", "failed", "stopped", "cancelled"],
              },
            },
          ],
          description: "Single status or array of statuses (OR'd).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: `Max rows (default 50). A larger value is served clamped to ${RUN_LIST_LIMIT_MAX}, not refused. Zero or negative is refused.`,
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Pagination offset (default 0). Negative is refused.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const workspaceId = optString(params.workspaceId) || undefined;
        const flowName = optString(params.flowName) || undefined;
        const status = params.status as FlowRunStatus | FlowRunStatus[] | undefined;
        const limit = readPagingBound(params.limit, "limit", 1, RUN_LIST_LIMIT_MAX);
        if (!limit.ok) {
          return err("invalid_param", limit.message);
        }
        const offset = readPagingBound(params.offset, "offset", 0, Number.MAX_SAFE_INTEGER);
        if (!offset.ok) {
          return err("invalid_param", offset.message);
        }
        // A stored row whose JSON cannot be parsed is skipped, not fatal: int-9
        // (abnormality 4) found ONE truncated payload on mai making every page
        // of 400 rows or more answer `list_failed`. The page a caller can be
        // served is served, and the count of what it is missing rides with it
        // -- a short page nobody was told about is the fault this surface has
        // already been fixed for once.
        const unreadable: UnreadableRun[] = [];
        const runs = listRuns({
          workspaceId,
          flowName,
          status,
          limit: limit.value,
          offset: offset.value,
          onUnreadableRun: (skipped) => unreadable.push(skipped),
        });
        return ok({
          count: runs.length,
          ...(unreadable.length > 0 ? { skippedUnreadable: unreadable.length } : {}),
          runs: runs.map((r) => ({
            id: r.id,
            flowName: r.flowName,
            workspaceId: r.workspaceId,
            status: r.status,
            terminalReason: (r as { terminalReason?: string }).terminalReason ?? null,
            startedAt: r.startedAt,
            completedAt: (r as { completedAt?: string }).completedAt ?? null,
            eventCount: (r as { eventCount?: number }).eventCount ?? 0,
            errorCount: (r as { errorCount?: number }).errorCount ?? 0,
          })),
        });
      } catch (e) {
        return err("list_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_runs_clear
// ---------------------------------------------------------------------------

export function createFlowRunsClearTool() {
  return {
    name: "flow_runs_clear",
    label: "Clear Flow Run History",
    description:
      "Delete TERMINAL flow run history (and its events) to reclaim space / cut noise. " +
      "Filter by workspaceId (required), flowName, status, and/or olderThanMs. Running, " +
      "suspended and awaiting_child runs are NEVER deleted (reported as `skipped`). " +
      "Returns {deleted, skipped, eventsDeleted, waitsDeleted}. Examples: clear all of a " +
      "flow's failed runs -> {workspaceId, flowName, status:'failed'}; trim history older " +
      "than 7 days -> {workspaceId, olderThanMs: 604800000}.",
    parameters: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace id to clear runs for (required, to avoid cross-workspace wipes).",
        },
        flowName: {
          type: "string",
          description: "Restrict to one flow (kebab-case). Omit to clear across all flows in the workspace.",
        },
        status: {
          oneOf: [
            { type: "string", enum: ["completed", "failed", "stopped", "cancelled"] },
            {
              type: "array",
              items: { type: "string", enum: ["completed", "failed", "stopped", "cancelled"] },
            },
          ],
          description: "Restrict to these terminal statuses. Non-terminal statuses are ignored.",
        },
        olderThanMs: {
          type: "number",
          description: "Only clear runs older than this many ms (by completedAt, fallback startedAt).",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const workspaceId = optString(params.workspaceId) || undefined;
        if (!workspaceId) {
          return err("missing_param", "workspaceId is required for flow_runs_clear");
        }
        const flowName = optString(params.flowName) || undefined;
        const status = params.status as FlowRunStatus | FlowRunStatus[] | undefined;
        const olderThanMs = typeof params.olderThanMs === "number" ? params.olderThanMs : undefined;
        const result = clearRuns({ workspaceId, flowName, status, olderThanMs });
        return ok({
          ...result,
          message:
            `Cleared ${result.deleted} terminal run(s) (${result.eventsDeleted} events, ${result.waitsDeleted} waits).` +
            (result.skipped > 0 ? ` Left ${result.skipped} non-terminal run(s) untouched.` : ""),
        });
      } catch (e) {
        return err("clear_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_runs_events
// ---------------------------------------------------------------------------

export function createFlowRunsEventsTool() {
  return {
    name: "flow_runs_events",
    label: "List Flow Run Events",
    description:
      "List the event timeline for a single flow run (same data the UI shows under 'Events'). " +
      "Use after flow_runs_list / flow_runs_get to inspect what actually happened: " +
      "artifact_started/failed, runtime_log (with level info/warn/error in payload.level), " +
      "ask_human, healing_requested, etc. Optional filters: `since` (ms timestamp), " +
      "`kinds` (array of event kinds to include), `limit` (default 1000, max 10000).",
    parameters: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Flow run id." },
        since: { type: "number", description: "Optional ms-since-epoch lower bound." },
        kinds: {
          type: "array",
          items: { type: "string" },
          description: "Optional event-kind filter (e.g. ['runtime_log','artifact_failed','healing_requested']).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: `Max events (default 1000). A larger value is served clamped to ${EVENT_LIST_LIMIT_MAX}, not refused. Zero or negative is refused.`,
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const runId = optString(params.runId);
        if (!runId) {
          return err("missing_field", "runId is required");
        }
        const limit = readPagingBound(params.limit, "limit", 1, EVENT_LIST_LIMIT_MAX);
        if (!limit.ok) {
          return err("invalid_param", limit.message);
        }
        const events = listEvents({
          runId,
          since: typeof params.since === "number" ? params.since : undefined,
          kinds: Array.isArray(params.kinds) ? (params.kinds as FlowEventKind[]) : undefined,
          limit: limit.value,
        });
        return ok({ runId, count: events.length, events: events.map(maskFlowEventForResponse) });
      } catch (e) {
        return err("events_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_runs_tree
// ---------------------------------------------------------------------------

export function createFlowRunsTreeTool() {
  return {
    name: "flow_runs_tree",
    label: "Flow Run Tree (parent + children)",
    description:
      "Walk the parent/child relationships from a root run id. Returns every related run " +
      "(parent + descendants via parentRunId) plus their combined event stream. Use when a " +
      "flow spawns sub-runs via RUN FLOW / ask_flow and you need the whole story.",
    parameters: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Root run id to walk from." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const runId = optString(params.runId);
        if (!runId) {
          return err("missing_field", "runId is required");
        }
        const tree = maskFlowRunTreeForResponse(getRunTree(runId));
        return ok({ runId, runCount: tree.runs.length, eventCount: tree.events.length, ...tree });
      } catch (e) {
        return err("tree_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

function optString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
