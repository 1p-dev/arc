import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildTaskWorkerContext } from "../../easyclaw/src/jobs/model/coordination-context.js";
import type { Job, Task, WorkspaceRef } from "../../easyclaw/src/orchestration/types.js";

/**
 * A truncated excerpt says it was truncated, and says where the rest is.
 *
 * `extractPlanContext` caps the worker's `## Plan Context` at 800 characters. It
 * used to append a bare `"\n..."` and nothing else, which reads as the end of a
 * short plan rather than as a cut — so a worker that believes it has the whole
 * plan does not go and read the file. Operator rule: if it is truncated, say so.
 *
 * Driven through `buildTaskWorkerContext` rather than the private extractor, so
 * the assertion is on what a worker actually receives.
 */

const BASE = "jobs/2026/Aug/plan-context";

let directory: string;
let workspace: WorkspaceRef;

function job(): Job {
  return {
    id: "88888888-8888-4888-8888-888888888888",
    slug: "plan-context",
    title: "Plan Context",
    shortDescription: "…",
    description: "…",
    status: "active",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaces: [workspace],
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members: [],
      config: { planApproval: false, requirePlanning: false },
    },
    runs: [],
  } as Job;
}

function task(): Task {
  return {
    id: "task-1",
    jobId: "88888888-8888-4888-8888-888888888888",
    runId: "run-1",
    title: "Reconcile the sections",
    description: "…",
    status: "claimed",
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: new Date().toISOString(),
    workspaceIndexes: [0],
  } as Task;
}

function writePlan(statusBody: string): void {
  writeFileSync(join(directory, BASE, "plan.md"), `## Status\n\n${statusBody}\n`, "utf8");
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "worker-plan-context-"));
  mkdirSync(join(directory, BASE), { recursive: true });
  workspace = { provider: "local", uri: directory, path: BASE, workspaceId: "ws-1" };
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe("worker plan context truncation", () => {
  it("says the excerpt was truncated and where the whole plan is", async () => {
    // Comfortably over the 800-character cap.
    writePlan("Reconcile every section against the approved reference. ".repeat(40));

    const context = await buildTaskWorkerContext(job(), task(), [workspace]);

    expect(context).toContain("## Plan Context");
    expect(context).toContain("This excerpt is truncated at 800 characters.");
    expect(context).toContain("`workspace_read_file` on `plan.md`");
  });

  it("says nothing about truncation when the whole excerpt fits", async () => {
    writePlan("Two short lines.\nNothing else outstanding.");

    const context = await buildTaskWorkerContext(job(), task(), [workspace]);

    expect(context).toContain("## Plan Context");
    expect(context).toContain("Two short lines.");
    expect(context).not.toContain("truncated at 800 characters");
    // and no bare ellipsis pretending the plan ended
    expect(context).not.toContain("Nothing else outstanding.\n...");
  });
});
