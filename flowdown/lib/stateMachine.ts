/**
 * Flowdown execution engine -- pure state machine.
 *
 * This module does NOT touch the database, NOT dispatch to agents, and
 * NOT emit domain events. It takes a run plus an incoming event and
 * returns a PlannedTransition: the new snapshot plus the audit events.
 *
 * The engine orchestrator (engine.ts) wraps every mutation with a
 * transactional applyTransition from flowRegistry.
 *
 * See planning/flowdown/BUILD-PLAN-ENGINE.md (State machine section).
 */

import { randomUUID } from "crypto";
import type {
  FlowRun,
  FlowStep,
  FlowStepState,
  FlowEventKind,
  FlowWaitState,
  ParsedFlow,
  FlowBranchInfo,
} from "./types.js";

/** A single event to append as part of one transition. */
export interface PendingEvent {
  kind: FlowEventKind;
  step?: string | null;
  attemptNo?: number | null;
  dispatchId?: string | null;
  payload?: unknown;
  triggeredBy?: string | null;
}

/**
 * A planned state transition: the mutated run snapshot plus the events
 * to append. The orchestrator writes both in one SQLite transaction.
 */
export interface PlannedTransition {
  runAfter: FlowRun;
  events: PendingEvent[];
  /** Signal to the orchestrator that the dispatch layer should act:
   *  - `dispatch`: send `runAfter.currentStep` with `runAfter.activeDispatchId` to the agent
   *  - `spawnChild`: a RUN FLOW was resolved; spawn a child run (see childSpawnRequest)
   *  - `scheduleTimer`: register a timer for waitState.expiresAt
   *  - `none`: terminal transition, nothing else to do (except cascade-cancel which the orchestrator does)
   */
  followUp: FollowUp;
  cancelled?: boolean;
}

export type FollowUp =
  | { kind: "none" }
  | { kind: "dispatch" }
  | { kind: "scheduleTimer"; wakeAtMs: number }
  | {
      kind: "spawnChild";
      childFlowName: string;
      inputs: Record<string, unknown>;
      callerStep: string;
    };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A unique, human-readable dispatch token. */
export function newDispatchId(): string {
  return `d_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** Clone a run (shallow -- we mutate sub-fields by replacement, not in place). */
function cloneRun(run: FlowRun): FlowRun {
  return {
    ...run,
    inputs: { ...run.inputs },
    steps: Object.fromEntries(Object.entries(run.steps).map(([k, v]) => [k, { ...v }])),
    runScratchpadPath: run.runScratchpadPath ?? null,
    runScratchpadUpdatedAt: run.runScratchpadUpdatedAt ?? null,
    waitState: run.waitState ? { ...run.waitState } : null,
    triggeredBy: { ...run.triggeredBy },
  };
}

function terminal(status: FlowRun["status"]): boolean {
  return status === "completed" || status === "failed"
    || status === "stopped" || status === "cancelled";
}

/** Extract a RETRY directive from a step body -- budget + delay. */
interface RetryDirective {
  budget: number;
  delayMs: number;
}

function getRetryDirective(step: FlowStep): RetryDirective | null {
  const retries = step.keywords.RETRY;
  if (!retries || retries.length === 0) return null;
  // Use the first RETRY entry (one retry clause per step in practice)
  const r = retries[0];
  if (r.maxCount == null) return null;
  return {
    budget: r.maxCount,
    delayMs: r.delayMs ?? 0,
  };
}

/** Find a step by name. */
function findStep(flow: ParsedFlow, name: string): FlowStep | null {
  return flow.steps.find((s) => s.name === name) ?? null;
}

/** The document-order successor of `stepName`, or null if there isn't one. */
function nextStepInDocOrder(flow: ParsedFlow, stepName: string): FlowStep | null {
  const idx = flow.steps.findIndex((s) => s.name === stepName);
  if (idx < 0) return null;
  if (idx + 1 >= flow.steps.length) return null;
  return flow.steps[idx + 1];
}

// ---------------------------------------------------------------------------
// Branch map derivation
// ---------------------------------------------------------------------------

/**
 * Build a stable branch map for a step that has IF/ELSE IF/ELSE. This is
 * what the dispatch context ships to the agent so it can report
 * `branchId: "b0"` without guessing at free text.
 *
 * We use the order of branch keywords in the step's body as the id source:
 *   IF     -> b0
 *   ELSE IF -> b1
 *   ELSE IF -> b2
 *   ELSE   -> else
 *
 * Steps without any branch keywords return null.
 */
export function buildBranchMap(step: FlowStep): FlowBranchInfo[] | null {
  // Collect all branch-opener keywords in appearance order.
  type Opener = { kind: "IF" | "ELSE_IF" | "ELSE"; condition?: string; line: number };
  const openers: Opener[] = [];
  for (const ifKw of step.keywords.IF) {
    openers.push({ kind: "IF", condition: ifKw.condition, line: ifKw.line });
  }
  for (const elifKw of step.keywords.ELSE_IF) {
    openers.push({ kind: "ELSE_IF", condition: elifKw.condition, line: elifKw.line });
  }
  for (const elseKw of step.keywords.ELSE) {
    openers.push({ kind: "ELSE", line: elseKw.line });
  }
  if (openers.length === 0) return null;

  // Sort by line number so the branch ids reflect document order.
  openers.sort((a, b) => a.line - b.line);

  let nextIfIndex = 0;
  const branches: FlowBranchInfo[] = [];
  for (let i = 0; i < openers.length; i++) {
    const cur = openers[i];
    const next = openers[i + 1];
    const startLine = cur.line;
    const endLine = next ? next.line - 1 : step.lineEnd;
    let id: string;
    if (cur.kind === "ELSE") {
      id = "else";
    } else {
      id = `b${nextIfIndex++}`;
    }
    branches.push({ id, kind: cur.kind, condition: cur.condition, startLine, endLine });
  }
  return branches;
}

/**
 * Scan a branch body for a top-level GOTO target step name, if any.
 * Used after `complete` with a branchId to determine where control flows.
 * Returns the referenced step name (via the branch's first GOTO keyword
 * whose line is inside the branch) or null.
 */
export function gotoTargetInBranch(step: FlowStep, branchInfo: FlowBranchInfo): string | null {
  for (const goto of step.keywords.GOTO) {
    if (
      goto.line >= branchInfo.startLine
      && goto.line <= branchInfo.endLine
      && isExecutableGotoKeyword(goto)
      && !isNestedUnderDifferentBranch(step, branchInfo, goto.line)
    ) {
      return (goto.target as string) || null;
    }
  }
  return null;
}

function isNestedUnderDifferentBranch(step: FlowStep, branchInfo: FlowBranchInfo, line: number): boolean {
  const branchOpeners = [
    ...step.keywords.IF,
    ...step.keywords.ELSE_IF,
    ...step.keywords.ELSE,
  ]
    .filter((kw) => kw.line >= branchInfo.startLine && kw.line <= branchInfo.endLine)
    .sort((a, b) => a.line - b.line);
  for (const opener of branchOpeners) {
    if (opener.line === branchInfo.startLine) continue;
    if (opener.line < line) return true;
  }
  return false;
}

/** Find a top-level GOTO in a step body (outside any branch). */
export function topLevelGotoTarget(step: FlowStep): string | null {
  const branches = buildBranchMap(step);
  for (const goto of step.keywords.GOTO) {
    if (
      isExecutableGotoKeyword(goto)
      && (!branches || branches.every((b) => goto.line < b.startLine || goto.line > b.endLine))
    ) {
      return (goto.target as string) || null;
    }
  }
  return null;
}

function isExecutableGotoKeyword(goto: { text: string; blockquote: boolean }): boolean {
  if (goto.blockquote) return false;
  const stripped = goto.text
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/\*\*/g, "")
    .trim();
  return /^GOTO\b/i.test(stripped);
}

/** Find a RUN FLOW target inside a step body. v1: the first one we see. */
export function firstRunFlowTarget(step: FlowStep): string | null {
  const rf = step.keywords.RUN_FLOW;
  if (!rf || rf.length === 0) return null;
  return (rf[0].target as string) || null;
}

// ---------------------------------------------------------------------------
// Next-step resolution
// ---------------------------------------------------------------------------

/**
 * After `complete` on `currentStep`, figure out what to do next.
 * Returns one of:
 *   - { kind: "dispatch", nextStep }: advance to another step
 *   - { kind: "spawnChild", child }: RUN FLOW was in the body/branch
 *   - { kind: "terminal" }: end of flow, implicit RETURN
 */
type NextAction =
  | { kind: "dispatch"; nextStep: FlowStep }
  | { kind: "spawnChild"; childFlowName: string; inputs: Record<string, unknown>; afterStep: FlowStep | null }
  | { kind: "terminal" };

export function resolveNextAction(
  flow: ParsedFlow,
  currentStepName: string,
  branchId: string | null,
  completeResult: unknown,
): NextAction {
  const step = findStep(flow, currentStepName);
  if (!step) return { kind: "terminal" };

  // 1. Did the LLM pack runFlowInputs into its result? Then spawn a child.
  // Tolerate a JSON string result -- some LLMs return JSON as a string
  // instead of as an object; parse it before the shape check so we don't
  // miss a sub-flow spawn because of how the result was serialised.
  const resultObj = asObjectResult(completeResult);
  if (resultObj && "runFlowInputs" in resultObj) {
    const runFlowTarget = firstRunFlowTarget(step);
    if (runFlowTarget) {
      const inputs = resultObj.runFlowInputs as Record<string, unknown>;
      return {
        kind: "spawnChild",
        childFlowName: runFlowTarget,
        inputs: inputs ?? {},
        afterStep: null, // parent will resume at next step after child returns
      };
    }
  }

  // 2. If a branchId was given, check for a GOTO inside the branch.
  if (branchId) {
    const branches = buildBranchMap(step);
    const branch = branches?.find((b) => b.id === branchId);
    if (branch) {
      const target = gotoTargetInBranch(step, branch);
      if (target) {
        const targetStep = findStep(flow, target);
        if (targetStep) return { kind: "dispatch", nextStep: targetStep };
      }
    }
  }

  // 3. Top-level GOTO in the step body.
  const topGoto = topLevelGotoTarget(step);
  if (topGoto) {
    const targetStep = findStep(flow, topGoto);
    if (targetStep) return { kind: "dispatch", nextStep: targetStep };
  }

  // 4. Sequential fall-through.
  const next = nextStepInDocOrder(flow, currentStepName);
  if (next) return { kind: "dispatch", nextStep: next };

  // 5. End of flow -- implicit RETURN.
  return { kind: "terminal" };
}

// ---------------------------------------------------------------------------
// Transition planners: one per flow_state action + wake paths
// ---------------------------------------------------------------------------

/** Initial dispatch of the very first step after run creation. */
export function planInitialDispatch(run: FlowRun, flow: ParsedFlow): PlannedTransition {
  const after = cloneRun(run);
  const first = flow.steps[0];
  if (!first) {
    // Empty flow -- complete immediately with undefined output.
    after.status = "completed";
    after.completedAt = new Date().toISOString();
    return {
      runAfter: after,
      events: [
        { kind: "run_started" },
        { kind: "run_completed", payload: { reason: "empty_flow" } },
      ],
      followUp: { kind: "none" },
    };
  }
  const dispatchId = newDispatchId();
  after.currentStep = first.name;
  after.activeDispatchId = dispatchId;
  after.currentAttempt = 1;
  after.steps[first.name] = {
    name: first.name,
    status: "running",
    attempts: 1,
    activeDispatchId: dispatchId,
    lastAttemptAt: Date.now(),
  };
  return {
    runAfter: after,
    events: [
      { kind: "run_started", triggeredBy: run.triggeredBy.kind },
      { kind: "step_dispatched", step: first.name, attemptNo: 1, dispatchId },
    ],
    followUp: { kind: "dispatch" },
  };
}

export interface FlowStateComplete {
  action: "complete";
  dispatchId: string;
  branchId?: string;
  result?: unknown;
  runScratchpad?: unknown;
}

export interface FlowStateFail {
  action: "fail";
  dispatchId: string;
  reason: string;
  retry?: boolean;
  runScratchpad?: unknown;
}

export interface FlowStateWait {
  action: "wait";
  dispatchId: string;
  waitFor: string;
  timeoutMs?: number;
  question?: string;
  runScratchpad?: unknown;
}

export interface FlowStateReturn {
  action: "return";
  dispatchId: string;
  result?: unknown;
}

export interface FlowStateStop {
  action: "stop";
  dispatchId: string;
  reason: string;
}

export interface FlowStateLog {
  action: "log";
  dispatchId: string;
  message: string;
}

export type FlowStateCall =
  | FlowStateComplete
  | FlowStateFail
  | FlowStateWait
  | FlowStateReturn
  | FlowStateStop
  | FlowStateLog;

/**
 * Plan the transition for a `flow_state` call. Assumes `runId + dispatchId`
 * have already been validated by the caller against the latest snapshot.
 *
 * The caller also passes the parsed flow so we can resolve next steps.
 */
export function planFlowStateCall(
  run: FlowRun,
  flow: ParsedFlow,
  call: FlowStateCall,
): PlannedTransition {
  const after = cloneRun(run);
  const currentStepName = after.currentStep;
  if (!currentStepName) {
    throw new Error("flow_state called on a run with no currentStep");
  }

  switch (call.action) {
    case "complete":
      return planComplete(after, flow, currentStepName, call);
    case "fail":
      return planFail(after, flow, currentStepName, call);
    case "wait":
      return planWait(after, currentStepName, call);
    case "return":
      return planReturn(after, currentStepName, call);
    case "stop":
      return planStop(after, currentStepName, call);
    case "log":
      return {
        runAfter: after,
        events: [{ kind: "engine_log", step: currentStepName, payload: { message: call.message } }],
        followUp: { kind: "none" },
      };
  }
}

function planComplete(
  after: FlowRun,
  flow: ParsedFlow,
  currentStepName: string,
  call: FlowStateComplete,
): PlannedTransition {
  const events: PendingEvent[] = [];

  const stepState = after.steps[currentStepName];
  if (stepState) {
    stepState.status = "completed";
    stepState.latestResult = call.result;
    if (call.runScratchpad !== undefined) {
      after.runScratchpadUpdatedAt = new Date().toISOString();
    }
  }
  if (call.runScratchpad !== undefined) {
    (after as FlowRun & { runScratchpad?: unknown }).runScratchpad = call.runScratchpad;
  }

  if (call.branchId) {
    events.push({ kind: "branch_taken", step: currentStepName, payload: { branchId: call.branchId } });
  }
  events.push({ kind: "step_completed", step: currentStepName, payload: { result: call.result } });

  const next = resolveNextAction(flow, currentStepName, call.branchId ?? null, call.result);

  if (next.kind === "terminal") {
    after.status = "completed";
    after.currentStep = null;
    after.activeDispatchId = null;
    after.completedAt = new Date().toISOString();
    after.output = call.result;
    events.push({ kind: "run_completed", payload: { result: call.result } });
    return { runAfter: after, events, followUp: { kind: "none" } };
  }

  if (next.kind === "spawnChild") {
    after.status = "awaiting_child";
    after.waitState = {
      kind: "child",
      reason: currentStepName,
      startedAt: Date.now(),
    };
    events.push({
      kind: "subflow_started",
      step: currentStepName,
      payload: { childFlowName: next.childFlowName },
    });
    return {
      runAfter: after,
      events,
      followUp: {
        kind: "spawnChild",
        childFlowName: next.childFlowName,
        inputs: next.inputs,
        callerStep: currentStepName,
      },
    };
  }

  // Dispatch the next step
  const dispatchId = newDispatchId();
  const nextStep = next.nextStep;
  const isSelfDispatch = nextStep.name === currentStepName;
  after.currentStep = nextStep.name;
  after.activeDispatchId = dispatchId;
  after.currentAttempt = 1;
  if (isSelfDispatch && stepState) {
    stepState.status = "running";
    stepState.attempts += 1;
    stepState.activeDispatchId = dispatchId;
    stepState.lastAttemptAt = Date.now();
  } else {
    after.steps[nextStep.name] = {
      name: nextStep.name,
      status: "running",
      attempts: 1,
      activeDispatchId: dispatchId,
      lastAttemptAt: Date.now(),
    };
  }

  // If we followed a top-level GOTO, log it
  if (!call.branchId) {
    const topGoto = topLevelGotoTarget(findStep(flow, currentStepName)!);
    if (topGoto === nextStep.name) {
      events.push({
        kind: "goto_followed",
        step: currentStepName,
        payload: { from: currentStepName, to: nextStep.name },
      });
    }
  } else {
    // Followed a GOTO from inside a branch
    const step = findStep(flow, currentStepName)!;
    const branches = buildBranchMap(step);
    const branch = branches?.find((b) => b.id === call.branchId);
    if (branch && gotoTargetInBranch(step, branch) === nextStep.name) {
      events.push({
        kind: "goto_followed",
        step: currentStepName,
        payload: { from: currentStepName, to: nextStep.name, branchId: call.branchId },
      });
    }
  }

  events.push({
    kind: "step_dispatched",
    step: nextStep.name,
    attemptNo: 1,
    dispatchId,
  });
  return { runAfter: after, events, followUp: { kind: "dispatch" } };
}

function planFail(
  after: FlowRun,
  flow: ParsedFlow,
  currentStepName: string,
  call: FlowStateFail,
): PlannedTransition {
  const events: PendingEvent[] = [];

  const stepDef = findStep(flow, currentStepName);
  const stepState = after.steps[currentStepName];
  if (!stepState || !stepDef) {
    throw new Error(`planFail: step not found: ${currentStepName}`);
  }

  // Persist scratchpad so the LLM can see it on the retry dispatch
  if (call.runScratchpad !== undefined) {
    (after as FlowRun & { runScratchpad?: unknown }).runScratchpad = call.runScratchpad;
    after.runScratchpadUpdatedAt = new Date().toISOString();
  }
  stepState.latestFailure = call.reason;
  stepState.status = "failed";
  after.errorCount += 1;

  const retryBudget = getRetryDirective(stepDef);
  const retryOk = (call.retry ?? true) && retryBudget != null;
  const attemptsSoFar = stepState.attempts;

  events.push({
    kind: "step_failed",
    step: currentStepName,
    attemptNo: attemptsSoFar,
    payload: { reason: call.reason, retry: call.retry ?? true },
  });

  if (retryOk && attemptsSoFar < retryBudget!.budget + 1) {
    // There is budget remaining. Schedule the next attempt.
    after.retryCount += 1;

    if (retryBudget!.delayMs > 0) {
      // Suspend for the delay and wake via timer
      const expiresAt = Date.now() + retryBudget!.delayMs;
      after.status = "suspended";
      after.activeDispatchId = null;
      after.waitState = {
        kind: "timer",
        reason: "retry_delay",
        startedAt: Date.now(),
        expiresAt,
      };
      events.push({
        kind: "step_retried",
        step: currentStepName,
        payload: { delayMs: retryBudget!.delayMs, nextAttemptNo: attemptsSoFar + 1 },
      });
      events.push({
        kind: "wait_started",
        step: currentStepName,
        payload: { waitFor: "retry_delay", timeoutMs: retryBudget!.delayMs },
      });
      return {
        runAfter: after,
        events,
        followUp: { kind: "scheduleTimer", wakeAtMs: expiresAt },
      };
    }

    // Immediate retry: fresh dispatchId, attempt++
    const dispatchId = newDispatchId();
    stepState.status = "running";
    stepState.attempts = attemptsSoFar + 1;
    stepState.activeDispatchId = dispatchId;
    stepState.lastAttemptAt = Date.now();
    after.currentAttempt = attemptsSoFar + 1;
    after.activeDispatchId = dispatchId;
    events.push({
      kind: "step_retried",
      step: currentStepName,
      payload: { nextAttemptNo: attemptsSoFar + 1 },
    });
    events.push({
      kind: "step_dispatched",
      step: currentStepName,
      attemptNo: attemptsSoFar + 1,
      dispatchId,
    });
    return { runAfter: after, events, followUp: { kind: "dispatch" } };
  }

  // No retry budget, or retry: false, or exhausted. Handle the error.
  if (stepDef.keywords.ON_ERROR.length > 0) {
    // Step-level ON ERROR -- v1 treats this as "the error is handled; log
    // and fall through to the next step sequentially". More sophisticated
    // handling (operator-prompt / STOP / retry injection) can be added later.
    events.push({
      kind: "error_handled",
      step: currentStepName,
      payload: { reason: call.reason, handler: "step_on_error" },
    });
    const next = nextStepInDocOrder(flow, currentStepName);
    if (next) {
      const dispatchId = newDispatchId();
      after.currentStep = next.name;
      after.activeDispatchId = dispatchId;
      after.currentAttempt = 1;
      after.steps[next.name] = {
        name: next.name,
        status: "running",
        attempts: 1,
        activeDispatchId: dispatchId,
        lastAttemptAt: Date.now(),
      };
      events.push({
        kind: "step_dispatched",
        step: next.name,
        attemptNo: 1,
        dispatchId,
      });
      return { runAfter: after, events, followUp: { kind: "dispatch" } };
    }
    // End of flow
    after.status = "completed";
    after.currentStep = null;
    after.activeDispatchId = null;
    after.completedAt = new Date().toISOString();
    events.push({ kind: "run_completed", payload: { reason: "error_handled_at_end" } });
    return { runAfter: after, events, followUp: { kind: "none" } };
  }

  // No step-level handler. Fire flow-level On Flow Error if the flow has one.
  if (flow.onFlowError) {
    events.push({
      kind: "error_handled",
      step: currentStepName,
      payload: { reason: call.reason, handler: "flow_level" },
    });
    after.status = "failed";
    after.currentStep = null;
    after.activeDispatchId = null;
    after.completedAt = new Date().toISOString();
    after.terminalReason = call.reason;
    events.push({ kind: "run_failed", payload: { reason: call.reason } });
    return { runAfter: after, events, followUp: { kind: "none" } };
  }

  // Completely unhandled.
  after.status = "failed";
  after.currentStep = null;
  after.activeDispatchId = null;
  after.completedAt = new Date().toISOString();
  after.terminalReason = call.reason;
  events.push({ kind: "run_failed", payload: { reason: call.reason, unhandled: true } });
  return { runAfter: after, events, followUp: { kind: "none" } };
}

function planWait(
  after: FlowRun,
  currentStepName: string,
  call: FlowStateWait,
): PlannedTransition {
  const events: PendingEvent[] = [];
  const stepState = after.steps[currentStepName];
  if (stepState) {
    stepState.status = "waiting";
  }
  if (call.runScratchpad !== undefined) {
    (after as FlowRun & { runScratchpad?: unknown }).runScratchpad = call.runScratchpad;
    after.runScratchpadUpdatedAt = new Date().toISOString();
  }

  const expiresAt = call.timeoutMs ? Date.now() + call.timeoutMs : undefined;

  let waitKind: FlowWaitState["kind"];
  if (call.waitFor === "operator_response") waitKind = "operator";
  else waitKind = "timer";

  after.status = "suspended";
  // Note: activeDispatchId stays set -- the LLM's dispatchId is still the
  // one that will be matched when the wake re-dispatches the same step.
  after.waitState = {
    kind: waitKind,
    reason: call.waitFor,
    startedAt: Date.now(),
    expiresAt,
    prompt: call.question
      ? { kind: "text", question: call.question }
      : undefined,
  };

  if (waitKind === "operator") {
    events.push({
      kind: "operator_prompted",
      step: currentStepName,
      payload: { question: call.question, timeoutMs: call.timeoutMs },
    });
  }
  events.push({
    kind: "wait_started",
    step: currentStepName,
    payload: { waitFor: call.waitFor, timeoutMs: call.timeoutMs },
  });

  const followUp: FollowUp = expiresAt != null
    ? { kind: "scheduleTimer", wakeAtMs: expiresAt }
    : { kind: "none" };

  return { runAfter: after, events, followUp };
}

function planReturn(
  after: FlowRun,
  currentStepName: string,
  call: FlowStateReturn,
): PlannedTransition {
  const events: PendingEvent[] = [];
  const stepState = after.steps[currentStepName];
  if (stepState) {
    stepState.status = "completed";
    stepState.latestResult = call.result;
  }
  after.status = "completed";
  after.currentStep = null;
  after.activeDispatchId = null;
  after.completedAt = new Date().toISOString();
  after.output = call.result;
  events.push({ kind: "step_completed", step: currentStepName, payload: { result: call.result } });
  events.push({ kind: "run_completed", payload: { result: call.result } });
  return { runAfter: after, events, followUp: { kind: "none" } };
}

function planStop(
  after: FlowRun,
  currentStepName: string,
  call: FlowStateStop,
): PlannedTransition {
  const events: PendingEvent[] = [];
  const stepState = after.steps[currentStepName];
  if (stepState) {
    stepState.status = "completed";
  }
  after.status = "stopped";
  after.currentStep = null;
  after.activeDispatchId = null;
  after.completedAt = new Date().toISOString();
  after.terminalReason = call.reason;
  events.push({ kind: "step_completed", step: currentStepName, payload: { stopped: true } });
  events.push({ kind: "run_stopped", payload: { reason: call.reason } });
  return { runAfter: after, events, followUp: { kind: "none" } };
}

// ---------------------------------------------------------------------------
// Wake paths
// ---------------------------------------------------------------------------

/**
 * Wake a suspended run because a timer fired. Re-dispatches the same step
 * with a fresh dispatchId (and incremented attempt count for retry-delay
 * waits).
 */
export function planTimerWake(run: FlowRun, flow: ParsedFlow): PlannedTransition {
  const after = cloneRun(run);
  const events: PendingEvent[] = [];
  const stepName = after.currentStep;
  if (!stepName || after.status !== "suspended" || !after.waitState) {
    throw new Error("planTimerWake: run is not in a suspended state");
  }
  const isRetryDelay = after.waitState.reason === "retry_delay";
  const step = findStep(flow, stepName);
  if (!step) throw new Error(`planTimerWake: step not found: ${stepName}`);

  const dispatchId = newDispatchId();
  const prevAttempts = after.steps[stepName]?.attempts ?? 0;
  const nextAttemptNo = isRetryDelay ? prevAttempts + 1 : prevAttempts;

  after.status = "running";
  after.activeDispatchId = dispatchId;
  after.currentAttempt = nextAttemptNo;
  after.waitState = null;
  if (after.steps[stepName]) {
    after.steps[stepName].status = "running";
    after.steps[stepName].attempts = nextAttemptNo;
    after.steps[stepName].activeDispatchId = dispatchId;
    after.steps[stepName].lastAttemptAt = Date.now();
  }

  events.push({ kind: "wait_woken", step: stepName, payload: { reason: run.waitState!.reason } });
  events.push({
    kind: "step_dispatched",
    step: stepName,
    attemptNo: nextAttemptNo,
    dispatchId,
  });
  return { runAfter: after, events, followUp: { kind: "dispatch" } };
}

/**
 * Wake a suspended run because the operator responded. Re-dispatches the
 * same step with the response injected into the run scratchpad under
 * `__operatorResponse`, and a fresh dispatchId.
 *
 * The dispatch.ts context builder picks up `operatorResponse` from
 * `run.waitState.response` BEFORE we clear waitState -- nothing lost.
 */
/**
 * Coerce whatever the LLM stored as a run scratchpad into a plain object so
 * that layering (e.g. __operatorResponse on resume) doesn't shred a
 * string or array via spread. Accepts:
 *   - object -> used as-is
 *   - JSON string that parses to an object -> parsed
 *   - anything else (number, array, string, null, undefined) -> wrapped
 *     under `_prev` so the executor can still see the previous value
 *     without losing it.
 */
/**
 * Normalise a `result` value into a plain object so downstream shape
 * checks (`runFlowInputs`, keyed reads) behave the same whether the LLM
 * returned an object or a JSON string. Non-object, non-string values
 * return null so callers can tell the result is not keyed.
 */
function asObjectResult(result: unknown): Record<string, unknown> | null {
  if (result == null) return null;
  if (typeof result === "object" && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  if (typeof result === "string") {
    try {
      const parsed = JSON.parse(result);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON -- treat as an opaque scalar.
    }
  }
  return null;
}

function coerceScratchpadToObject(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { _prev: parsed };
    } catch {
      return { _prev: raw };
    }
  }
  return { _prev: raw };
}

export function planOperatorResponse(
  run: FlowRun,
  flow: ParsedFlow,
  response: string,
): PlannedTransition {
  if (run.status !== "suspended" || run.waitState?.kind !== "operator") {
    throw new Error("planOperatorResponse: run is not awaiting an operator");
  }
  const after = cloneRun(run);
  const events: PendingEvent[] = [];
  const stepName = after.currentStep!;
  const step = findStep(flow, stepName);
  if (!step) throw new Error(`planOperatorResponse: step not found: ${stepName}`);

  const dispatchId = newDispatchId();
  const prevAttempts = after.steps[stepName]?.attempts ?? 0;

  // Store the response on the run scratchpad so it is visible to the next
  // dispatch context via operatorResponse.
  {
    const raw = (after as FlowRun & { runScratchpad?: unknown }).runScratchpad;
    const scratch = coerceScratchpadToObject(raw);
    (after as FlowRun & { runScratchpad?: unknown }).runScratchpad = { ...scratch, __operatorResponse: response };
    after.runScratchpadUpdatedAt = new Date().toISOString();
  }
  if (after.steps[stepName]) {
    after.steps[stepName].status = "running";
    after.steps[stepName].activeDispatchId = dispatchId;
    after.steps[stepName].lastAttemptAt = Date.now();
  }
  after.status = "running";
  after.activeDispatchId = dispatchId;
  after.currentAttempt = prevAttempts;
  after.waitState = null;

  events.push({ kind: "operator_responded", step: stepName, payload: { response } });
  events.push({ kind: "wait_woken", step: stepName, payload: { reason: "operator_response" } });
  events.push({
    kind: "step_dispatched",
    step: stepName,
    attemptNo: prevAttempts,
    dispatchId,
  });
  return { runAfter: after, events, followUp: { kind: "dispatch" } };
}

/**
 * Wake a parent run because a child RUN FLOW completed. Inject the child's
 * output into the parent step's latestResult and advance.
 */
export function planChildCompletion(
  parent: FlowRun,
  flow: ParsedFlow,
  childOutput: unknown,
  childTerminalStatus: "completed" | "stopped" | "failed" | "cancelled",
  childFailureReason?: string,
): PlannedTransition {
  const after = cloneRun(parent);
  const events: PendingEvent[] = [];
  const callerStep = after.currentStep;
  if (!callerStep || after.status !== "awaiting_child") {
    throw new Error("planChildCompletion: parent is not awaiting a child");
  }

  // Inject the child's result. Strip the runFlowInputs marker that was
  // stashed on the way in -- it is a request-side field and if it stays
  // on latestResult the parent's next resolveNextAction call will try to
  // respawn the same child.
  //
  // Both `existing` (the parent's own `{runFlowInputs: ...}` it returned
  // from the RUN FLOW step) and `childOutput` (what the child returned)
  // may arrive as JSON strings if the LLM serialised them before
  // calling flow_state. Spreading a string yields a char-indexed map
  // with dozens of integer keys, which is what the parent then reads as
  // previousResults and is profoundly confusing. Parse before spread.
  const stepState = after.steps[callerStep] ?? {
    name: callerStep,
    status: "running" as const,
    attempts: after.currentAttempt,
  };
  const existing = asObjectResult(stepState.latestResult) ?? {};
  const { runFlowInputs: _runFlowInputs, ...existingWithoutInputs } = existing;
  const childResultForInjection = asObjectResult(childOutput) ?? childOutput;
  stepState.latestResult = { ...existingWithoutInputs, runFlowResult: childResultForInjection };
  after.steps[callerStep] = stepState;
  after.waitState = null;

  if (childTerminalStatus === "completed") {
    events.push({ kind: "subflow_returned", step: callerStep, payload: { result: childOutput } });
    // Advance parent from callerStep -- treat like a normal `complete`.
    after.status = "running";
    const next = resolveNextAction(flow, callerStep, null, stepState.latestResult);
    if (next.kind === "terminal") {
      after.status = "completed";
      after.currentStep = null;
      after.activeDispatchId = null;
      after.completedAt = new Date().toISOString();
      after.output = stepState.latestResult;
      stepState.status = "completed";
      events.push({ kind: "run_completed", payload: { result: stepState.latestResult } });
      return { runAfter: after, events, followUp: { kind: "none" } };
    }
    if (next.kind === "spawnChild") {
      // Rare: the parent's caller step contains multiple sequential RUN
      // FLOW calls. v1 does not support mid-step re-spawning; treat this
      // as terminal-advance for now.
      throw new Error("planChildCompletion: multiple sequential RUN FLOW in one step not supported in v1");
    }
    stepState.status = "completed";
    const dispatchId = newDispatchId();
    after.currentStep = next.nextStep.name;
    after.activeDispatchId = dispatchId;
    after.currentAttempt = 1;
    after.steps[next.nextStep.name] = {
      name: next.nextStep.name,
      status: "running",
      attempts: 1,
      activeDispatchId: dispatchId,
      lastAttemptAt: Date.now(),
    };
    events.push({
      kind: "step_dispatched",
      step: next.nextStep.name,
      attemptNo: 1,
      dispatchId,
    });
    return { runAfter: after, events, followUp: { kind: "dispatch" } };
  }

  // Child stopped / failed / cancelled -- treat as a step failure in the parent.
  const reason = childFailureReason ?? `child_${childTerminalStatus}`;
  events.push({ kind: "subflow_failed", step: callerStep, payload: { reason } });
  return planFail(after, flow, callerStep, {
    action: "fail",
    dispatchId: after.activeDispatchId ?? "synth",
    reason,
    retry: false, // a terminal child failure should not re-enter RETRY blindly
  });
}

// Re-export helpers the orchestrator needs
export { terminal as isTerminalStatus };
