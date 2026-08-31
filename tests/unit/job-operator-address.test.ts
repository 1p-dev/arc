/**
 * #525: a job resumed from a newer chat kept asking the chat it was created in,
 * and that chat answered from a superseded objective and stopped the run.
 *
 * The address the platform writes to now moves with the operator, while the
 * provenance of the job does not. These tests hold both halves: the current
 * chat gets the traffic, and `createdBySession` never moves.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import {
  buildJobCancellationTurn,
  buildJobCompletionTurn,
} from "../../easyclaw/src/jobs/orchestrator/completion-turn.js";
import { resolveJobOperatorSession } from "../../easyclaw/src/jobs/model/operator-address.js";
import { getJob, saveJob } from "../../easyclaw/src/jobs/store/jobs.js";
import { createJobProvideInputTool, createJobRequestInputTool } from "../../easyclaw/src/agents/tools/jobs/job-operator-input.js";
import { createJobResumeTool } from "../../easyclaw/src/agents/tools/jobs/job-resume.js";
import type { Job } from "../../easyclaw/src/orchestration/types.js";

const JOB_ID = "job-525";
const OLD_CHAT = "agent:main:aa:chat-that-created-it";
const NEW_CHAT = "agent:main:aa:chat-that-resumed-it";

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    title: "Weekly rollout",
    description: "Work the operator asked for.",
    status: "active",
    createdAt: "2026-08-20T18:00:00.000Z",
    updatedAt: "2026-08-20T18:00:00.000Z",
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    createdBySession: OLD_CHAT,
    ...overrides,
  } as Job;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-operator-address-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
  vi.clearAllMocks();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("resolveJobOperatorSession", () => {
  it("prefers the chat currently steering the job", () => {
    expect(
      resolveJobOperatorSession({ createdBySession: OLD_CHAT, operatorSession: NEW_CHAT }),
    ).toBe(NEW_CHAT);
  });

  it("falls back to the chat that created it", () => {
    expect(resolveJobOperatorSession({ createdBySession: OLD_CHAT })).toBe(OLD_CHAT);
  });

  it("is undefined when a job has neither, and ignores blanks", () => {
    expect(resolveJobOperatorSession({})).toBeUndefined();
    expect(resolveJobOperatorSession({ operatorSession: "   ", createdBySession: OLD_CHAT })).toBe(
      OLD_CHAT,
    );
  });
});

describe("a job resumed from another chat", () => {
  it("asks its pending-review question in the chat that resumed it", async () => {
    await saveJob(makeJob());
    const resume = createJobResumeTool(undefined, NEW_CHAT);
    await resume.execute("call-1", { jobId: JOB_ID, reason: "New objective: ship the rollout." });

    const asked: string[] = [];
    const requestInput = createJobRequestInputTool(
      async ({ sessionKey }: { sessionKey: string }) => {
        asked.push(sessionKey);
        return { runId: "run-1" };
      },
      { agentId: "coordinator", sessionKey: "agent:coordinator:subagent:job-525" },
    );
    const result = (await requestInput.execute("call-2", {
      jobId: JOB_ID,
      summary: "The rollout list does not exist.",
      questions: ["Use list_main, or create a new list?"],
    })) as { content?: Array<{ text?: string }> };

    expect(asked).toEqual([NEW_CHAT]);
    expect(JSON.stringify(result)).toContain(NEW_CHAT);
    const stored = await getJob(JOB_ID);
    expect(stored?.orchestrator?.pendingReview?.callingSession).toBe(NEW_CHAT);
  });

  it("keeps its provenance where it was", async () => {
    await saveJob(makeJob());
    const resume = createJobResumeTool(undefined, NEW_CHAT);
    await resume.execute("call-1", { jobId: JOB_ID, reason: "Picked up here." });

    const stored = await getJob(JOB_ID);
    expect(stored?.createdBySession).toBe(OLD_CHAT);
    expect(stored?.operatorSession).toBe(NEW_CHAT);
  });

  it("reports completion and cancellation to the chat that resumed it", async () => {
    const job = makeJob({ operatorSession: NEW_CHAT });
    const completion = buildJobCompletionTurn({ ...job, status: "completed" }, "All done.");
    const cancellation = buildJobCancellationTurn({ ...job, status: "cancelled" }, "Stopped.");

    expect(completion?.sessionKey).toBe(NEW_CHAT);
    expect(cancellation?.sessionKey).toBe(NEW_CHAT);
  });
});

describe("a resume with nobody behind it", () => {
  it("leaves the address alone", async () => {
    // The orchestrator's own timer resume carries no chat. It must not claim
    // the job's operator traffic, or an automatic retry would silently move
    // the conversation.
    await saveJob(makeJob({ operatorSession: NEW_CHAT }));
    const resume = createJobResumeTool(undefined, undefined);
    await resume.execute("call-1", { jobId: JOB_ID, reason: "Automatic retry." });

    const stored = await getJob(JOB_ID);
    expect(stored?.operatorSession).toBe(NEW_CHAT);
    expect(stored?.createdBySession).toBe(OLD_CHAT);
  });
});

describe("answering a job's question", () => {
  it("makes the answering chat the one the job talks to", async () => {
    await saveJob(
      makeJob({
        orchestrator: {
          pendingReview: {
            summary: "Blocked on a list.",
            questions: ["Which list?"],
            requestedAt: "2026-08-20T18:52:16.689Z",
            callingSession: OLD_CHAT,
          },
        },
      }),
    );

    const provideInput = createJobProvideInputTool(undefined, tmpDir, {
      agentId: "main",
      sessionKey: NEW_CHAT,
    });
    await provideInput.execute("call-1", { jobId: JOB_ID, answer: "Use list_main." });

    const stored = await getJob(JOB_ID);
    expect(stored?.operatorSession).toBe(NEW_CHAT);
    expect(stored?.createdBySession).toBe(OLD_CHAT);
    expect(stored?.orchestrator?.pendingReview).toBeUndefined();
  });
});
