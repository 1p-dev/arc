/**
 * Unit tests for the shared stepper core's soft-escalation rule
 * (flowdown/lib/stepper.ts `escalationFor`). The conductor model: a full agent
 * drives, so ASK OPERATOR / RUN JOB / RUN FLOW run INLINE (no escalation). Only a
 * genuinely durable timer — a delayed RETRY, or a standalone WAIT not paired with
 * an ASK OPERATOR — escalates to the state-machine shape.
 */

import { describe, it, expect } from "vitest";
import { parseFlow } from "../../easyclaw/src/flowdown/lib/parser.js";
import { escalationFor } from "../../easyclaw/src/flowdown/lib/stepper.js";
import type { ParsedFlow, FlowStep } from "../../easyclaw/src/flowdown/lib/types.js";

function stepWith(body: string): FlowStep {
  const flow: ParsedFlow = parseFlow(
    `# Flow: t

## Trigger
Manual.

## Steps

### The step
${body}

## On Flow Error
Log it.
`,
    "t.flow.md",
  );
  return flow.steps[0];
}

describe("escalationFor -- soft escalation (conductor)", () => {
  it("does NOT escalate ASK OPERATOR (+ its reply WAIT) -- runs inline", () => {
    const step = stepWith("**ASK OPERATOR:** Approve this?\n**WAIT** for the reply.");
    expect(escalationFor(step)).toBeNull();
  });

  it("does NOT escalate RUN JOB -- runs inline", () => {
    const step = stepWith("**RUN JOB:** `worker`: do the thing.");
    expect(escalationFor(step)).toBeNull();
  });

  it("does NOT escalate RUN FLOW -- runs inline", () => {
    const step = stepWith("**RUN FLOW:** `sub-flow`.");
    expect(escalationFor(step)).toBeNull();
  });

  it("escalates a standalone WAIT (a timer, no operator ask)", () => {
    const step = stepWith("**WAIT** 3 days.\n> **ON TIMEOUT:** **STOP**");
    expect(escalationFor(step)).toMatch(/WAIT|timer/i);
  });

  it("escalates a RETRY with a delay (a timer)", () => {
    const step = stepWith("Do the flaky thing.\n**RETRY** up to 3 times with a 5-minute gap\n**IF** still failing after retries\n- **STOP**");
    expect(escalationFor(step)).toMatch(/RETRY|timer/i);
  });

  it("does NOT escalate a plain step", () => {
    const step = stepWith("Just do the thing.");
    expect(escalationFor(step)).toBeNull();
  });
});
