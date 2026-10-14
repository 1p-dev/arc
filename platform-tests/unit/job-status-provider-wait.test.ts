import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createJobStatusTool } from "../../runtime/src/agents/tools/jobs/job-status.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { saveRuns } from "../../runtime/src/jobs/store/runs.js";
import { saveTasks } from "../../runtime/src/jobs/store/tasks.js";
import type { Job, OrchestratorState } from "../../runtime/src/orchestration/types.js";

const JOB_ID = "job-status-provider-wait";

function makeJob(orchestrator: OrchestratorState): Job {
  const iso = new Date(Date.now() - 30 * 60_000).toISOString();
  return {
    id: JOB_ID,
    title: "Held by provider capacity",
    description: "A job whose auto-resume is waiting for provider capacity.",
    status: "active",
    createdAt: iso,
    updatedAt: iso,
    workspaces: [],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    orchestrator,
  };
}

async function statusFor(orchestrator: OrchestratorState): Promise<Record<string, unknown>> {
  await saveJob(makeJob(orchestrator));
  await saveRuns(JOB_ID, []);
  await saveTasks(JOB_ID, []);
  const tool = createJobStatusTool();
  const result = (await tool.execute("t", { jobId: JOB_ID })) as {
    content: Array<{ text: string }>;
  };
  const parsed = JSON.parse(result.content[0].text) as Record<string, unknown>;
  return (parsed.attention ?? parsed.state ?? parsed) as Record<string, unknown>;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-status-provider-wait-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// The original incident question was "are we doing any work? Where are we?" and
// the honest answer needed a dig through coordinator transcripts. job_status is
// where that answer belongs.
describe("job_status during a provider-capacity hold", () => {
  const armed = {
    needsResume: true,
    needsResumeReason: "Run has no tasks",
    needsResumeSince: new Date(Date.now() - 20 * 60_000).toISOString(),
  } as const;

  it("names the wait, its end, and that no budget is being spent", async () => {
    const until = new Date(Date.now() + 25 * 60_000).toISOString();
    const state = await statusFor({ ...armed, waitingOnProviderUntil: until });

    expect(state.state).toBe("recovering");
    expect(state.waitingOnProviderUntil).toBe(until);
    const message = String(state.message ?? "");
    expect(message).toContain("rate-limited");
    expect(message).toContain(until);
    expect(message).toMatch(/no resume attempts are being spent/i);
    // It must read as expected and self-clearing, not as a fault to act on.
    expect(message).toMatch(/resumes on its own/i);
  });

  it("reports a plain recovering state when no wait is recorded", async () => {
    const state = await statusFor({ ...armed });

    expect(state.state).toBe("recovering");
    expect(state.waitingOnProviderUntil).toBeUndefined();
    expect(state.message).toBeUndefined();
  });

  // A stale timestamp must not tell the operator to keep waiting on a window
  // that has already passed.
  it("ignores a wait whose window has already elapsed", async () => {
    const state = await statusFor({
      ...armed,
      waitingOnProviderUntil: new Date(Date.now() - 60_000).toISOString(),
    });

    expect(state.state).toBe("recovering");
    expect(state.waitingOnProviderUntil).toBeUndefined();
    expect(state.message).toBeUndefined();
  });

  it("does not mask a pending-review question with the provider wait", async () => {
    const state = await statusFor({
      ...armed,
      waitingOnProviderUntil: new Date(Date.now() + 25 * 60_000).toISOString(),
      pendingReview: {
        summary: "Which account should I bill this to?",
        requestedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      },
    } as OrchestratorState);

    // An operator question outranks a capacity wait: the job needs a human.
    expect(state.state).toBe("needs_input");
  });
});
