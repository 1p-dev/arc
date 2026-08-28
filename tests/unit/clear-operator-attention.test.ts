// Regression for job dd90e750: a cleanly-completed (or closed) job kept showing
// "Needs attention" because the orchestrator's "operator is steering"
// needsOperatorAt flag was never cleared on the terminal transition. The clear is
// now centralized in clearOperatorAttention and funnelled through every terminal
// path (job_close, the job.close RPC, run_complete, task_complete auto-complete,
// orchestrator auto-complete).

import { describe, it, expect } from "vitest";
import { clearOperatorAttention } from "../../plugin/src/job-safety.js";

describe("clearOperatorAttention", () => {
  it("clears every attention/resume flag but preserves unrelated orchestrator fields", () => {
    const out = clearOperatorAttention({
      needsOperatorAt: "2026-06-23T13:32:14.779Z",
      needsOperatorReason: "Operator is steering coordinator run aa5288d9; auto-resume paused.",
      bailedOutAt: "2026-06-23T13:00:00.000Z",
      operatorAlertedAt: "2026-06-23T13:01:00.000Z",
      operatorBubbleAt: "2026-06-23T13:02:00.000Z",
      needsResume: true,
      needsResumeReason: "stalled",
      needsResumeSince: "2026-06-23T13:03:00.000Z",
      pendingReview: { summary: "blocked on X" },
      // unrelated fields that MUST survive
      completionNotifiedAt: "2026-06-23T13:33:36.949Z",
      resumeAttempts: 2,
    } as NonNullable<import("openclaw/plugin-sdk/easy-orchestration").Job["orchestrator"]>);

    expect(out.needsOperatorAt).toBeUndefined();
    expect(out.needsOperatorReason).toBeUndefined();
    expect(out.bailedOutAt).toBeUndefined();
    expect(out.operatorAlertedAt).toBeUndefined();
    expect(out.operatorBubbleAt).toBeUndefined();
    expect(out.pendingReview).toBeUndefined();
    expect(out.needsResume).toBe(false);
    expect(out.needsResumeReason).toBeUndefined();
    expect(out.needsResumeSince).toBeUndefined();

    // preserved
    expect(out.completionNotifiedAt).toBe("2026-06-23T13:33:36.949Z");
    expect(out.resumeAttempts).toBe(2);
  });

  it("tolerates an undefined orchestrator (brand-new job)", () => {
    const out = clearOperatorAttention(undefined);
    expect(out.needsResume).toBe(false);
    expect(out.needsOperatorAt).toBeUndefined();
    expect(out.pendingReview).toBeUndefined();
  });
});
