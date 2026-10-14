/**
 * Characterisation pins for `statusForReadinessChecks` (chunk 17, series 17d).
 * It had no test naming it, and it is the reduction every readiness result
 * passes through: a list of individual checks becomes the one word the build
 * and activation gates read.
 *
 * Three things depend on getting it right. `readyForBuild` refuses to issue a
 * readiness report; the capability check binds that report into a dispatch
 * permit; and the trigger runtime refuses to activate external ingress
 * without one. A wrong "ready" here is a flow going live on an ingress nobody
 * proved, and a wrong "blocked" is a build that cannot start at all.
 *
 * The subject is `runtime/src/flowdown/ingress/readiness.ts`; plugin modules
 * reach the assessors through the `player-one/plugin-sdk/player-one-flowdown` seam, but
 * not this reduction -- it stays runtime-only.
 */

import { describe, expect, it } from "vitest";

import {
  statusForReadinessChecks,
  type FlowReadinessCheck,
  type FlowReadinessCheckStatus,
} from "../../runtime/src/flowdown/ingress/readiness.js";

function check(
  status: FlowReadinessCheckStatus,
  required = true,
  code = `c_${status}_${required}`,
): FlowReadinessCheck {
  return { code, status, required, message: `${code} message` };
}

describe("statusForReadinessChecks", () => {
  it("is ready when every check passes", () => {
    expect(statusForReadinessChecks([check("pass"), check("pass", false)])).toBe("ready");
  });

  it("is ready for an empty check list", () => {
    // Nothing to prove is not the same as something unproven; the callers
    // that pass an empty list mean "this ingress kind has no checks".
    expect(statusForReadinessChecks([])).toBe("ready");
  });

  it("is blocked by a required check that blocks", () => {
    expect(statusForReadinessChecks([check("pass"), check("block")])).toBe("blocked");
  });

  it("is blocked by a required check whose status is UNKNOWN, not just one that blocks", () => {
    // The safe reading of "we could not tell" is refusal. Read the other way,
    // an unreachable provider would look ready.
    expect(statusForReadinessChecks([check("unknown")])).toBe("blocked");
  });

  it("is pending_live_proof for a required pending check", () => {
    expect(statusForReadinessChecks([check("pass"), check("pending")])).toBe(
      "pending_live_proof",
    );
  });

  it("prefers blocked over pending when both are present", () => {
    expect(statusForReadinessChecks([check("pending"), check("block")])).toBe("blocked");
    expect(statusForReadinessChecks([check("block"), check("pending")])).toBe("blocked");
  });

  it("ignores an OPTIONAL check whatever its status", () => {
    // required:false is advisory only -- this is the whole reason the flag
    // exists, and reading it the other way would block on every soft warning.
    for (const status of ["block", "unknown", "pending"] as const) {
      expect(statusForReadinessChecks([check("pass"), check(status, false)])).toBe("ready");
    }
  });

  it("does not let an optional pass rescue a required failure", () => {
    // Control for the case above: optional checks are ignored in BOTH
    // directions, so a required block still decides.
    expect(statusForReadinessChecks([check("pass", false), check("block")])).toBe("blocked");
  });

  it("reads only status and required, not the code, message or evidence", () => {
    const noisy: FlowReadinessCheck = {
      code: "provider_active",
      status: "pass",
      required: true,
      message: "anything",
      evidence: { active: false, count: 0, note: null },
    };
    // `evidence.active: false` is data for the reader, never an input to the
    // verdict -- a check that says pass, passes.
    expect(statusForReadinessChecks([noisy])).toBe("ready");
  });
});
