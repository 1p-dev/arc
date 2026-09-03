/**
 * Step branch resolution for the llm-stepped shape.
 *
 * The llm-stepped stepper (`flow_step`) needs to know a step's IF/ELSE_IF/ELSE
 * branches and the line range each spans, so it can (a) present the branch map
 * to the LLM and (b) scope terminator keywords (STOP/RETURN/GOTO) to the branch
 * that was actually taken. This is the only piece of the old v1 state machine
 * the v6 llm-stepped shape reuses; the compiled-control-flow engine itself is
 * gone (the state-machine shape compiles to a Node artifact instead).
 */

import type { FlowStep, FlowBranchInfo } from "./types.js";

/**
 * Build the ordered branch map for a step, or null if it has no IF/ELSE.
 * Branch ids reflect document order: IF/ELSE_IF get `b0`, `b1`, …; ELSE is
 * `else`. Each branch spans from its opener line to just before the next
 * opener (the last runs to the step's end).
 */
export function buildBranchMap(step: FlowStep): FlowBranchInfo[] | null {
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
  if (openers.length === 0) {
    return null;
  }

  // Sort by line number so the branch ids reflect document order.
  openers.sort((a, b) => a.line - b.line);

  let nextIfIndex = 0;
  const branches: FlowBranchInfo[] = [];
  for (let i = 0; i < openers.length; i++) {
    const cur = openers[i];
    const next = openers[i + 1];
    const startLine = cur.line;
    const endLine = next ? next.line - 1 : step.lineEnd;
    const id = cur.kind === "ELSE" ? "else" : `b${nextIfIndex++}`;
    branches.push({ id, kind: cur.kind, condition: cur.condition, startLine, endLine });
  }
  return branches;
}
