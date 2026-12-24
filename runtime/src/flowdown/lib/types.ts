export interface FlowInput {
  name: string;
  description: string;
}

/**
 * Historical structured trigger declaration parsed out of a flow's
 * `## Trigger` section. New Flowdown source is plain English; JSON trigger
 * blocks are rejected by the linter and should only appear in old files.
 *
 * The base shape is deliberately permissive -- the engine validates
 * primitive-specific fields (cron.schedule, webhook.signatureHeader,
 * poller.probe, etc.) separately when the subscription is registered.
 * The parser only guarantees that `type` is present and understood.
 */
export type TriggerKind = "manual" | "cron" | "webhook" | "poller" | "event";

export interface TriggerDeclaration {
  /** The primitive kind, a `TriggerKind` when known. Unknown kinds fall through to T1 warnings. */
  type: string;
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
  target?: string; // GOTO: step name; RUN FLOW/SKILL/SCRIPT: target name
  handler?: string;
  time?: string | null;
  maxCount?: number | null; // RETRY: "up to N times" -> N
  delayMs?: number | null; // RETRY: inter-attempt delay in ms (v1.6). null if no delay clause.
  timeoutMs?: number | null; // RUN HELPER: optional "(timeout Nm|Ns|Nh)" modifier. null if default.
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
  RUN_HELPER: KeywordEntry[];
  ASK_OPERATOR: KeywordEntry[];
  ON_ERROR: KeywordEntry[];
  ON_TIMEOUT: KeywordEntry[];
}

export interface BodyLine {
  text: string;
  lineNum: number;
}

/**
 * A single IF / ELSE_IF / ELSE branch within a step, with the line range it
 * spans. Used by the llm-stepped shape's stepper (`buildBranchMap` →
 * `flow_step`) to resolve which branch was taken and scope terminator
 * keywords (STOP/RETURN/GOTO) to the active path.
 */
export interface FlowBranchInfo {
  id: string; // "b0" | "b1" | "else"
  kind: "IF" | "ELSE_IF" | "ELSE";
  condition?: string; // for IF/ELSE_IF
  startLine: number;
  endLine: number;
}

export interface FlowStep {
  name: string; // unique identifier within the flow
  index: number; // 0-based position in document order
  body: string;
  bodyLines: BodyLine[];
  keywords: StepKeywords;
  lineStart: number;
  lineEnd: number;
  hint?: string | null; // optional "> Hint: ..." at top of step
  hintLine?: number | null;
  contextSkills: string[]; // from "> Skills: `a`, `b`" advisory blockquote
  notes?: string | null; // from "> **Notes:** ..." extended detail block
  notesLine?: number | null;
}

export interface ParsedFlow {
  name: string;
  description: string;
  /**
   * Body of the `## Description` section: a multi-paragraph
   * plain-English explanation of what the flow does. May contain
   * `###` sub-headings. Required by rule D1; verified against the
   * flow body by pass-2 rule D2. The compile plan agent pastes this
   * verbatim at the top of `plan.md`.
   */
  descriptionLong: string;
  /**
   * v6 shape declared in the optional `## Shape` section (state-machine |
   * agent | llm-stepped). Defaults to state-machine when absent, so every
   * pre-v6 flow parses unchanged. See FlowShape.
   */
  shape: FlowShape;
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
  /**
   * Parsed `## Entry Point` section. Present when the flow opts into
   * direct invocation (agent or operator starts it with arguments).
   * A flow can have entryPoint, triggers, or both — see EP3 in
   * flowdown/lib/rules.ts for the both-present rule.
   */
  entryPoint?: FlowEntryPoint;
}

export interface FlowEntryPoint {
  /**
   * JSON Schema (draft-07) describing the input arguments. Generated
   * by the linter from the bullet list under `## Entry Point`. The
   * compiler embeds this on the manifest as `entryPoint.inputSchema`;
   * the artifact validates `rt.input` against it at the top of main().
   */
  inputSchema: Record<string, unknown>;
  /**
   * Optional natural-language example invocation, parsed from a
   * `> Example call:` blockquote under `## Entry Point`. Surfaced to
   * consuming agents via flow_describe so they can build correct
   * inputs from operator requests.
   */
  exampleCall?: string;
  /** Raw bullet lines as authored, for round-trip preservation. */
  rawBullets: string[];
  /** Section start line (1-indexed) for error reporting. */
  line: number;
}

export interface LintResult {
  rule: string;
  status: "pass" | "error" | "warning" | "skip";
  message: string;
  step?: string | null; // step name (not number)
  line?: number | null;
  fix?: string | null;
}

export interface Rule {
  code: string;
  severity: "error" | "warning";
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
  /**
   * List of skill names installed in the workspace + global catalog,
   * e.g. ["zendesk-reply-style", "contacts-system", "skill-learning"].
   * Required for R2 (skill references valid) -- if undefined, R2 skips
   * gracefully (CLI mode without a runtime catalog). Names are matched
   * case-insensitively against `**RUN SKILL:** \`<name>\`` targets and
   * `skill:<name>` Requires entries.
   */
  availableSkillIds?: string[];
  /**
   * List of agent ids known to the runtime, e.g. ["main", "mediator",
   * "flowdown-compiler", "coordinator"]. Required for R6 (RUN JOB
   * agent references valid) -- if undefined, R6 skips gracefully.
   * Extracted from `**RUN JOB:** "<agent>: <brief>"` -- the part
   * before the colon. Matched case-insensitively.
   */
  availableAgentIds?: string[];
  /**
   * List of registered tool names, e.g. ["flow_build", "skills_load",
   * "contacts_find"]. Used by R7 to validate `tool:<name>` kind-prefixed
   * backticked tokens in step prose. When undefined, R7 silently passes
   * tool-prefixed tokens (CLI mode without a runtime registry).
   */
  availableToolIds?: string[];
  /**
   * Known channel kinds, e.g. ["operator", "email", "telegram",
   * "whatsapp", "slack", "web", "webhook", "session", "contact"].
   * Used by R7 to validate `channel:<name>` kind-prefixed backticked
   * tokens. Same skip-when-undefined behaviour as the others.
   */
  availableChannelIds?: string[];
  /**
   * Known service kinds, e.g. ["job-runner"]. Used by R7 to validate
   * `service:<name>` kind-prefixed backticked tokens. Skip when
   * undefined.
   */
  availableServiceIds?: string[];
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
  implicit: CapabilityCheckResult[]; // inferred from keywords (RUN SKILL / ASK OPERATOR)
  missing: number;
  ready: boolean;
}

// ---------------------------------------------------------------------------
// Compiled artifact runtime registry types
// ---------------------------------------------------------------------------

export type FlowRunStatus =
  | "running"
  | "suspended" // historical v1 rows only
  | "awaiting_child" // historical v1 rows only
  | "completed" // terminal, success (RETURN)
  | "failed" // terminal, error (unhandled)
  | "stopped" // terminal, deliberate (STOP)
  | "cancelled"; // terminal, external (cascade or user)

/**
 * v6 multi-shape flows. A flow declares a shape; the shape decides WHO OWNS
 * THE CONTROL LOOP and therefore which executor runs it. All shapes share the
 * same platform (triggers, catalogue, runs, viewer); only build + execution
 * differ. See private-repo/1p/plans/flowdown-v6/PLAN.md.
 *  - state-machine: a compiled artifact owns the loop (v5; the default).
 *  - agent:         the LLM owns the loop over a durable backbone (concierge).
 *  - llm-stepped:   the LLM does each step but a harness forces the order.
 */
export type FlowShape = "state-machine" | "agent" | "llm-stepped";

export const DEFAULT_FLOW_SHAPE: FlowShape = "state-machine";

export type FlowStepStatus = "pending" | "running" | "completed" | "failed" | "skipped" | "waiting";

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
  /**
   * "validation" is the acceptance smoke's own kind. `runAcceptanceSmokeAttempt`
   * writes `{ kind: "validation", ref: "flow.build.acceptance_smoke" }` on every
   * smoke run, and three readers -- flowRuntimeGateway's `isAcceptanceSmokeRun`
   * and the two ask gates in runtime/asks.ts -- decide on it. It is persisted in
   * the `flow_runs.triggeredBy` column and parsed back as this type, so a union
   * without it described a set of values the platform does not have.
   */
  kind: "manual" | "flow" | "agent" | "trigger" | "cron" | "event" | "webhook" | "poller" | "validation";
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
  /** Project whose context (including project skills) this run executes under. */
  projectId: string;
  mode: "live" | "dry-run";
  /** v6: which shape's executor runs this. Defaults to state-machine. */
  shape: FlowShape;
  /**
   * v6 run identity. `runKey` is a private, api-key-like secret minted per run
   * (authenticates callbacks / flow_response / webhooks; NEVER placed in a
   * human channel). `runCode` is a short, human-quotable reference (e.g.
   * "FL2483") safe to put in an email subject; correlation only, NOT auth.
   */
  runKey?: string | null;
  runCode?: string | null;
  buildId?: string | null;
  sourceHash?: string | null;
  artifactSnapshot?: unknown;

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
  // A runtime call refused for something the CALLER got wrong (#599). Distinct
  // from `error_handled`: the flow was told no, and healing is deliberately NOT
  // asked to repair it, so this is what the trail carries instead.
  | "runtime_refused"
  // The bridge refused a call the run's grant does not allow, such as an agent
  // the build's FLOW.md never declared (#919). Not progress, and not a #599
  // caller-input refusal: healing still sees the run's failure as usual.
  | "runtime_grant_refused"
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
  // The run could not be bound to its execution Project when this agent call
  // opened its session, so every resolver that re-derives a Project from the
  // session key falls back to the Default one for it (#530). Recorded rather
  // than thrown: a Project deleted after the flow was accepted must not turn
  // into a failed run.
  | "agent_session_project_unbound"
  | "session_inject"
  | "artifact_started"
  | "artifact_stdout"
  | "artifact_stderr"
  | "artifact_completed"
  | "artifact_failed"
  | "artifact_stop_requested"
  | "healing_requested"
  | "healing_request_failed"
  // No healing host was registered, so no pass was attempted. Distinct from
  // `healing_request_failed`, which means a pass was tried and threw: a
  // request that quietly did nothing reads exactly like one that ran and
  // found nothing to change, which is the reading #479 exists to prevent.
  | "healing_unavailable"
  // A reply needed a structured parse and no ask-reply host was registered, so
  // the raw text was kept. Distinct from a parse that ran and failed: a reply
  // silently landing as raw text reads exactly like a schema that did not want
  // parsing, which is the reading this event exists to prevent.
  | "ask_reply_parse_unavailable"
  // Recorded when a run receives external email text (an email ask reply or a
  // mail API credential request), so subsequent agent wakes on the run or its
  // child runs fence the email-carrying content (D-1211).
  | "email_content_ingested"
  // The same for a webhook's text: recorded when a waiting run is woken by one.
  | "webhook_content_ingested"
  // What healing DID, recorded when the healing subagent settles (#479). Before
  // these, a run that healed and a run whose healing died a second after
  // handover left identical trails. `healing_timed_out` means the observer
  // stopped waiting -- outcome unknown -- not that healing failed.
  | "healing_completed"
  | "healing_failed"
  | "healing_timed_out"
  | "dispatch_failed"
  // Flow Runtime v4 event kinds. The v4 surface logs richer per-run
  // history (status text, progress, domain events, await registrations,
  // resume signals); these enum entries let appendRuntimeEvent record
  // them via the existing event log path. SURFACE.md § 5.
  | "status_updated"
  | "progress_updated"
  | "domain_event"
  | "artifact_awaiting"
  | "artifact_resumed"
  | "artifact_resume_skipped"
  | "artifact_yielded";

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
