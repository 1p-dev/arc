/**
 * Conductor backbone loop test (Phase 2). Drives the spawned artifact's control loop
 * with a mock `rt` — no gateway needed: each step is a session-target askHuman the
 * mock answers, simulating the driver's flow_step report. Proves start → inject step 1,
 * resume → record + inject next, branch resolution, and terminal completion. The
 * stepping DECISIONS are already covered by stepper-parity/escalation; this covers the
 * artifact's wiring of them.
 */

import { describe, it, expect, beforeEach } from "vitest";
process.env.FLOWDOWN_TEST_MODE = "1"; // useState in-memory, shared across start+resume calls

import { parseFlow } from "../../flowdown/lib/parser.js";
// @ts-expect-error — vendored .mjs, no type declarations
import { main } from "../../plugin/flow-backbones/conductor/artifact.mjs";
// @ts-expect-error — vendored .mjs
import { resetStateTestStore } from "../../flowdown/runtime/js/lib/state.mjs";

function parseSteps(stepsMd: string) {
  return parseFlow(
    `# Flow: c\n\n## Trigger\nManual.\n\n## Steps\n\n${stepsMd}\n\n## On Flow Error\nLog it.\n`,
    "c.flow.md",
  ).steps;
}

describe("conductor artifact loop", () => {
  let counter: number;
  let injected: string[];
  let corrs: string[];
  let terminal: any[];

  beforeEach(() => {
    resetStateTestStore();
    counter = 0; injected = []; corrs = []; terminal = [];
  });

  const rt = (reason: string, extra: Record<string, unknown> = {}) => ({
    reason,
    askHuman: async ({ goal }: { goal: string }) => { const id = `cor${++counter}`; injected.push(goal); corrs.push(id); return { correlationId: id }; },
    awaitMatch: async () => {},
    result: (r: any) => { terminal.push(r?.data ?? r); return r; },
    info: async () => {},
    error: async () => {},
    ...extra,
  });

  const lastCorr = () => corrs[corrs.length - 1];
  const lastInjected = () => injected[injected.length - 1];
  const report = (payload: Record<string, unknown>) =>
    rt("resume", { resumeEvent: { matchedAwait: { id: lastCorr() }, event: { payload } } });

  it("walks a linear flow start → step-by-step → completed", async () => {
    const steps = parseSteps("### One\nDo one.\n\n### Two\nDo two.\n\n### Three\nDo three.");
    await main(rt("direct", { input: { driverSessionKey: "drv", flowName: "c", steps } }));
    expect(lastInjected()).toContain("Do one.");

    await main(report({ action: "complete", result: "did one" }));
    expect(lastInjected()).toContain("Do two.");

    await main(report({ action: "complete", result: "did two" }));
    expect(lastInjected()).toContain("Do three.");

    await main(report({ action: "complete", result: "did three" }));
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ ok: true, status: "completed" });
  });

  it("follows a taken IF branch to STOP", async () => {
    const steps = parseSteps("### Check\n**IF** done\n- **STOP**\n**ELSE**\n- carry on.\n\n### Next\nGo.");
    await main(rt("direct", { input: { driverSessionKey: "drv", flowName: "c", steps } }));
    expect(lastInjected()).toContain("Check");
    // Driver reports it took the IF branch (b0) -> STOP terminator on that branch.
    await main(report({ action: "branch", branchId: "b0", result: "done" }));
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ status: "stopped" });
  });

  it("terminates on a fail with no handler", async () => {
    const steps = parseSteps("### One\nDo one.\n\n### Two\nDo two.");
    await main(rt("direct", { input: { driverSessionKey: "drv", flowName: "c", steps } }));
    await main(report({ action: "fail", reason: "boom" }));
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ ok: false, code: "step_failed" });
  });
});
