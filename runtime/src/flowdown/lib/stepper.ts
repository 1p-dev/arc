// Shared llm-stepped "stepper" core — the pure control-flow logic both the inline
// `flow_step` tool (runtime/src/agents/tools/flowdown/flow-step.ts) and the conductor backbone
// (runtime/assets/flow-backbones/conductor, Phase 2) drive. Keeping it here (next to
// stateMachine.ts, no plugin deps) means the inline tool and the spawned backbone
// resolve the next step + escalation IDENTICALLY — one source of truth for "where
// does this flow go next" and "can this step run inline?". See
// private-repo/1p/plans/flowdown-v6/sections/07-conductor.md.

import { buildBranchMap } from "./stateMachine.js";
import type { FlowStep } from "./types.js";

/**
 * Resolve the next step index after completing the current one.
 * Returns:
 *   number >= 0: the next step index
 *   null: flow completed (fell off the end)
 *   -1: STOP
 *   -2: RETURN
 *
 * Terminator keywords (STOP/RETURN/GOTO) are only followed when they are on the
 * ACTIVE execution path:
 *   - With branchId: scan only within that branch's line range.
 *   - Without branchId: skip keywords inside an IF/ELSE branch body OR inside a
 *     blockquote (`> **ON ERROR:**` / `> **ON TIMEOUT:**` handlers, routed on the
 *     error/timeout path, not the happy path).
 */
export function resolveNextIndex(
  steps: FlowStep[],
  currentStepIndex: number,
  currentStep: FlowStep,
  branchId?: string,
): number | null {
  const allBranches = buildBranchMap(currentStep) ?? [];

  if (branchId) {
    // A branch was taken -- only scan within that branch's line range. Never fall
    // through to global keyword checks (they include keywords from untaken branches).
    const branch = allBranches.find((b) => b.id === branchId);
    if (branch) {
      const branchBody = currentStep.bodyLines
        .filter((l) => l.lineNum >= branch.startLine && l.lineNum <= branch.endLine)
        .map((l) => l.text)
        .join("\n");
      if (/\*\*STOP\*\*/.test(branchBody)) {
        return -1;
      }
      if (/\*\*RETURN\*\*/.test(branchBody)) {
        return -2;
      }
      const gotoMatch = branchBody.match(/\*\*GOTO\*\*\s+(.+?)(?:\s*$|\s*\n)/m);
      if (gotoMatch) {
        const target = gotoMatch[1].trim().replace(/[`*]/g, "");
        const targetIndex = steps.findIndex((s) => s.name.toLowerCase() === target.toLowerCase());
        if (targetIndex >= 0) {
          return targetIndex;
        }
      }
    }
  } else {
    // No branch taken. Only follow keywords at root level -- exclude anything inside
    // an IF/ELSE branch body (only fires when that branch is taken via action:'branch')
    // or inside a blockquote (ON ERROR / ON TIMEOUT handler, routed via the fail path).
    const branchRanges = allBranches.map((b) => ({ start: b.startLine, end: b.endLine }));
    const isActive = (kw: { line: number; blockquote: boolean }) =>
      !kw.blockquote && !branchRanges.some((r) => kw.line >= r.start && kw.line <= r.end);

    for (const kw of currentStep.keywords.GOTO) {
      if (isActive(kw) && kw.target) {
        const targetIndex = steps.findIndex((s) => s.name.toLowerCase() === kw.target!.toLowerCase());
        if (targetIndex >= 0) {
          return targetIndex;
        }
      }
    }
    if (currentStep.keywords.STOP.some(isActive)) {
      return -1;
    }
    if (currentStep.keywords.RETURN.some(isActive)) {
      return -2;
    }
  }

  const nextIndex = currentStepIndex + 1;
  return nextIndex < steps.length ? nextIndex : null;
}

/**
 * Can this step run inline (the conductor model), or does it need the compiled
 * state-machine shape? The driver is a full agent, so ASK OPERATOR / RUN JOB /
 * RUN FLOW are done INLINE, best-effort. Escalate ONLY for a genuinely durable
 * timer that can't survive a single session:
 *   - a RETRY with a delay (a timer), or
 *   - a standalone WAIT (a "wait N hours/days" timer) — NOT a WAIT that just
 *     accompanies an ASK OPERATOR (that's the in-conversation reply wait, inline).
 * Returns a reason string when escalation is needed, else null.
 */
export function escalationFor(step: FlowStep): string | null {
  for (const r of step.keywords.RETRY) {
    if (r.delayMs && r.delayMs > 0) {
      return "RETRY with a delay (requires a durable timer)";
    }
  }
  if (step.keywords.WAIT.length > 0 && step.keywords.ASK_OPERATOR.length === 0) {
    return "a standalone WAIT/timer (cannot run durably inline)";
  }
  return null;
}
