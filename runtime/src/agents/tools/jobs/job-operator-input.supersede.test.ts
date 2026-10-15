/**
 * A coordinator's question replaces the orchestrator's earlier "needs you"
 * prompt for the same job (#722 point 3).
 *
 * The resume-cap park and the bail-out both say "the coordinator could not
 * resume". A coordinator calling job_request_input is alive, so that state
 * is stale the moment the question is asked; leaving it in place kept two
 * prompts with different option sets open in the operator's chat.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import type { Job } from "../../../orchestration/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { createJobRequestInputTool } from "./job-operator-input.js";

const JOB_ID = "job-ceda36be";
const CHAT = "agent:main:aa:operator-chat";
const EARLIER = "2026-09-10T13:20:44.000Z";

function parkedByTheCap(): Job {
  return {
    id: JOB_ID,
    title: "Phase B Nachbesserung Entity-Labels",
    description: "",
    status: "active",
    createdAt: EARLIER,
    updatedAt: EARLIER,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    createdBySession: CHAT,
    orchestrator: {
      resumeAttempts: 3,
      needsResume: true,
      needsResumeReason: "stale run",
      needsResumeSince: EARLIER,
      needsOperatorAt: EARLIER,
      needsOperatorReason: "Resume blocked by maxResumeAttempts=3.",
      operatorAlertedAt: EARLIER,
      operatorBubbleAt: EARLIER,
      bailedOutAt: EARLIER,
    },
  } as Job;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-request-input-supersede-"));
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("job_request_input on a job the resume cap already parked", () => {
  it("clears the earlier attention so one prompt is open, and keeps the question", async () => {
    await saveJob(parkedByTheCap());
    const delivered: string[] = [];
    const tool = createJobRequestInputTool(
      async ({ sessionKey }) => {
        delivered.push(sessionKey);
        return { runId: "run-1" };
      },
      { agentId: "coordinator", sessionKey: `agent:coordinator:subagent:job-${JOB_ID}` },
    );

    const result = await tool.execute("call-1", {
      jobId: JOB_ID,
      summary: "The label set is ambiguous.",
      questions: ["Use set A or set B?"],
    });

    expect(JSON.stringify(result)).toContain("pending-review");
    expect(delivered).toEqual([CHAT]);
    const stored = (await getJob(JOB_ID))!;
    expect(stored.orchestrator?.pendingReview?.questions).toEqual(["Use set A or set B?"]);
    expect(stored.orchestrator?.needsOperatorAt).toBeUndefined();
    expect(stored.orchestrator?.needsOperatorReason).toBeUndefined();
    expect(stored.orchestrator?.operatorAlertedAt).toBeUndefined();
    expect(stored.orchestrator?.operatorBubbleAt).toBeUndefined();
    expect(stored.orchestrator?.bailedOutAt).toBeUndefined();
    expect(stored.orchestrator?.needsResume).toBe(false);
    // The budget it spent is not refunded by asking a question.
    expect(stored.orchestrator?.resumeAttempts).toBe(3);
  });

  it("leaves a job with no earlier attention exactly as before (control)", async () => {
    const plain = parkedByTheCap();
    plain.orchestrator = { resumeAttempts: 1 };
    await saveJob(plain);
    const tool = createJobRequestInputTool(
      vi.fn(async () => ({ runId: "run-1" })),
      {
        agentId: "coordinator",
        sessionKey: `agent:coordinator:subagent:job-${JOB_ID}`,
      },
    );

    await tool.execute("call-1", { jobId: JOB_ID, summary: "s", questions: ["q?"] });

    const stored = (await getJob(JOB_ID))!;
    expect(stored.orchestrator?.pendingReview?.summary).toBe("s");
    expect(stored.orchestrator?.resumeAttempts).toBe(1);
    expect(stored.orchestrator?.needsResume).toBe(false);
  });
});
