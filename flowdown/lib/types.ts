export interface FlowInput {
  name: string;
  description: string;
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
  maxCount?: number | null;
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
}

export interface ParsedFlow {
  name: string;
  description: string;
  trigger: string;
  inputs: FlowInput[];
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
