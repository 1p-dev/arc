import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { buildJobResumePrompt } from "../../plugin/src/job-prompt.js";
import type { Job, Task } from "../../plugin/src/types.js";

/**
 * The resume prompt is injected on EVERY coordinator wake, so whatever it
 * carries is re-persisted in the transcript each time. It used to include every
 * pending task's description in full: 53 of these in one prod thread averaged
 * 4,047 characters, the second-largest repeated payload in it.
 *
 * Descriptions are now clipped to 200 characters, the same treatment `plan`
 * already had here, and the prompt says where to get the rest. Clipped rather
 * than removed on purpose: this prompt is the coordinator's whole briefing on
 * wake, and a coordinator that cannot tell what a pending task is may re-plan
 * or drop it, which is the worse failure.
 *
 * Red on the old code: the prompt grew without bound with the pending board.
 */

const PENDING_TASKS = 50;
const DESCRIPTION = "Reconcile the rendered section against the approved reference and record each difference. ".repeat(23);

let directory: string;

function buildJob(): Job {
  const now = new Date().toISOString();
  return {
    id: "33333333-3333-4333-8333-333333333333",
    slug: "resume-prompt",
    title: "Resume Prompt Size",
    shortDescription: "A job with a large pending board.",
    description: "Reconcile everything.",
    status: "active",
    createdAt: now,
    updatedAt: now,
    workspaces: [{ provider: "local", uri: "/workspaces/acme", workspaceId: "ws-1", path: "jobs/2026/Aug/resume-prompt" }],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members: [{ agentId: "arya", role: "worker" }],
      config: { planApproval: false, requirePlanning: false },
    },
    runs: [],
  } as Job;
}

function buildPendingTask(index: number): Task {
  return {
    id: `task-${String(index).padStart(4, "0")}`,
    jobId: "33333333-3333-4333-8333-333333333333",
    runId: "44444444-4444-4444-8444-444444444444",
    title: `Reconcile section ${index}`,
    description: DESCRIPTION,
    status: "pending",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
  } as Task;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-resume-prompt-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeEasyDb();
  closeDb();
  setEasyDbPathForTests(null);
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("coordinator resume prompt size", () => {
  it("stays bounded with a 50-task pending board of long descriptions", async () => {
    const tasks = Array.from({ length: PENDING_TASKS }, (_, index) => buildPendingTask(index));
    const prompt = await buildJobResumePrompt(buildJob(), tasks);

    // Unclipped this fixture is over 100,000 characters.
    expect(prompt.length).toBeLessThan(40_000);
    expect(prompt).not.toContain(DESCRIPTION);
  });

  it("keeps enough of each task to recognise it, and says where the rest is", async () => {
    const tasks = [buildPendingTask(0)];
    const prompt = await buildJobResumePrompt(buildJob(), tasks);

    expect(prompt).toContain("Reconcile section 0");
    expect(prompt).toContain("task-0000");
    expect(prompt).toContain(DESCRIPTION.slice(0, 200));
    expect(prompt).not.toContain(DESCRIPTION.slice(0, 210));
    expect(prompt).toContain("job_status({ jobId, taskId })");
  });

  it("does not point at a clip when there is nothing above to clip", async () => {
    const prompt = await buildJobResumePrompt(buildJob(), []);

    expect(prompt).toContain("No pending tasks.");
    expect(prompt).not.toContain("Descriptions above are clipped");
  });

  it("leaves a short description whole rather than adding an ellipsis to it", async () => {
    const short = { ...buildPendingTask(1), description: "Check the footer." };
    const prompt = await buildJobResumePrompt(buildJob(), [short]);

    expect(prompt).toContain("Description: Check the footer.");
    expect(prompt).not.toContain("Check the footer....");
  });
});
