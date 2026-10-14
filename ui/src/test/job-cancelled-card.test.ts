import { describe, expect, it } from "vitest";
import { parseJobCancelledMarker } from "@/components/chat/JobCancelledCard";

describe("parseJobCancelledMarker", () => {
  it("parses the current job_cancel worker marker and hides the instruction footer", () => {
    const text = `[[oc:job-cancelled]]
Job dcfb89e6-8873-4dba-8e91-488a5c9b7cfe has been cancelled by agent:coordinator:subagent:job-dcfb89e6-8873-4dba-8e91-488a5c9b7cfe-6de76450-9964-462b-bd9a-d4ba29c3bbea.
Reason: Operator requested stop everything.
Stop work now. Do not call task_complete, task_fail, task_drop, or task_log for cancelled tasks.`;

    expect(parseJobCancelledMarker(text)).toEqual({
      jobId: "dcfb89e6-8873-4dba-8e91-488a5c9b7cfe",
      actor: "agent:coordinator:subagent:job-dcfb89e6-8873-4dba-8e91-488a5c9b7cfe-6de76450-9964-462b-bd9a-d4ba29c3bbea",
      reason: "Operator requested stop everything.",
    });
  });

  it("parses the operator label an RPC-initiated stop carries", () => {
    // job.cancel behind Stop on the job page has no caller session, so it names
    // the operator and the client they pressed Stop in. The actor line is the
    // one part of this text anything parses, and the label has to survive it:
    // the capture is non-greedy up to the first full stop.
    const text = `[[oc:job-cancelled]]
Job dcfb89e6-8873-4dba-8e91-488a5c9b7cfe has been cancelled by the operator (player-one-control-ui).
Reason: Stopped from the job page by the operator
Stop work now. Do not call task_complete, task_fail, task_drop, or task_log for cancelled tasks.`;

    expect(parseJobCancelledMarker(text)).toEqual({
      jobId: "dcfb89e6-8873-4dba-8e91-488a5c9b7cfe",
      actor: "the operator (player-one-control-ui)",
      reason: "Stopped from the job page by the operator",
    });
  });

  it("returns null for normal user text", () => {
    expect(parseJobCancelledMarker("Please stop everything.")).toBeNull();
  });
});
