export interface FlowInput {
  name: string;
  description: string;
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

export interface KeywordEntry {
  line: number;
  text: string;
  indent: number;
  uppercase: boolean;
  bold: boolean;
  blockquote: boolean;
  listItem: boolean;
  condition?: string;
  target?: string;  // GOTO: step name; RUN FLOW/SKILL: target name
  handler?: string;
  time?: string | null;
  maxCount?: number | null;   // RETRY: "up to N times" -> N
  delayMs?: number | null;    // RETRY: inter-attempt delay in ms (v1.6). null if no delay clause.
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
  inputs: FlowInput[];
  requires: FlowRequirement[];
  assumptions: FlowAssumption[];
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
