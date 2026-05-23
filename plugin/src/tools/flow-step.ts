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
 * Steps that need suspension (WAIT / ASK OPERATOR), a sub-flow (RUN FLOW), an
 * async job (RUN JOB), or a delayed retry can't be driven inline — the tool
 * returns `{ escalate: true }` pointing at the state-machine shape (compile it
 * and run via flow_runs_start), which owns suspend/resume, operator waits,
 * timers, and sub-flows.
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
import { workspaceFindByLocalPath, workspaceGet } from "./workspace-manager.js";
import type { ParsedFlow, FlowStep, FlowBranchInfo } from "../../../flowdown/lib/types.js";

// ---------------------------------------------------------------------------
// Tool schema
// ---------------------------------------------------------------------------

export const FlowStepInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["start", "complete", "fail", "branch", "stop", "return"],
      description:
        "start: begin a flow, returns the first step briefing. " +
        "complete: current step done, returns next step. " +
        "branch: current step done via a specific IF/ELSE branch. " +
        "fail: current step failed, engine resolves ON ERROR or RETRY. " +
        "return: flow completed successfully with a result. " +
        "stop: terminate the flow (error or abort).",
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
      description:
        "For 'branch': which branch was taken (from the branches map in the step briefing).",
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

interface InlineRun {
  id: string;
  flow: ParsedFlow;
  flowFileContent: string;
  inputs: Record<string, unknown>;
  currentStepIndex: number;
  stepResults: Record<string, unknown>;   // step name → result
  stepAttempts: Record<string, number>;   // step name → attempt count
  status: "running" | "completed" | "stopped" | "failed";
  startedAt: string;
}

/** Session-scoped runs. These live only for the duration of the process. */
const activeRuns = new Map<string, InlineRun>();

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export function createFlowStepTool(workspaceDir: string, _agentId: string) {
  return {
    name: "flow_step",
    label: "Flow Step",
    description:
      "Walk through a Flowdown flow step by step in your current session. " +
      "Call with action:'start' to begin, then action:'complete' (or 'branch'/'fail') " +
      "after each step. The engine resolves branching and returns the next step briefing " +
      "with body, hints, notes, error handling, and scope guidance. " +
      "This is the llm-stepped shape: you do each step, the harness keeps you on " +
      "rails and in order. For flows with WAITs, operator gates, sub-flows, or " +
      "delayed retries, escalate to the state-machine shape (compile it, run via " +
      "flow_runs_start).",
    parameters: FlowStepInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as string;

      try {
        switch (action) {
          case "start":
            return await handleStart(params, workspaceDir);
          case "complete":
          case "branch":
            return handleAdvance(params);
          case "fail":
            return handleFail(params);
          case "return":
            return handleReturn(params);
          case "stop":
            return handleStop(params);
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
) {
  const flowName = typeof params.flowName === "string" ? params.flowName : "";
  if (!flowName) return err("missing_flow_name", "flowName is required for start.");

  const inputs = (params.inputs as Record<string, unknown> | undefined) ?? {};

  // Resolve the flow's workspace. Normally the calling agent's workspaceDir
  // locates it (an agent walks a flow in its own workspace). An explicit
  // `workspaceId` (id or slug) overrides — so the loop can be driven from a
  // context without an agent workspace (cross-workspace, or a test harness),
  // mirroring flow_runs_start's workspaceId param.
  const explicitWorkspaceId = typeof params.workspaceId === "string" ? params.workspaceId.trim() : "";
  const workspace = explicitWorkspaceId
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
        "This flow uses features the inline stepper cannot do (suspension, " +
        "operator waits, sub-flows, or delayed retries). Re-author it as " +
        "`shape: state-machine` (compiled — it owns suspend/resume, operator " +
        "gates, timers, and sub-flows) and run it via flow_runs_start.",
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
  };
  activeRuns.set(runId, run);

  return ok(buildStepBriefing(run));
}

function handleAdvance(params: Record<string, unknown>) {
  const run = getRunOrFail(params);
  if ("error" in run) return run;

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
    activeRuns.delete(run.id);
    return ok({
      status: "completed",
      message: "Flow completed -- all steps done.",
      results: run.stepResults,
    });
  }

  if (nextIndex === -1) {
    // STOP was reached
    run.status = "stopped";
    activeRuns.delete(run.id);
    return ok({
      status: "stopped",
      message: "Flow stopped (STOP keyword reached).",
      results: run.stepResults,
    });
  }

  if (nextIndex === -2) {
    // RETURN was reached (handled in handleReturn, but can also come from branch actions)
    run.status = "completed";
    activeRuns.delete(run.id);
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
        `Step "${nextStep.name}" requires ${stepEscalation}. ` +
        "The inline stepper can't do this — re-author the flow as " +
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
  if ("error" in run) return run;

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
    activeRuns.delete(run.id);
    return ok({
      status: "failed",
      step: currentStep.name,
      failure: reason,
      flowErrorHandler: run.flow.onFlowError,
      guidance:
        "No step-level ON ERROR. The flow-level error handler applies. " +
        "Follow its instructions.",
      results: run.stepResults,
    });
  }

  // No error handling at all
  run.status = "failed";
  activeRuns.delete(run.id);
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
  if ("error" in run) return run;

  const result = params.result ?? null;
  run.status = "completed";
  activeRuns.delete(run.id);
  return ok({
    status: "completed",
    message: "Flow completed via RETURN.",
    output: result,
    results: run.stepResults,
  });
}

function handleStop(params: Record<string, unknown>) {
  const run = getRunOrFail(params);
  if ("error" in run) return run;

  const reason = typeof params.reason === "string" ? params.reason : "stopped by agent";
  run.status = "stopped";
  activeRuns.delete(run.id);
  return ok({
    status: "stopped",
    reason,
    results: run.stepResults,
  });
}

// ---------------------------------------------------------------------------
// Step briefing builder -- the core of the "co-pilot" experience
// ---------------------------------------------------------------------------

function buildStepBriefing(run: InlineRun) {
  const step = run.flow.steps[run.currentStepIndex];
  const totalSteps = run.flow.steps.length;
  const stepNumber = run.currentStepIndex + 1;

  // Branch map for IF/ELSE steps
  const branches = buildBranchMap(step);

  // What the next step is (for scope guidance)
  const nextStep =
    run.currentStepIndex + 1 < totalSteps
      ? run.flow.steps[run.currentStepIndex + 1]
      : null;

  // ON ERROR handler for this step
  const onError = step.keywords.ON_ERROR.length > 0
    ? step.keywords.ON_ERROR.map((k) => k.handler ?? k.text).join("\n")
    : null;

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
    ...(Object.keys(run.stepResults).length > 0
      ? { previousResults: run.stepResults }
      : {}),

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
    branches.map((b) => [
      b.id,
      b.kind === "ELSE" ? "ELSE (default)" : `${b.kind}: ${b.condition ?? ""}`,
    ]),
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
    if (reason) return `Step "${step.name}": ${reason}`;
  }
  return null;
}

function checkStepForEscalation(step: FlowStep): string | null {
  if (step.keywords.WAIT.length > 0) return "WAIT (requires suspension)";
  if (step.keywords.ASK_OPERATOR.length > 0) return "ASK OPERATOR (requires operator wait)";
  if (step.keywords.RUN_FLOW.length > 0) return "RUN FLOW (requires sub-flow management)";
  if (step.keywords.RUN_JOB.length > 0) return "RUN JOB (requires async job management)";
  // RETRY with delays needs timer management
  for (const r of step.keywords.RETRY) {
    if (r.delayMs && r.delayMs > 0) return "RETRY with delay (requires timer)";
  }
  return null;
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
export function resolveNext(
  run: InlineRun,
  currentStep: FlowStep,
  branchId?: string,
): number | null {
  const allBranches = buildBranchMap(currentStep) ?? [];

  if (branchId) {
    // A branch was taken -- only scan within that branch's line range.
    // Never fall through to global keyword checks (they include keywords
    // from branches the agent did NOT take).
    const branch = allBranches.find((b) => b.id === branchId);
    if (branch) {
      const branchBody = currentStep.bodyLines
        .filter((l) => l.lineNum >= branch.startLine && l.lineNum <= branch.endLine)
        .map((l) => l.text)
        .join("\n");
      if (/\*\*STOP\*\*/.test(branchBody)) return -1;
      if (/\*\*RETURN\*\*/.test(branchBody)) return -2;
      const gotoMatch = branchBody.match(/\*\*GOTO\*\*\s+(.+?)(?:\s*$|\s*\n)/m);
      if (gotoMatch) {
        const target = gotoMatch[1].trim().replace(/[`*]/g, "");
        const targetIndex = run.flow.steps.findIndex(
          (s) => s.name.toLowerCase() === target.toLowerCase(),
        );
        if (targetIndex >= 0) return targetIndex;
      }
    }
  } else {
    // No branch was taken. Only follow keywords at root level -- exclude
    // anything inside an IF/ELSE branch body (only fires when that branch
    // is taken via action:'branch') or inside a blockquote (ON ERROR /
    // ON TIMEOUT handler, routed via handleFail instead).
    const branchRanges = allBranches.map((b) => ({ start: b.startLine, end: b.endLine }));
    const isActive = (kw: { line: number; blockquote: boolean }) =>
      !kw.blockquote && !branchRanges.some((r) => kw.line >= r.start && kw.line <= r.end);

    for (const kw of currentStep.keywords.GOTO) {
      if (isActive(kw) && kw.target) {
        const targetIndex = run.flow.steps.findIndex(
          (s) => s.name.toLowerCase() === kw.target!.toLowerCase(),
        );
        if (targetIndex >= 0) return targetIndex;
      }
    }
    if (currentStep.keywords.STOP.some(isActive)) return -1;
    if (currentStep.keywords.RETURN.some(isActive)) return -2;
  }

  // Default: advance to next step
  const nextIndex = run.currentStepIndex + 1;
  return nextIndex < run.flow.steps.length ? nextIndex : null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getRunOrFail(params: Record<string, unknown>): InlineRun | { error: string; content: unknown[] } {
  const runId = typeof params.runId === "string" ? params.runId : "";
  if (!runId) return err("missing_run_id", "runId is required for this action.") as any;
  const run = activeRuns.get(runId);
  if (!run) return err("run_not_found", `No active inline run with id ${runId}.`) as any;
  return run;
}

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function err(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}
