/**
 * Parity guard: the VENDORED stepper (flowdown/runtime/js/lib/stepper.mjs, used by the
 * spawned conductor backbone — Phase 2 Option A) must return IDENTICAL results to the
 * gateway-side stepper (flowdown/lib/stepper.ts + buildBranchMap in stateMachine.ts).
 * Two copies exist because the spawned artifact imports the vendored runtime as a bare
 * specifier and cannot reach the gateway TS; this test stops them drifting.
 */

import { describe, it, expect } from "vitest";
import { parseFlow } from "../../flowdown/lib/parser.js";
import { buildBranchMap as gwBuildBranchMap } from "../../flowdown/lib/stateMachine.js";
import { resolveNextIndex as gwResolveNextIndex, escalationFor as gwEscalationFor } from "../../flowdown/lib/stepper.js";
// @ts-expect-error — vendored JS module, no type declarations.
import { buildBranchMap as vBuildBranchMap, resolveNextIndex as vResolveNextIndex, escalationFor as vEscalationFor } from "../../flowdown/runtime/js/lib/stepper.mjs";
import type { ParsedFlow } from "../../flowdown/lib/types.js";

function flow(body: string): ParsedFlow {
  return parseFlow(
    `# Flow: parity\n\n## Trigger\nManual.\n\n## Steps\n\n${body}\n\n## On Flow Error\nLog it.\n`,
    "parity.flow.md",
  );
}

const FIXTURES: Record<string, string> = {
  linear: "### One\nDo one.\n\n### Two\nDo two.",
  branchStop: "### Check\n**IF** done\n- **STOP**\n**ELSE**\n- carry on.\n\n### Next\nGo.",
  rootGoto: "### Loop\nDo it.\n**GOTO** Loop",
  rootStop: "### End\nDone.\n\n**STOP**\n\n### Unreached\nx.",
  handlerGoto: "### Risky\nTry it.\n> **ON ERROR:** **GOTO** Recover\n\n### Next\ng.\n\n### Recover\nr.",
  askOp: "### Approve\n**ASK OPERATOR:** ok?\n**WAIT** for reply.",
  timerWait: "### Pause\n**WAIT** 3 days.\n> **ON TIMEOUT:** **STOP**",
};

describe("stepper parity (vendored .mjs vs gateway .ts)", () => {
  for (const [name, body] of Object.entries(FIXTURES)) {
    it(`matches for: ${name}`, () => {
      const f = flow(body);
      for (let i = 0; i < f.steps.length; i++) {
        const step = f.steps[i];
        // buildBranchMap
        expect(vBuildBranchMap(step)).toEqual(gwBuildBranchMap(step));
        // escalationFor
        expect(vEscalationFor(step)).toEqual(gwEscalationFor(step));
        // resolveNextIndex — root path + every branch id
        expect(vResolveNextIndex(f.steps, i, step)).toEqual(gwResolveNextIndex(f.steps, i, step));
        for (const b of gwBuildBranchMap(step) ?? []) {
          expect(vResolveNextIndex(f.steps, i, step, b.id)).toEqual(
            gwResolveNextIndex(f.steps, i, step, b.id),
          );
        }
      }
    });
  }
});
