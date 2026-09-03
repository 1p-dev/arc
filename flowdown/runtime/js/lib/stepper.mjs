// Vendored llm-stepped stepper core — for the conductor backbone artifact (Phase 2,
// Option A: the spawned artifact owns the stepping loop). The artifact imports the
// runtime as a bare specifier and cannot reach the runtime-side TS, so the stepping
// logic is vendored here, exported as `flowdown-runtime/stepper`, exactly like the
// race / state / conversation SDK primitives.
//
// This MIRRORS the runtime-side copies — `flowdown/lib/stepper.ts` (resolveNextIndex,
// escalationFor) and `buildBranchMap` from `flowdown/lib/stateMachine.ts`. Keep the two
// in sync; platform-tests/unit/stepper-parity.test.ts asserts they return identical results.
//
// The artifact does NOT re-parse the FLOW.md — the runtime parses once at spawn and
// passes the parsed `steps` (FlowStep[]) in, so only the stepping logic is vendored,
// not the parser.

/**
 * Ordered IF/ELSE_IF/ELSE branch map for a step, or null if it has none. Branch ids
 * reflect document order (IF/ELSE_IF → b0, b1, …; ELSE → "else"); each branch spans
 * from its opener to just before the next opener (the last runs to the step's end).
 */
export function buildBranchMap(step) {
  const openers = [];
  for (const ifKw of step.keywords.IF) openers.push({ kind: "IF", condition: ifKw.condition, line: ifKw.line });
  for (const elifKw of step.keywords.ELSE_IF) openers.push({ kind: "ELSE_IF", condition: elifKw.condition, line: elifKw.line });
  for (const elseKw of step.keywords.ELSE) openers.push({ kind: "ELSE", line: elseKw.line });
  if (openers.length === 0) return null;
  openers.sort((a, b) => a.line - b.line);
  let nextIfIndex = 0;
  const branches = [];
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

/**
 * Resolve the next step index after completing the current one.
 * Returns: number ≥ 0 (next step), null (fell off the end), -1 (STOP), -2 (RETURN).
 * Terminators (STOP/RETURN/GOTO) are honoured only on the active path — within the
 * taken branch's line range (branchId given), else only at root level (excluding
 * IF/ELSE branch bodies and blockquote ON ERROR/ON TIMEOUT handlers).
 */
export function resolveNextIndex(steps, currentStepIndex, currentStep, branchId) {
  const allBranches = buildBranchMap(currentStep) ?? [];

  if (branchId) {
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
        const targetIndex = steps.findIndex((s) => s.name.toLowerCase() === target.toLowerCase());
        if (targetIndex >= 0) return targetIndex;
      }
    }
  } else {
    const branchRanges = allBranches.map((b) => ({ start: b.startLine, end: b.endLine }));
    const isActive = (kw) => !kw.blockquote && !branchRanges.some((r) => kw.line >= r.start && kw.line <= r.end);
    for (const kw of currentStep.keywords.GOTO) {
      if (isActive(kw) && kw.target) {
        const targetIndex = steps.findIndex((s) => s.name.toLowerCase() === kw.target.toLowerCase());
        if (targetIndex >= 0) return targetIndex;
      }
    }
    if (currentStep.keywords.STOP.some(isActive)) return -1;
    if (currentStep.keywords.RETURN.some(isActive)) return -2;
  }

  const nextIndex = currentStepIndex + 1;
  return nextIndex < steps.length ? nextIndex : null;
}

/**
 * Can this step run inline (conductor), or does it need a durable timer the spawned
 * stepper can't survive a session for? ASK OPERATOR / RUN JOB / RUN FLOW run inline,
 * best-effort; only a delayed RETRY, or a standalone WAIT not paired with an ASK
 * OPERATOR, escalates to the state-machine shape. Returns a reason or null.
 */
export function escalationFor(step) {
  for (const r of step.keywords.RETRY) {
    if (r.delayMs && r.delayMs > 0) return "RETRY with a delay (requires a durable timer)";
  }
  if (step.keywords.WAIT.length > 0 && step.keywords.ASK_OPERATOR.length === 0) {
    return "a standalone WAIT/timer (cannot run durably inline)";
  }
  return null;
}
