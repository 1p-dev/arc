import fs from 'node:fs';
import path from 'node:path';
import type { ParsedFlow, LintResult, LintOptions } from './types.js';
import { RULES, RULE_MAP } from './rules.js';
import { toKebabCase } from './parser.js';
import { buildFlowGraph, findReachable, detectFlowCycles } from './graph.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function runPass1(flow: ParsedFlow, options: LintOptions = {}): LintResult[] {
  const results: LintResult[] = [];

  for (const rule of RULES.filter(r => r.pass === 1)) {
    const checker = CHECKERS[rule.code];
    if (!checker) { results.push(ok(rule.code)); continue; }

    const items = checker(flow, options);
    if (items.length === 0) {
      results.push(ok(rule.code));
    } else {
      results.push(...items);
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ok(code: string): LintResult {
  return { rule: code, status: 'pass', message: RULE_MAP[code].description };
}

function fail(code: string, message: string, step?: number, line?: number, fix?: string): LintResult {
  return { rule: code, status: 'error', message, step: step ?? null, line: line ?? null, fix: fix ?? null };
}

function warn(code: string, message: string, step?: number, line?: number, fix?: string): LintResult {
  return { rule: code, status: 'warning', message, step: step ?? null, line: line ?? null, fix: fix ?? null };
}

// ---------------------------------------------------------------------------
// Checker registry
// ---------------------------------------------------------------------------

type Checker = (flow: ParsedFlow, options: LintOptions) => LintResult[];
const CHECKERS: Record<string, Checker> = {};

// ---- Structure ----

CHECKERS.S1 = (flow) => flow.name ? [] : [fail('S1', 'Missing # Flow: name header', undefined, undefined, 'Add "# Flow: flow-name" as the first line')];
CHECKERS.S2 = (flow) => flow.description ? [] : [fail('S2', 'Missing > description line after header', undefined, undefined, 'Add "> One-line description" immediately after the # Flow: header')];
CHECKERS.S3 = (flow) => flow.trigger ? [] : [fail('S3', 'Missing ## Trigger section', undefined, undefined, 'Add a "## Trigger" section describing when this flow activates')];
CHECKERS.S4 = (flow) => flow.steps.length > 0 ? [] : [fail('S4', 'Missing ## Steps section or no steps defined', undefined, undefined, 'Add "## Steps" with at least one "### Step 1: Name"')];
CHECKERS.S5 = (flow) => flow.onFlowError ? [] : [fail('S5', 'Missing ## On Flow Error section', undefined, undefined, 'Add "## On Flow Error" with a catch-all error handler at the end')];

CHECKERS.S6 = (flow) => {
  const errs: LintResult[] = [];
  for (let i = 0; i < flow.steps.length; i++) {
    if (flow.steps[i].number !== i + 1)
      errs.push(fail('S6', `Step ${flow.steps[i].number} should be ${i + 1}`, flow.steps[i].number, flow.steps[i].lineStart));
  }
  return errs;
};

CHECKERS.S7 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (!s.name) errs.push(fail('S7', `Step ${s.number} has no name`, s.number, s.lineStart));
  }
  return errs;
};

CHECKERS.S8 = (flow) => {
  if (!flow.filename || !flow.name) return [];
  const expected = toKebabCase(flow.name) + '.flow.md';
  const actual = path.basename(flow.filename);
  return actual === expected ? [] : [warn('S8', `Filename "${actual}" should be "${expected}"`, undefined, undefined, `Rename file to "${expected}"`)];
};

// ---- Error coverage ----

CHECKERS.E1 = (flow) => {
  if (flow.onFlowError) return [];
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (s.keywords.ON_ERROR.length === 0)
      errs.push(fail('E1', `Step ${s.number} has no ON ERROR and no flow-level On Flow Error`, s.number, undefined, 'Add "ON ERROR: [action]" to the step, or add a "## On Flow Error" section'));
  }
  return errs;
};

CHECKERS.E2 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (s.keywords.WAIT.length === 0) continue;
    if (s.keywords.ON_TIMEOUT.length === 0)
      errs.push(fail('E2', `Step ${s.number}: WAIT has no ON TIMEOUT`, s.number, s.keywords.WAIT[0].line, 'Add "ON TIMEOUT: after [N hours/minutes], [action]" after the WAIT'));
    for (const ot of s.keywords.ON_TIMEOUT) {
      if (!ot.time)
        errs.push(fail('E2', `Step ${s.number}: ON TIMEOUT has no specific time limit`, s.number, ot.line, 'Add a time limit, e.g. "ON TIMEOUT: after 2 hours, [action]"'));
    }
  }
  return errs;
};

CHECKERS.E3 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const r of s.keywords.RETRY) {
      if (r.maxCount == null)
        errs.push(fail('E3', `Step ${s.number}: RETRY has no max count`, s.number, r.line, 'Add a limit, e.g. "RETRY up to 3 times"'));
    }
  }
  return errs;
};

CHECKERS.E4 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const r of s.keywords.RETRY) {
      const afterRetry = (arr: { line: number }[]) => arr.some(k => k.line > r.line);
      if (!afterRetry(s.keywords.IF) && !afterRetry(s.keywords.ASK_OPERATOR) && !afterRetry(s.keywords.STOP))
        errs.push(fail('E4', `Step ${s.number}: RETRY has no exhaustion fallback`, s.number, r.line, 'Add "IF still failing after retries, ASK OPERATOR: ..." or STOP after the RETRY'));
    }
  }
  return errs;
};

// ---- Logic ----

CHECKERS.L1 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const kw of [...s.keywords.IF, ...s.keywords.ELSE_IF, ...s.keywords.ELSE]) {
      const idx = s.bodyLines.findIndex(l => l.lineNum === kw.line);
      if (idx < 0) continue;

      let hasAction = false;
      for (let i = idx + 1; i < s.bodyLines.length; i++) {
        const text = s.bodyLines[i].text.trim();
        if (!text) continue;
        const indent = s.bodyLines[i].text.search(/\S/);
        // Content indented deeper = action. List items (- ) after a branch = action.
        if (indent > kw.indent || text.startsWith('- ')) { hasAction = true; break; }
        break;
      }

      if (!hasAction) {
        const label = kw.condition ? `IF "${kw.condition.slice(0, 40)}"` : 'ELSE';
        errs.push(fail('L1', `Step ${s.number}: ${label} has no action after it`, s.number, kw.line));
      }
    }
  }
  return errs;
};

CHECKERS.L3 = (flow) => {
  const errs: LintResult[] = [];
  const stepNums = new Set(flow.steps.map(s => s.number));
  const maxStep = flow.steps.length > 0 ? flow.steps[flow.steps.length - 1].number : 0;
  for (const s of flow.steps) {
    for (const g of s.keywords.GOTO) {
      if (!stepNums.has(g.target as number))
        errs.push(fail('L3', `GOTO step ${g.target} - step ${g.target} does not exist (only ${maxStep} steps)`, s.number, g.line));
    }
  }
  return errs;
};

CHECKERS.L4 = (flow) => {
  if (flow.steps.length <= 1) return [];
  const { edges } = buildFlowGraph(flow.steps);
  const reachable = findReachable(edges, flow.steps[0].number);
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    if (!reachable.has(s.number))
      errs.push(fail('L4', `Step ${s.number} ("${s.name}") is unreachable`, s.number, s.lineStart));
  }
  return errs;
};

// ---- Reference ----

CHECKERS.R1 = (flow, options) => {
  const dir = options.flowsDir;
  if (!dir) return [];
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    for (const rf of s.keywords.RUN_FLOW) {
      const target = rf.target + '.flow.md';
      if (!fileExistsRecursive(dir, target as string))
        errs.push(fail('R1', `RUN FLOW: ${rf.target} - file "${target}" not found in flows directory`, s.number, rf.line));
    }
  }
  return errs;
};

CHECKERS.R2 = () => [];

CHECKERS.R3 = (flow) => {
  if (flow.inputs.length === 0) return [];
  const errs: LintResult[] = [];
  const allText = flow.steps.map(s => s.body.toLowerCase()).join('\n');
  for (const input of flow.inputs) {
    if (!allText.includes(input.name.toLowerCase()))
      errs.push(warn('R3', `Input "${input.name}" declared but not used in any step`));
  }
  return errs;
};

CHECKERS.R4 = (flow, options) => {
  if (!options.allFlows || options.allFlows.length <= 1) return [];
  const callGraph = new Map<string, string[]>();
  for (const f of options.allFlows) {
    const calls: string[] = [];
    for (const s of f.steps) {
      for (const rf of s.keywords.RUN_FLOW) calls.push(rf.target as string);
    }
    callGraph.set(f.name, calls);
  }
  const cycles = detectFlowCycles(callGraph);
  // Only report cycles that involve this specific flow
  return cycles
    .filter(c => c.includes(flow.name))
    .map(c => fail('R4', `Circular flow reference: ${c.join(' \u2192 ')}`));
};

// ---- Style ----

CHECKERS.Y1 = (flow) => {
  const errs: LintResult[] = [];
  const KW_TYPES = ['IF', 'ELSE', 'ELSE_IF', 'GOTO', 'RETRY', 'STOP', 'RETURN', 'WAIT',
    'RUN_FLOW', 'RUN_SKILL', 'RUN_JOB', 'ASK_OPERATOR', 'ON_ERROR', 'ON_TIMEOUT'] as const;
  for (const s of flow.steps) {
    for (const type of KW_TYPES) {
      for (const kw of s.keywords[type]) {
        const label = type.replace(/_/g, ' ');
        if (!kw.uppercase) {
          errs.push(warn('Y1', `Step ${s.number}: "${label}" should be UPPERCASE`, s.number, kw.line, `Change to "${label}"`));
        }
        if (!kw.bold) {
          errs.push(warn('Y1', `Step ${s.number}: "${label}" should be bold (**${label}**)`, s.number, kw.line, `Wrap in bold: **${label}**`));
        }
      }
    }
  }
  // Check that top-level ON ERROR / ON TIMEOUT are in blockquotes
  // (handlers inside branches are list items, not blockquotes)
  for (const s of flow.steps) {
    for (const kw of [...s.keywords.ON_ERROR, ...s.keywords.ON_TIMEOUT]) {
      if (!kw.blockquote && !kw.listItem) {
        const label = kw.text.includes('TIMEOUT') ? 'ON TIMEOUT' : 'ON ERROR';
        errs.push(warn('Y1', `Step ${s.number}: ${label} should be in a blockquote (> )`, s.number, kw.line, `Prefix the line with "> "`));
      }
    }
  }
  return errs;
};

CHECKERS.Y3 = (flow) => {
  const errs: LintResult[] = [];
  for (const s of flow.steps) {
    const count = s.bodyLines.filter(l => l.text.trim()).length;
    if (count > 15)
      errs.push(warn('Y3', `Step ${s.number}: ${count} lines - consider breaking into a sub-flow`, s.number, undefined, 'Extract part of this step into a separate flow and call it with RUN FLOW:'));
  }
  return errs;
};

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function fileExistsRecursive(dir: string, filename: string): boolean {
  try {
    const entries = fs.readdirSync(dir, { recursive: true }) as string[];
    return entries.some(e => path.basename(e) === filename);
  } catch {
    return false;
  }
}
