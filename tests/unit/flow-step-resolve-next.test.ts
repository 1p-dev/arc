/**
 * Unit tests for `resolveNext` in the inline flow_step tool.
 *
 * The function must only follow terminator keywords (STOP, RETURN, GOTO)
 * that sit on the ACTIVE execution path:
 *   - With branchId: scan only within that branch's line range.
 *   - Without branchId: skip anything inside an IF/ELSE branch body OR
 *     inside a blockquote (ON ERROR / ON TIMEOUT handlers).
 *
 * A regression in the old implementation scanned global keyword arrays
 * and followed terminators that were parked inside untaken branches or
 * error handlers, causing flows to STOP or GOTO on the happy path.
 */

import { describe, it, expect } from "vitest";
import { parseFlow } from "../../easyclaw/src/flowdown/lib/parser.js";
import { buildBranchMap } from "../../easyclaw/src/flowdown/lib/stateMachine.js";
import { resolveNext } from "../../easyclaw/src/agents/tools/flowdown/flow-step.js";
import type { ParsedFlow, FlowStep } from "../../easyclaw/src/flowdown/lib/types.js";

function makeRun(flow: ParsedFlow, currentStepIndex: number) {
  return {
    id: "inline_test",
    flow,
    flowFileContent: "",
    inputs: {},
    currentStepIndex,
    stepResults: {},
    stepAttempts: {},
    status: "running" as const,
    startedAt: new Date().toISOString(),
    turn: 0,
    stepShows: {},
  };
}

function stepByName(flow: ParsedFlow, name: string): FlowStep {
  const s = flow.steps.find((s) => s.name === name);
  if (!s) throw new Error(`Step ${name} not found in fixture`);
  return s;
}

describe("resolveNext -- branch and handler scoping", () => {
  it("does not follow a STOP that lives inside an untaken IF branch", () => {
    const flow = parseFlow(
      `# Flow: stop-in-branch

## Trigger
Manual.

## Steps

### Greet
Say hello.

**IF** the user said goodbye
- **STOP**

### Next
Keep going.

## On Flow Error
Log it.
`,
      "stop-in-branch.flow.md",
    );

    const greet = stepByName(flow, "Greet");
    const run = makeRun(flow, greet.index);

    // Happy path (no branchId) -- must advance to Next, not STOP.
    const next = resolveNext(run, greet);
    expect(next).toBe(stepByName(flow, "Next").index);
  });

  it("does not follow a GOTO that lives inside an ON ERROR handler", () => {
    const flow = parseFlow(
      `# Flow: goto-in-handler

## Trigger
Manual.

## Steps

### Greet
Say hello.
> **ON ERROR:** **GOTO** Recover

### Next
Keep going.

### Recover
Error recovery.

## On Flow Error
Log it.
`,
      "goto-in-handler.flow.md",
    );

    const greet = stepByName(flow, "Greet");
    const run = makeRun(flow, greet.index);

    // Happy path must fall through to Next, not jump to Recover.
    const next = resolveNext(run, greet);
    expect(next).toBe(stepByName(flow, "Next").index);
  });

  it("does not follow a STOP that lives inside an ON ERROR handler", () => {
    const flow = parseFlow(
      `# Flow: stop-in-handler

## Trigger
Manual.

## Steps

### Greet
Say hello.
> **ON ERROR:** **STOP**

### Next
Keep going.

## On Flow Error
Log it.
`,
      "stop-in-handler.flow.md",
    );

    const greet = stepByName(flow, "Greet");
    const run = makeRun(flow, greet.index);

    const next = resolveNext(run, greet);
    expect(next).toBe(stepByName(flow, "Next").index);
  });

  it("follows a root-level STOP when it is on the main execution line", () => {
    const flow = parseFlow(
      `# Flow: stop-at-root

## Trigger
Manual.

## Steps

### Greet
Say hello.

**STOP**

### Next
Unreachable.

## On Flow Error
Log it.
`,
      "stop-at-root.flow.md",
    );

    const greet = stepByName(flow, "Greet");
    const run = makeRun(flow, greet.index);

    // sentinel -1 == STOP
    expect(resolveNext(run, greet)).toBe(-1);
  });

  it("follows a branch-scoped STOP only when that branch is taken", () => {
    const flow = parseFlow(
      `# Flow: branch-stop

## Trigger
Manual.

## Steps

### Check
**IF** the user said goodbye
- **STOP**
**ELSE**
- continue on.

### Next
Keep going.

## On Flow Error
Log it.
`,
      "branch-stop.flow.md",
    );

    const check = stepByName(flow, "Check");
    const run = makeRun(flow, check.index);

    // We need the branchId the engine would assign to the IF branch.
    const branches = buildBranchMap(check) ?? [];
    const ifBranch = branches.find((b) => b.kind === "IF");
    const elseBranch = branches.find((b) => b.kind === "ELSE");
    expect(ifBranch).toBeDefined();
    expect(elseBranch).toBeDefined();

    // Taking the IF branch: STOP fires.
    expect(resolveNext(run, check, ifBranch!.id)).toBe(-1);

    // Taking the ELSE branch: no terminator inside, advance to Next.
    expect(resolveNext(run, check, elseBranch!.id)).toBe(
      stepByName(flow, "Next").index,
    );
  });
});
