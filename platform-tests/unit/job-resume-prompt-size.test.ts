import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { buildJobResumePrompt, buildJobSystemPrompt } from "../../runtime/src/jobs/model/prompt.js";
import type { Job, Run, Task } from "../../runtime/src/orchestration/types.js";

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
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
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

/**
 * Truncated model-facing text says so, and says where the rest is.
 *
 * The Living Plan excerpt was capped at 600 characters with a bare "\n..." and
 * nothing else. An ellipsis alone reads as the end of a short plan rather than
 * as a cut, and a coordinator that believes it has the whole plan does not go
 * and read the file. Operator rule: if it is truncated, say so.
 */
describe("job system prompt plan excerpt", () => {
  function run(): Run {
    return {
      id: "77777777-7777-4777-8777-777777777777",
      jobId: "33333333-3333-4333-8333-333333333333",
      instruction: "Do the work.",
      createdAt: new Date().toISOString(),
      status: "active",
      tasks: [],
      dependsOn: [],
      order: 0,
    } as Run;
  }

  // The excerpt is taken from ## Status / ## Phases / ## Operator Decisions.
  const section = (body: string) => `## Status\n\n${body}\n`;

  it("says the excerpt was truncated and where the whole plan is", async () => {
    const long = section("Reconcile every section against the approved reference. ".repeat(30));
    const prompt = await buildJobSystemPrompt(buildJob(), run(), "captain", long);

    expect(prompt).toContain("## Living Plan (current)");
    expect(prompt).toContain("This excerpt is truncated at 600 characters.");
    expect(prompt).toContain("`workspace_read_file` on `plan.md`");
  });

  it("says nothing about truncation when the whole excerpt fits", async () => {
    const short = section("Two short lines.\nNothing else outstanding.");
    const prompt = await buildJobSystemPrompt(buildJob(), run(), "captain", short);

    expect(prompt).toContain("## Living Plan (current)");
    expect(prompt).toContain("Two short lines.");
    expect(prompt).not.toContain("truncated at 600 characters");
  });
});
