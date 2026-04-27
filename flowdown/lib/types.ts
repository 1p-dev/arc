export interface FlowInput {
  name: string;
  description: string;
}

/**
 * A structured trigger declaration parsed out of a flow's `## Trigger`
 * section. Authors embed a fenced `json` code block inside the section
 * containing an array of objects; everything else in the section stays
 * prose for humans.
 *
 * The base shape is deliberately permissive -- the engine validates
 * primitive-specific fields (cron.schedule, webhook.signatureHeader,
 * poller.probe, etc.) separately when the subscription is registered.
 * The parser only guarantees that `type` is present and understood.
 */
export type TriggerKind = "manual" | "cron" | "webhook" | "poller" | "event";

export interface TriggerDeclaration {
  /** The primitive kind. Unknown kinds fall through to T1 warnings. */
  type: TriggerKind | string;
  /** 1-based line in the source file where the declaration starts. */
  line: number;
  /** Raw JSON object as authored, for primitive-specific validation. */
  raw: Record<string, unknown>;
}

/**
 * A declared capability the flow needs in order to run.
 * `id` is the full identifier (e.g. "skill:send-email").
 * `kind` is the prefix before the colon ("skill", "tool", "channel", ...).
 * `name` is the part after the colon.
 */
export interface FlowRequirement {
  id: string;
  kind: string;
  name: string;
  description: string;
  line: number;
}

/**
 * An author-declared assumption that resolves ambiguity in the prose.
 * e.g. { term: "calendar", meaning: "the operator's Google Calendar" }
 */
export interface FlowAssumption {
  term: string;
  meaning: string;
  line: number;
}

export interface FlowHealingPolicy {
  body: string;
  safeToFix: string;
  warnOperator: string;
  notes: string;
}

export interface KeywordEntry {
  line: number;
  text: string;
  indent: number;
  uppercase: boolean;
  bold: boolean;
  blockquote: boolean;
  listItem: boolean;
  condition?: string;
  target?: string;  // GOTO: step name; RUN FLOW/SKILL/SCRIPT: target name
  handler?: string;
  time?: string | null;
  maxCount?: number | null;   // RETRY: "up to N times" -> N
  delayMs?: number | null;    // RETRY: inter-attempt delay in ms (v1.6). null if no delay clause.
  timeoutMs?: number | null;  // RUN SCRIPT: optional "(timeout Nm|Ns|Nh)" modifier. null if default.
  question?: string;
}

export interface StepKeywords {
  IF: KeywordEntry[];
  ELSE: KeywordEntry[];
  ELSE_IF: KeywordEntry[];
  GOTO: KeywordEntry[];
  RETRY: KeywordEntry[];
  STOP: KeywordEntry[];
  RETURN: KeywordEntry[];
  WAIT: KeywordEntry[];
  RUN_FLOW: KeywordEntry[];
  RUN_SKILL: KeywordEntry[];
  RUN_JOB: KeywordEntry[];
  RUN_SCRIPT: KeywordEntry[];
  ASK_OPERATOR: KeywordEntry[];
  ON_ERROR: KeywordEntry[];
  ON_TIMEOUT: KeywordEntry[];
}

export interface BodyLine {
  text: string;
  lineNum: number;
}

export interface FlowStep {
  name: string;           // unique identifier within the flow
  index: number;          // 0-based position in document order
  body: string;
  bodyLines: BodyLine[];
  keywords: StepKeywords;
  lineStart: number;
  lineEnd: number;
  hint?: string | null;   // optional "> Hint: ..." at top of step
  hintLine?: number | null;
  contextSkills: string[];  // from "> Skills: `a`, `b`" advisory blockquote
  notes?: string | null;    // from "> **Notes:** ..." extended detail block
  notesLine?: number | null;
}

export interface ParsedFlow {
  name: string;
  description: string;
  trigger: string;
  /**
   * Structured triggers parsed from a fenced `json` block inside
   * `## Trigger`. Empty when the section is prose-only or the block
   * is absent. A parse failure surfaces as `triggerParseError` and
   * the linter's T1 rule.
   */
  triggers: TriggerDeclaration[];
  triggerParseError?: { message: string; line: number };
  inputs: FlowInput[];
  requires: FlowRequirement[];
  assumptions: FlowAssumption[];
  healing: FlowHealingPolicy;
  steps: FlowStep[];
  onFlowError: string;
  filename: string;
  lineCount: number;
}

export interface LintResult {
  rule: string;
  status: 'pass' | 'error' | 'warning' | 'skip';
  message: string;
  step?: string | null;   // step name (not number)
  line?: number | null;
  fix?: string | null;
}

export interface Rule {
  code: string;
  severity: 'error' | 'warning';
  pass: 1 | 2;
  description: string;
}

export interface LintFileResult {
  filename: string;
  flow: ParsedFlow;
  pass1Results: LintResult[];
  pass2Results: LintResult[] | null;
  errors: number;
  warnings: number;
}

export interface LintOptions {
  flowsDir?: string;
  allFlows?: ParsedFlow[];
  gatewayUrl?: string;
  model?: string;
  structuralOnly?: boolean;
  json?: boolean;
  quiet?: boolean;
  /** Absolute path to the flow file being linted. Required for layout checks (S9, S10, R5). */
  filePath?: string;
  /** Raw file content. Required for markdown sanity checks (M1). */
  rawContent?: string;
}

/**
 * Capability availability for the runtime check.
 * Each entry maps a full requirement id ("skill:send-email") to availability.
 */
export interface CapabilityCheckResult {
  id: string;
  kind: string;
  name: string;
  description: string;
  available: boolean;
  note?: string;
}

export interface CapabilityReport {
  file: string;
  flow: string;
  declared: CapabilityCheckResult[];
  implicit: CapabilityCheckResult[];  // inferred from keywords (RUN SKILL / ASK OPERATOR)
  missing: number;
  ready: boolean;
}

// ---------------------------------------------------------------------------
// Execution engine types (v1 -- see planning/flowdown/BUILD-PLAN-ENGINE.md)
// ---------------------------------------------------------------------------

export type FlowRunStatus =
  | "running"
  | "suspended"      // WAIT (timer or operator)
  | "awaiting_child" // RUN FLOW: child is running
  | "completed"      // terminal, success (RETURN)
  | "failed"         // terminal, error (unhandled)
  | "stopped"        // terminal, deliberate (STOP)
  | "cancelled";     // terminal, external (cascade or user)

export type FlowStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "waiting";

export interface FlowStepState {
  name: string;
  status: FlowStepStatus;
  attempts: number;
  activeDispatchId?: string;
  lastAttemptAt?: number;
  latestResult?: unknown;
  latestFailure?: string;
  /**
   * Step-local scratch state that survives WAIT+wake and retry re-dispatches
   * of the SAME step. Cleared when the step reaches a terminal status.
   */
  scratchpad?: unknown;
}

export interface FlowOperatorPrompt {
  kind: "text";
  title?: string;
  question: string;
  submitLabel?: string;
}

export interface FlowWaitState {
  kind: "timer" | "operator" | "child";
  reason: string;
  startedAt: number;
  expiresAt?: number;
  childRunId?: string;
  prompt?: FlowOperatorPrompt;
  response?: string;
}

export interface FlowRunTrigger {
  kind: "manual" | "flow" | "agent";
  ref: string;
}

export interface FlowRun {
  id: string;
  flowName: string;
  flowPath: string;
  status: FlowRunStatus;

  parentRunId: string | null;
  callerStep: string | null;
  depth: number;

  currentStep: string | null;
  activeDispatchId: string | null;
  currentAttempt: number;
  inputs: Record<string, unknown>;
  steps: Record<string, FlowStepState>;
  waitState: FlowWaitState | null;

  triggeredBy: FlowRunTrigger;
  agentId: string;
  sessionId: string;
  workspaceId: string;
  mode: "live" | "dry-run";

  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  output?: unknown;
  terminalReason?: string;

  eventCount: number;
  errorCount: number;
  retryCount: number;
}

export type FlowEventKind =
  | "run_started"
  | "run_completed"
  | "run_failed"
  | "run_stopped"
  | "run_cancelled"
  | "run_resumed"
  | "run_interrupted"
  | "step_dispatched"
  | "step_completed"
  | "step_failed"
  | "step_retried"
  | "step_skipped"
  | "branch_taken"
  | "goto_followed"
  | "wait_started"
  | "wait_woken"
  | "wait_timed_out"
  | "subflow_started"
  | "subflow_returned"
  | "subflow_failed"
  | "skill_invoked"
  | "job_spawned"
  | "operator_prompted"
  | "operator_responded"
  | "error_handled"
  | "timeout_fired"
  | "step_timed_out"
  | "tool_invoked"
  | "engine_log"
  | "runtime_log"
  | "runtime_status_updated"
  | "runtime_progress_updated"
  | "runtime_event"
  | "result_saved"
  | "agent_call_started"
  | "agent_call_completed"
  | "agent_call_failed"
  | "artifact_started"
  | "artifact_stdout"
  | "artifact_stderr"
  | "artifact_completed"
  | "artifact_failed"
  | "artifact_stop_requested"
  | "healing_requested"
  | "healing_request_failed"
  | "dispatch_failed";

export interface FlowEvent {
  id: string;
  runId: string;
  parentRunId: string | null;
  dispatchId: string | null;
  ts: number;
  kind: FlowEventKind;
  step: string | null;
  attemptNo: number | null;
  payload: unknown;
  triggeredBy: string | null;
}

/**
 * How much of the dispatch context to serialise.
 *
 * - `full`: first dispatch of a run, a periodic refresh, or a recovery
 *   dispatch into a cold session. Carries the flow file, inputs,
 *   previousResults, scratchpad, everything.
 * - `same-step`: the engine is re-dispatching the same step (retry,
 *   timer wake, operator response). The LLM's session already has the
 *   flow file, inputs, and previousResults as prior turns. We send a
 *   short continuation with only what changed (operator response,
 *   latest failure, scratchpad).
 * - `new-step`: the engine moved on to a different step. The LLM's
 *   session has the flow file + inputs from earlier turns but hasn't
 *   seen this step's body before. We send the new step body + branch
 *   map + previousResults; drop the flow file + inputs.
 */
export type FlowDispatchKind = "full" | "same-step" | "new-step";

/**
 * Reason the dispatcher picked "full" -- surfaced to the LLM in the
 * header so the context message is self-describing.
 */
export type FlowFullDispatchReason = "first" | "refresh" | "recovery";

/**
 * Optional extra header metadata surfaced by the engine on a dispatch.
 */
export interface FlowDispatchMeta {
  kind: FlowDispatchKind;
  /** Only set when kind === "full". */
  fullReason?: FlowFullDispatchReason;
  /** Cumulative same-step re-dispatch count since the last full refresh. 0 for full/new-step. */
  sameStepSeq?: number;
  /** Why the same-step re-dispatch happened: "operator replied" | "retry" | "timer fired" | "resumed". */
  sameStepReason?: string;
  /** On new-step: the previous step name. */
  previousStep?: string;
}

/**
 * Dispatch context sent to the agent executing a step.
 * Constructed by dispatch.ts on every fresh dispatchId.
 */
export interface FlowDispatchContext {
  runId: string;
  dispatchId: string;
  flowName: string;
  flowFile: string;           // full .flow.md content
  currentStep: string;
  stepBody: string;
  branchMap: FlowBranchInfo[] | null;  // present when step has IF/ELSE/ELSE IF
  inputs: Record<string, unknown>;
  previousResults: Record<string, unknown>;  // latest result per step name
  retryCount: number;
  latestFailure?: string;
  operatorResponse?: string;
  stepScratchpad?: unknown;
  requires: FlowRequirement[];
  assumptions: FlowAssumption[];
  // Audit metadata for sub-flow executions
  parentRunId?: string | null;
  callerStep?: string | null;
  depth?: number;
  /** Trim/full decision from the engine; null means "full/first" (back-compat default). */
  meta?: FlowDispatchMeta;
}

export interface FlowBranchInfo {
  id: string;          // "b0" | "b1" | "else"
  kind: "IF" | "ELSE_IF" | "ELSE";
  condition?: string;  // for IF/ELSE_IF
  startLine: number;
  endLine: number;
}
