import { describe, expect, it } from "vitest";
import {
  DRIFT_EVERY_STEPS,
  DRIFT_NUDGE_NOTICE,
  DRIFT_NUDGE_RULE_ID,
  DRIFT_NUDGE_TEXT,
  driftBucketForSteps,
  harnessDriftNudgeText,
  isDriftNudgeDue,
  isDriftNudgeEligible,
} from "./drift.js";

/**
 * The periodic drift reminder for arc harness workers (`drift.ts`): fires at 200, 400, 600, ..., never sooner;
 * eligible only for ACP harness sessions inside an arc (never outside an arc and never for embedded agent sessions);
 * exact fixed text with nothing added beyond Arc's standard system-notice marker.
 */

const EXACT_TEXT =
  "LLMs often drift off target after long periods of work, forget their original task, have you done that? If so, please correct";

describe("drift nudge schedule and text", () => {
  it("uses the exact fixed text under Arc's standard system-notice tag, with nothing else added", () => {
    expect(DRIFT_EVERY_STEPS).toBe(200);
    expect(DRIFT_NUDGE_RULE_ID).toBe("drift");
    expect(DRIFT_NUDGE_TEXT).toBe(EXACT_TEXT);
    expect(harnessDriftNudgeText()).toBe(
      `[System notice from Arc (${DRIFT_NUDGE_NOTICE}). Not the operator, and not your manager.] ${EXACT_TEXT}`,
    );
  });

  it("fires at 200, 400, 600, ... and never sooner", () => {
    let bucket = 0;
    const firedAt: number[] = [];
    for (let step = 1; step <= 650; step++) {
      if (isDriftNudgeDue(step, bucket)) {
        firedAt.push(step);
        bucket = driftBucketForSteps(step);
      }
    }
    expect(firedAt).toEqual([200, 400, 600]);
  });

  it("fires once per bucket even if a seam is delayed past the multiple, then waits for the next multiple", () => {
    expect(isDriftNudgeDue(199, 0)).toBe(false);
    expect(isDriftNudgeDue(201, 0)).toBe(true);
    const afterFirst = driftBucketForSteps(201);
    expect(afterFirst).toBe(1);
    expect(isDriftNudgeDue(399, afterFirst)).toBe(false);
    expect(isDriftNudgeDue(400, afterFirst)).toBe(true);
  });

  it("is eligible only for ACP harness sessions in an arc, never outside an arc and never for embedded agents", () => {
    expect(isDriftNudgeEligible("agent:agy-pc:acp:11111111-1111-1111-1111-111111111111", true)).toBe(true);
    expect(isDriftNudgeEligible("agent:arc-coder:acp:22222222-2222-2222-2222-222222222222", true)).toBe(true);
    expect(isDriftNudgeEligible("agent:codex:acp:33333333-3333-3333-3333-333333333333", true)).toBe(true);

    // Outside an arc: never eligible.
    expect(isDriftNudgeEligible("agent:agy-pc:acp:11111111-1111-1111-1111-111111111111", false)).toBe(false);
    expect(isDriftNudgeEligible("agent:arc-coder:acp:22222222-2222-2222-2222-222222222222", false)).toBe(false);

    // Embedded agent sessions (even inside an arc): never eligible.
    expect(isDriftNudgeEligible("agent:main:main", true)).toBe(false);
    expect(isDriftNudgeEligible("agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e", true)).toBe(
      false,
    );
    expect(isDriftNudgeEligible("agent:coder:subagent:44444444-4444-4444-4444-444444444444", true)).toBe(false);
  });
});
