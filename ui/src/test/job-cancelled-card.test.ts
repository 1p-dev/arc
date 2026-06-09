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

  it("returns null for normal user text", () => {
    expect(parseJobCancelledMarker("Please stop everything.")).toBeNull();
  });
});
