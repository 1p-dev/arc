/**
 * Flowdown `flow_step` tool -- the llm-stepped shape (inline pull-model).
 *
 * The LLM drives a flow step by step within its own session, but a harness
 * owns control flow: it resolves IF/ELSE/GOTO/RETRY and returns the next step
 * with a structured briefing (body, branches, previousResults, and a `scope`
 * that says "focus on X, do NOT do Y yet" — the anti-drift core). The LLM does
 * the work and reports the outcome; it NEVER picks the next step. This is the
 * v6 llm-stepped shape (`shape: llm-stepped`) — the middle ground between the
 * compiled state-machine shape and the free-driving agent shape.
 *
 * The driver is a full agent (the "conductor" model — see
 * private-repo/1p/plans/flowdown-v6/sections/07-conductor.md), so ASK OPERATOR / RUN JOB / RUN FLOW are
 * done INLINE, best-effort. Only genuinely durable timers that can't survive a
 * single session — a delayed RETRY, or a standalone WAIT ("wait N hours/days",
 * not the reply-wait after an ASK OPERATOR) — return `{ escalate: true }`
 * pointing at the state-machine shape (compile it, run via flow_runs_start),
 * which owns durable suspend/resume and timers.
 *
 * Lifecycle:
 *   flow_step({ action: "start", flowName, inputs })
 *     → returns first step briefing
 *   flow_step({ action: "complete", runId, result })
 *     → returns next step briefing (or terminal status)
 *   flow_step({ action: "fail", runId, reason })
 *     → returns ON ERROR step or escalation
 *   flow_step({ action: "branch", runId, branchId, result })
 *     → resolves IF/ELSE, returns next step
 *   flow_step({ action: "stop", runId, reason })
 *     → terminates the flow
 *   flow_step({ action: "return", runId, result })
 *     → completes the flow with output
 *
 */

import { randomUUID } from "crypto";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { resolveFlow } from "../../../flowdown/lib/resolver.js";
import { buildBranchMap } from "../../../flowdown/lib/stateMachine.js";
import { resolveNextIndex, escalationFor } from "../../../flowdown/lib/stepper.js";
import type { ParsedFlow, FlowStep, FlowBranchInfo } from "../../../flowdown/lib/types.js";
import { publishEvent } from "../../../flowdown/runtime/event-bus.js";
import { listAsks, markCompleted } from "../../../flowdown/runtime/pending-asks.js";
import { getRun } from "../../../flowdown/store/runs.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { requireWorkspaceAccess, type WorkspaceCallerContext } from "../../../workspaces/access.js";
import { workspaceFindByLocalPath, workspaceGet } from "../../../workspaces/manager.js";

// ---------------------------------------------------------------------------
// Tool schema
// ---------------------------------------------------------------------------

export const FlowStepInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["start", "complete", "fail", "branch", "stop", "return", "whereami"],
      description:
        "start: begin a flow, returns the first step briefing. " +
        "complete: current step done, returns next step. " +
        "branch: current step done via a specific IF/ELSE branch. " +
        "fail: current step failed, engine resolves ON ERROR or RETRY. " +
        "return: flow completed successfully with a result. " +
        "stop: terminate the flow (error or abort). " +
        "whereami: re-inject the CURRENT step in full (call this whenever you've " +
        "lost the thread or aren't sure what step you're on — it does not advance).",
    },
    flowName: {
      type: "string",
      description:
        "For 'start': flow name from its # Flow heading, or a workspace-relative path. " +
        "Resolved in the caller's workspace.",
    },
    workspaceId: {
      type: "string",
      description:
        "For 'start': optional workspace id or slug to resolve the flow in. Defaults to the calling agent's workspace.",
    },
    inputs: {
      type: "object",
      description: "For 'start': inputs to pass to the flow's ## Inputs section.",
      additionalProperties: true,
    },
    runId: {
      type: "string",
      description: "For all actions except 'start': the run ID returned by the start call.",
    },
    result: {
      description:
        "For 'complete', 'branch', or 'return': the outcome of the current step. " +
        "A short summary of what happened and any outputs.",
    },
    branchId: {
      type: "string",
      description: "For 'branch': which branch was taken (from the branches map in the step briefing).",
    },
    reason: {
      type: "string",
      description: "For 'fail' or 'stop': what went wrong.",
    },
  },
};

// ---------------------------------------------------------------------------
// In-memory run state (lightweight, session-scoped)
// ---------------------------------------------------------------------------

interface StepShow {
  lastFullTurn: number; // run.turn when this step was last injected in FULL
  lastFullAt: number; // Date.now() when last injected in full
  visits: number; // how many times we've briefed this step
}

interface InlineRun {
  id: string;
  flow: ParsedFlow;
  flowFileContent: string;
  inputs: Record<string, unknown>;
  currentStepIndex: number;
  stepResults: Record<string, unknown>; // step name → result
  stepAttempts: Record<string, number>; // step name → attempt count
  status: "running" | "completed" | "stopped" | "failed";
  startedAt: string;
  turn: number; // monotonic briefing counter (proxy for "text passed")
  stepShows: Record<string, StepShow>; // step name → when it was last shown in full
}

// The conductor keeps the agent in sync without re-priming every step. A step is
// injected in FULL the first time it's reached; on a tight re-loop it's a TERSE
// pointer ("do step <heading>") because the agent just saw it; once enough has
// happened (intervening steps OR wall-clock) it's re-injected in full to re-anchor.
// See private-repo/1p/plans/flowdown-v6/sections/07-conductor.md. Both thresholds are deliberately loose —
// this is a drift nudge, not a guarantee.
const RESHOW_AFTER_STEPS = 3; // re-show full after this many intervening briefings
const RESHOW_AFTER_MS = 2 * 60_000; // ...or this much wall-clock since the last full show

/**
 * Process-scoped runs. They live only for the duration of the process -- but
 * they must live ONCE in it.
 *
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime this module is
 * evaluated a second time in a graph of its own: `register-agent-tools.ts`
 * builds the tool through `player-one/plugin-sdk/player-one-flowdown-tools` while the
 * runtime's own callers reach it directly. A module-scoped Map would split into
 * two, and the split is silent in the worst way: `start` mints a runId against
 * one map and the agent's next `complete` looks it up in the other, finds
 * nothing, and answers as though the run had been forgotten -- an agent told to
 * begin again halfway through a flow it was walking correctly.
 *
 * One map, on a global symbol, proved from both graphs by
 * `player-one-flowdown-tools.plugin-graph-singleton.test.ts`.
 */
const ACTIVE_RUNS_KEY = Symbol.for("player-one.flowdown.tools.flow-step.active-runs");

function activeRunMap(): Map<string, InlineRun> {
  return resolveGlobalSingleton(ACTIVE_RUNS_KEY, () => new Map<string, InlineRun>());
}

/**
 * Kept OFF the seam and out of the product: `vi.resetModules()` hands a test a
 * fresh module but the SAME singleton, so a suite that needs an empty map needs
 * an explicit way to ask for one.
 */
export function clearActiveFlowStepRunsForTests(): void {
  activeRunMap().clear();
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export function createFlowStepTool(
  workspaceDir: string,
  agentId: string,
  sessionKey?: string,
  callerContext: WorkspaceCallerContext = { agentId, sessionKey },
) {
  return {
    name: "flow_step",
    label: "Flow Step",
    description:
      "Walk through a Flowdown flow step by step in your current session. " +
      "Call with action:'start' to begin, then action:'complete' (or 'branch'/'fail') " +
      "after each step. The engine resolves branching and returns the next step briefing " +
      "with body, hints, notes, error handling, and scope guidance. " +
      "This is the llm-stepped shape (the conductor): you do each step inline — " +
      "including ASK OPERATOR / RUN JOB / RUN FLOW, best-effort — and the harness " +
      "keeps you in sync and in order. Lost the thread? action:'whereami' re-shows " +
      "the current step. Only a durable timer (a delayed RETRY, or a standalone " +
      "WAIT) escalates to the state-machine shape (compile it, run via flow_runs_start).",
    parameters: FlowStepInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as string;

      try {
        // Conductor mode: a real spawned llm-stepped run (the conductor backbone)
        // reports its step outcomes through flow_step too, but its control loop
        // lives in the spawned process, not the in-memory `activeRuns` map. Route
        // the report to complete the conductor's open ask, which resumes it onto
        // the next step. `start` is never conductor-routed — a conductor run begins
        // via flow_runs_start (it spawns the backbone and injects step 1).
        if (action !== "start" && isConductorRun(params)) {
          return handleConductorReport(action, params);
        }
        switch (action) {
          case "start":
            return await handleStart(params, workspaceDir, callerContext);
          case "complete":
          case "branch":
            return handleAdvance(params);
          case "fail":
            return handleFail(params);
          case "return":
            return handleReturn(params);
          case "stop":
            return handleStop(params);
          case "whereami":
            return handleWhereAmI(params);
          default:
            return err("invalid_action", `Unknown action: ${action}`);
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return err("internal_error", msg);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Action handlers
// ---------------------------------------------------------------------------

async function handleStart(
  params: Record<string, unknown>,
  workspaceDir: string,
  callerContext: WorkspaceCallerContext,
) {
  const flowName = typeof params.flowName === "string" ? params.flowName : "";
  if (!flowName) {
    return err("missing_flow_name", "flowName is required for start.");
  }

  const inputs = (params.inputs as Record<string, unknown> | undefined) ?? {};

  // Resolve the flow's workspace. Normally the calling agent's workspaceDir
  // locates it (an agent walks a flow in its own workspace). An explicit
  // `workspaceId` (id or slug) overrides — so the loop can be driven from a
  // context without an agent workspace (cross-workspace, or a test harness),
  // mirroring flow_runs_start's workspaceId param.
  const explicitWorkspaceId = typeof params.workspaceId === "string" ? params.workspaceId.trim() : "";
  let workspace = explicitWorkspaceId
    ? await workspaceGet(explicitWorkspaceId)
    : await workspaceFindByLocalPath(workspaceDir);
  if (!workspace) {
    return err(
      "workspace_not_found",
      explicitWorkspaceId
        ? `No workspace '${explicitWorkspaceId}'.`
        : `No workspace registered for ${workspaceDir}. Pass workspaceId to target one explicitly.`,
    );
  }
  try {
    workspace = (await requireWorkspaceAccess(workspace.id, callerContext, "use")).workspace;
  } catch (error) {
    return err("workspace_access_denied", (error as Error).message);
  }

  const entry = resolveFlow(flowName, {
    workspaceLocalPath: workspace.localPath,
    workspaceId: workspace.id,
  });
  if (!entry) {
    return err("flow_not_found", `Could not find flow "${flowName}" in workspace.`);
  }

  const content = nodeFs.readFileSync(entry.path, "utf-8");
  const flow = parseFlow(content, nodePath.basename(entry.path));

  if (!flow.steps.length) {
    return err("empty_flow", "Flow has no steps.");
  }

  // Check for features that need engine mode
  const escalation = checkForEscalation(flow);
  if (escalation) {
    return ok({
      escalate: true,
      reason: escalation,
      recommendation:
        "This flow has a durable timer the inline conductor can't run (a delayed " +
        "RETRY, or a standalone WAIT/timer). Re-author it as `shape: state-machine` " +
        "(compiled — it owns durable suspend/resume and timers) and run it via " +
        "flow_runs_start. (ASK OPERATOR / RUN JOB / RUN FLOW do NOT need this — do " +
        "those inline.)",
      flowName: flow.name,
    });
  }

  const runId = `inline_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const run: InlineRun = {
    id: runId,
    flow,
    flowFileContent: content,
    inputs,
    currentStepIndex: 0,
    stepResults: {},
    stepAttempts: {},
    status: "running",
    startedAt: new Date().toISOString(),
    turn: 0,
    stepShows: {},
  };
  activeRunMap().set(runId, run);

  return ok(buildStepBriefing(run));
}

function handleAdvance(params: Record<string, unknown>) {
  const run = getRunOrFail(params);
  if ("error" in run) {
    return run.result;
  }

  const currentStep = run.flow.steps[run.currentStepIndex];
  const result = params.result ?? null;
  const branchId = typeof params.branchId === "string" ? params.branchId : undefined;

  // Record the result
  run.stepResults[currentStep.name] = result;

  // Resolve next step
  const nextIndex = resolveNext(run, currentStep, branchId);
  if (nextIndex === null) {
    // Flow completed naturally (fell off the end)
    run.status = "completed";
    activeRunMap().delete(run.id);
    return ok({
      status: "completed",
      message: "Flow completed -- all steps done.",
      results: run.stepResults,
    });
  }

  if (nextIndex === -1) {
    // STOP was reached
    run.status = "stopped";
    activeRunMap().delete(run.id);
    return ok({
      status: "stopped",
      message: "Flow stopped (STOP keyword reached).",
      results: run.stepResults,
    });
  }

  if (nextIndex === -2) {
    // RETURN was reached (handled in handleReturn, but can also come from branch actions)
    run.status = "completed";
    activeRunMap().delete(run.id);
    return ok({
      status: "completed",
      message: "Flow completed via RETURN.",
      results: run.stepResults,
    });
  }

  // Check if the next step needs escalation
  const nextStep = run.flow.steps[nextIndex];
  const stepEscalation = checkStepForEscalation(nextStep);
  if (stepEscalation) {
    return ok({
      escalate: true,
      reason: stepEscalation,
      recommendation:
        `Step "${nextStep.name}" needs ${stepEscalation}. ` +
        "The inline conductor can't run a durable timer — re-author the flow as " +
        "`shape: state-machine` and run it via flow_runs_start.",
      currentResults: run.stepResults,
      runId: run.id,
    });
  }

  run.currentStepIndex = nextIndex;
  return ok(buildStepBriefing(run));
}

function handleFail(params: Record<string, unknown>) {
  const run = getRunOrFail(params);
  if ("error" in run) {
    return run.result;
  }

  const currentStep = run.flow.steps[run.currentStepIndex];
  const reason = typeof params.reason === "string" ? params.reason : "unknown error";
  const attempts = (run.stepAttempts[currentStep.name] ?? 0) + 1;
  run.stepAttempts[currentStep.name] = attempts;

  // Check for RETRY budget
  const retryKeywords = currentStep.keywords.RETRY;
  if (retryKeywords.length > 0) {
    const maxRetries = retryKeywords[0].maxCount ?? 3;
    if (attempts <= maxRetries) {
      return ok({
        ...buildStepBriefing(run),
        retry: true,
        attempt: attempts,
        maxAttempts: maxRetries,
        previousFailure: reason,
        guidance: `This step failed: "${reason}". You have ${maxRetries - attempts} retries left. Try again.`,
      });
    }
  }

  // Check for ON ERROR handler
  const onErrorKeywords = currentStep.keywords.ON_ERROR;
  if (onErrorKeywords.length > 0) {
    return ok({
      errorHandler: true,
      step: currentStep.name,
      failure: reason,
      handler: onErrorKeywords[0].handler ?? onErrorKeywords[0].text,
      guidance:
        `Step "${currentStep.name}" failed: "${reason}". ` +
        "The ON ERROR handler says what to do next. Follow it, then call " +
        "flow_step with action:'complete' to move on.",
      runId: run.id,
    });
  }

  // Check for flow-level error handler
  if (run.flow.onFlowError) {
    run.status = "failed";
    activeRunMap().delete(run.id);
    return ok({
      status: "failed",
      step: currentStep.name,
      failure: reason,
      flowErrorHandler: run.flow.onFlowError,
      guidance: "No step-level ON ERROR. The flow-level error handler applies. Follow its instructions.",
      results: run.stepResults,
    });
  }

  // No error handling at all
  run.status = "failed";
  activeRunMap().delete(run.id);
  return ok({
    status: "failed",
    step: currentStep.name,
    failure: reason,
    guidance: "Step failed with no error handler. The flow has terminated.",
    results: run.stepResults,
  });
}

function handleReturn(params: Record<string, unknown>) {
  const run = getRunOrFail(params);
  if ("error" in run) {
    return run.result;
  }

  const result = params.result ?? null;
  run.status = "completed";
  activeRunMap().delete(run.id);
  return ok({
    status: "completed",
    message: "Flow completed via RETURN.",
    output: result,
    results: run.stepResults,
  });
}

function handleStop(params: Record<string, unknown>) {
  const run = getRunOrFail(params);
  if ("error" in run) {
    return run.result;
  }

  const reason = typeof params.reason === "string" ? params.reason : "stopped by agent";
  run.status = "stopped";
  activeRunMap().delete(run.id);
  return ok({
    status: "stopped",
    reason,
    results: run.stepResults,
  });
}

/**
 * Re-inject the current step in FULL without advancing — the agent's "I've lost
 * the thread, remind me" lever (the refresh half of the conductor's sheepdog).
 * Forces a full briefing regardless of the terse/stale heuristics.
 */
function handleWhereAmI(params: Record<string, unknown>) {
  const run = getRunOrFail(params);
  if ("error" in run) {
    return run.result;
  }
  return ok(buildStepBriefing(run, { forceFull: true }));
}

// ---------------------------------------------------------------------------
// Step briefing builder -- the core of the "co-pilot" experience
// ---------------------------------------------------------------------------

function buildStepBriefing(run: InlineRun, opts: { forceFull?: boolean } = {}) {
  // Each briefing is a "turn" — our proxy for how much text has gone by. Decide
  // full vs terse from the current step's show history (see RESHOW_* + conductor.md).
  run.turn += 1;
  const step = run.flow.steps[run.currentStepIndex];
  const totalSteps = run.flow.steps.length;
  const stepNumber = run.currentStepIndex + 1;
  const branches = buildBranchMap(step);
  const nextStep = run.currentStepIndex + 1 < totalSteps ? run.flow.steps[run.currentStepIndex + 1] : null;

  const prior = run.stepShows[step.name];
  const stale =
    !prior || run.turn - prior.lastFullTurn >= RESHOW_AFTER_STEPS || Date.now() - prior.lastFullAt >= RESHOW_AFTER_MS;
  const showFull = opts.forceFull || stale;

  run.stepShows[step.name] = {
    lastFullTurn: showFull ? run.turn : (prior?.lastFullTurn ?? run.turn),
    lastFullAt: showFull ? Date.now() : (prior?.lastFullAt ?? Date.now()),
    visits: (prior?.visits ?? 0) + 1,
  };

  // TERSE: a tight re-loop on a step the agent just saw. Inject a pointer by
  // heading (the unique addressing key), not the body — it still carries branch
  // ids so the agent can report a branch, and the scope guard so it stays put.
  if (!showFull) {
    return {
      runId: run.id,
      status: "running",
      progress: `Step ${stepNumber} of ${totalSteps}`,
      step: step.name,
      reminder:
        `Do step "${step.name}"${step.hint ? ` — ${step.hint}` : ""}. ` +
        "(You already have the full step above; call flow_step with action:'whereami' if you need it re-shown.)",
      ...(branches ? { branches: formatBranches(branches) } : {}),
      scope: buildScopeGuidance(step, nextStep, branches),
    };
  }

  // FULL: first reach of a step, or a re-anchor after enough has happened.
  const onError =
    step.keywords.ON_ERROR.length > 0 ? step.keywords.ON_ERROR.map((k) => k.handler ?? k.text).join("\n") : null;

  const briefing: Record<string, unknown> = {
    runId: run.id,
    status: "running",

    // Progress
    progress: `Step ${stepNumber} of ${totalSteps}`,
    step: step.name,

    // What to do
    body: step.body,

    // Advisory content
    ...(step.hint ? { hint: step.hint } : {}),
    ...(step.notes ? { notes: step.notes } : {}),
    ...(step.contextSkills.length > 0 ? { skills: step.contextSkills } : {}),

    // Error handling
    ...(onError ? { onError } : {}),

    // Branching
    ...(branches ? { branches: formatBranches(branches) } : {}),

    // Context from previous steps
    ...(Object.keys(run.stepResults).length > 0 ? { previousResults: run.stepResults } : {}),

    // Inputs
    ...(Object.keys(run.inputs).length > 0 ? { inputs: run.inputs } : {}),

    // Scope guidance -- keep the LLM focused
    scope: buildScopeGuidance(step, nextStep, branches),
  };

  return briefing;
}

function buildScopeGuidance(
  currentStep: FlowStep,
  nextStep: FlowStep | null,
  branches: FlowBranchInfo[] | null,
): string {
  const parts: string[] = [];

  parts.push(`Focus on: "${currentStep.name}".`);

  if (branches && branches.length > 0) {
    parts.push(
      "This step has branching (IF/ELSE). Evaluate the condition, " +
        "take the matching branch, then call flow_step with action:'branch' " +
        "and the branchId from the branches map.",
    );
  }

  if (nextStep) {
    parts.push(
      `Do NOT do "${nextStep.name}" yet -- that is the next step. ` +
        "Complete this step first, then call flow_step to advance.",
    );
  } else {
    parts.push(
      "This is the last step. When done, call flow_step with " +
        "action:'complete' (or action:'return' with a final result).",
    );
  }

  return parts.join(" ");
}

function formatBranches(branches: FlowBranchInfo[]) {
  return Object.fromEntries(
    branches.map((b) => [b.id, b.kind === "ELSE" ? "ELSE (default)" : `${b.kind}: ${b.condition ?? ""}`]),
  );
}

// ---------------------------------------------------------------------------
// Flow resolution and escalation checks
// ---------------------------------------------------------------------------

/**
 * Check the whole flow for features that need engine mode.
 * Returns a reason string if escalation is needed, null if inline is fine.
 *
 * This is advisory -- the LLM has already read the flow and made a
 * judgement call. This is a safety net, not a gate.
 */
function checkForEscalation(flow: ParsedFlow): string | null {
  for (const step of flow.steps) {
    const reason = checkStepForEscalation(step);
    if (reason) {
      return `Step "${step.name}": ${reason}`;
    }
  }
  return null;
}

// Delegates to the shared stepper core (flowdown/lib/stepper) so the inline tool
// and the conductor backbone escalate identically. See conductor.md.
function checkStepForEscalation(step: FlowStep): string | null {
  return escalationFor(step);
}

/**
 * Resolve the next step index after completing the current one.
 * Returns:
 *   number >= 0: the next step index
 *   null: flow completed (end of steps)
 *   -1: STOP
 *   -2: RETURN
 *
 * Terminator keywords (STOP, RETURN, GOTO) are only followed when they
 * are on the active execution path:
 *   - With branchId: scan only within that branch's line range.
 *   - Without branchId: skip keywords that live inside an IF/ELSE branch
 *     body OR inside a blockquote. Blockquote keywords belong to
 *     `> **ON ERROR:**` / `> **ON TIMEOUT:**` handlers, which only fire
 *     on the error/timeout path (routed separately via `handleFail`).
 */
// Thin wrapper over the shared stepper core (flowdown/lib/stepper). Kept on the
// InlineRun shape for the inline tool + its unit test; the conductor backbone calls
// resolveNextIndex directly with its persisted position.
export function resolveNext(run: InlineRun, currentStep: FlowStep, branchId?: string): number | null {
  return resolveNextIndex(run.flow.steps, run.currentStepIndex, currentStep, branchId);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A failed run lookup, carrying the refusal the caller must return.
 *
 * The `error` key is the SENTINEL the five callers test for, and it is why this
 * is a wrapper rather than `err()` directly: `err()` returns the MCP envelope
 * `{content:[...]}` with no top-level `error`, so `"error" in run` was always
 * false, the envelope was used AS the run, and `run.flow` threw. Both refusals
 * below were unreachable and every one of them surfaced as `internal_error`
 * with a TypeError message -- which is what an agent got for any run this
 * process no longer holds, i.e. every run after a runtime restart.
 *
 * `result` is exactly what `err()` produced before, so the bytes on the wire
 * for these two refusals are the ones the tool has always meant to send.
 */
type RunLookupFailure = { error: string; result: ReturnType<typeof err> };

function lookupFailed(code: string, message: string): RunLookupFailure {
  return { error: code, result: err(code, message) };
}

function getRunOrFail(params: Record<string, unknown>): InlineRun | RunLookupFailure {
  const runId = typeof params.runId === "string" ? params.runId : "";
  if (!runId) {
    return lookupFailed("missing_run_id", "runId is required for this action.");
  }
  const run = activeRunMap().get(runId);
  if (!run) {
    return lookupFailed("run_not_found", `No active inline run with id ${runId}.`);
  }
  return run;
}

// ---------------------------------------------------------------------------
// Conductor mode — report into a spawned llm-stepped run (the conductor backbone)
// ---------------------------------------------------------------------------

/**
 * True when `runId` names a spawned llm-stepped (conductor) run rather than an
 * in-memory inline run. Inline runs live only in `activeRuns` (id `inline_*`);
 * conductor runs are real `flow_runs` rows with shape `llm-stepped`. We match on
 * the shape so a stray state-machine runId is never treated as a conductor.
 */
function isConductorRun(params: Record<string, unknown>): boolean {
  const runId = typeof params.runId === "string" ? params.runId : "";
  if (!runId || activeRunMap().has(runId)) {
    return false;
  }
  const run = getRun(runId);
  return !!run && (run as { shape?: string }).shape === "llm-stepped";
}

/**
 * Complete the conductor's open ask with the driver's report, which resumes the
 * spawned backbone onto the next step (the same markCompleted + publish
 * ask.completed path an inbound reply / flow_response takes). The conductor's
 * resume handler reads `action` (complete | branch | fail | return | stop),
 * `result`, `branchId`, and `reason` from the payload. `whereami` is NOT
 * completed (it would be read as an advance) — the conductor owns the briefing,
 * so a refresh would need a re-inject, which is not yet wired in conductor mode.
 */
function handleConductorReport(action: string, params: Record<string, unknown>) {
  const runId = typeof params.runId === "string" ? params.runId : "";
  const run = getRun(runId);
  if (!run) {
    return err("run_not_found", `No flow run '${runId}'.`);
  }

  if (action === "whereami") {
    return ok({
      runId,
      conductor: true,
      note: "whereami is not wired in conductor mode yet. The current step was injected into your session; re-read the latest flow message there.",
    });
  }

  const terminal = new Set(["completed", "timed_out", "cancelled", "failed"]);
  const open = listAsks({ ownerRunId: runId }).filter((a) => !terminal.has(a.status));
  const ask = open[0] ?? null;
  if (!ask) {
    return err(
      "no_open_step",
      `Run '${runId}' has no open step awaiting a report (it may have finished or not yet injected).`,
    );
  }

  const payload: Record<string, unknown> = {
    action, // complete | branch | fail | return | stop — read by the conductor's resume
    result: params.result ?? null,
    ...(typeof params.branchId === "string" ? { branchId: params.branchId } : {}),
    ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
    via: "flow_step",
    receivedAt: new Date().toISOString(),
  };

  markCompleted(ask.correlationId, payload);
  publishEvent({
    type: "ask.completed",
    source: "tool:flow_step",
    correlationId: ask.correlationId,
    payload,
  });

  return ok({ runId, conductor: true, reported: action, correlationId: ask.correlationId });
}

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function err(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}
