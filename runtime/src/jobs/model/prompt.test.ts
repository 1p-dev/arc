// The coordinator's first-turn and resume prompts.
//
// These two builders produce the first thing a coordinator ever reads and the
// first thing it reads on every resume. Prompt bytes are a frozen contract, so
// what is pinned here is the STRUCTURE and every conditional branch: which
// template is loaded, which placeholders are interpolated, which blocks appear
// and in what order, and where the clipping falls. The templates themselves
// (assets/jobs/*.md) are pinned by their opening lines, so an edit to an asset
// that changed a byte would show up here.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import type { Job, Run, Task } from "../../orchestration/types.js";
import { createProject, linkEntity } from "../../projects/store.js";
import { buildJobResumePrompt, buildJobSystemPrompt, formatTaskWorkspaceRefs } from "./prompt.js";

const T = "2026-08-01T00:00:00.000Z";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "jobs-core-prompt-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  const project = createProject({ name: "Acme" });
  linkEntity("job", "job-1", project.id);
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function job(over: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    title: "Ship the thing",
    description: "d",
    status: "active",
    createdAt: T,
    updatedAt: T,
    workspaces: [
      { provider: "local", uri: "/w", path: "jobs/x", workspaceId: "ws-1", label: "Main" },
    ],
    team: {
      coordinator: { agentId: "coord", role: "lead", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    ...over,
  };
}

function run(over: Partial<Run> = {}): Run {
  return {
    id: "run-1",
    jobId: "job-1",
    instruction: "Write three haiku",
    createdAt: T,
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    ...over,
  };
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    jobId: "job-1",
    runId: "run-1",
    title: "Write the haiku",
    description: "three lines",
    status: "pending",
    dependsOn: [],
    createdBy: "coord",
    createdAt: T,
    ...over,
  };
}

function teamWith(
  config: Partial<Job["team"]["config"]>,
  members: Job["team"]["members"] = [],
): Job["team"] {
  return {
    coordinator: { agentId: "coord", role: "lead", mode: "normal" },
    members,
    config: { planApproval: false, ...config },
  };
}

describe("formatTaskWorkspaceRefs", () => {
  const workspaces = [
    { provider: "local", uri: "/w", path: "jobs/x", workspaceId: "ws-1", label: "Main" },
    { provider: "gdrive", uri: "gdrive://d", mountPath: "/mnt/d" },
  ];

  it("renders a workspace line with its label, id, basePath and mount", () => {
    expect(formatTaskWorkspaceRefs(task({ workspaceIndexes: [0] }), workspaces)).toBe(
      '- [0] local:/w (Main) workspaceId="ws-1" basePath="jobs/x"',
    );
    expect(formatTaskWorkspaceRefs(task({ workspaceIndexes: [1] }), workspaces)).toBe(
      "- [1] gdrive:gdrive://d [mount: /mnt/d]",
    );
  });

  it("defaults to workspace 0 when the task names none", () => {
    expect(formatTaskWorkspaceRefs(task(), workspaces)).toContain("- [0] local:/w");
  });

  it("says so instead of silently dropping an index that points at nothing", () => {
    expect(formatTaskWorkspaceRefs(task({ workspaceIndexes: [7] }), workspaces)).toBe(
      "- [7] (invalid workspace index)",
    );
  });

  it("reports index 0 as invalid when the job has no workspaces at all", () => {
    // The `|| "- [0] primary workspace"` fallback beside this is unreachable:
    // an empty `workspaceIndexes` already defaults to `[0]`, so the map always
    // produces one line. Pinned as the string a coordinator would actually be
    // shown. (coordination-context's own worker-context builder DOES reach its
    // equivalent fallback, because it filters missing workspaces out first.)
    expect(formatTaskWorkspaceRefs(task({ workspaceIndexes: [] }), [])).toBe(
      "- [0] (invalid workspace index)",
    );
  });
});

describe("buildJobSystemPrompt", () => {
  it("loads the coordinator template and interpolates the job title into it", async () => {
    const text = await buildJobSystemPrompt(job(), run(), "parallel");
    expect(text.startsWith("# Job Coordinator: Ship the thing")).toBe(true);
    expect(text).not.toContain("{{jobTitle}}");
    expect(text).not.toContain("{{agentSelectionBlock}}");
  });

  it("lays out the objective, the run, the workspaces, the team and the strategy", async () => {
    const text = await buildJobSystemPrompt(job(), run(), "parallel");

    expect(text).toContain("## Job Objective");
    expect(text).toContain("Write three haiku");
    expect(text).toContain("## Current Run");
    expect(text).toContain("Run ID: run-1");
    expect(text).toContain("When creating tasks, use run ID: run-1");
    expect(text).toContain("## Workspaces");
    expect(text).toContain('- [0] local:/w (Main) workspaceId="ws-1" basePath="jobs/x"');
    expect(text).toContain("## Team");
    expect(text).toContain("Role: lead (normal mode)");
    expect(text).toContain("Strategy: parallel");
    expect(text.endsWith("\nJob ID: job-1")).toBe(true);
  });

  it("says there are no members rather than leaving the list blank, and lists them when there are", async () => {
    expect(await buildJobSystemPrompt(job(), run(), "s")).toContain(
      "(no team members assigned -- assign agents to tasks as needed)",
    );

    const withMembers = job({
      team: teamWith({}, [
        { agentId: "coder", role: "worker", capabilities: ["ts", "sql"] },
        { agentId: "writer", role: "worker" },
      ]),
    });
    const text = await buildJobSystemPrompt(withMembers, run(), "s");
    expect(text).toContain("- coder (worker): ts, sql");
    expect(text).toContain("- writer (worker)");
  });

  it("includes the run's own plan when it has one", async () => {
    expect(await buildJobSystemPrompt(job(), run({ plan: "do A then B" }), "s")).toContain(
      "Run plan:\ndo A then B",
    );
  });

  it("excerpts the living plan from Status to the first Decisions heading, and says where the rest is", async () => {
    const plan = [
      "# Plan",
      "## Status",
      "Phase 1 running",
      "## Phases",
      "- [ ] write",
      "## Decisions",
      "should not appear",
    ].join("\n");

    const text = await buildJobSystemPrompt(job(), run(), "s", plan);

    expect(text).toContain("## Living Plan (current)");
    expect(text).toContain("Phase 1 running");
    expect(text).toContain("- [ ] write");
    expect(text).not.toContain("should not appear");
    expect(text).toContain("PLAN MANAGEMENT:");
  });

  it("says the excerpt was cut, so a coordinator does not think it has the whole plan", async () => {
    const plan = ["## Status", "x".repeat(2000)].join("\n");
    const text = await buildJobSystemPrompt(job(), run(), "s", plan);
    expect(text).toMatch(/workspace_read_file/);
    expect(text).toContain("## Living Plan (current)");
  });

  it("adds no plan block for a blank plan, or one with nothing to excerpt", async () => {
    for (const plan of [undefined, null, "   ", "# Plan\nno headings we collect"]) {
      const text = await buildJobSystemPrompt(job(), run(), "s", plan);
      expect(text).not.toContain("## Living Plan (current)");
    }
  });

  it("adds the consultation block only when planning is required", async () => {
    expect(await buildJobSystemPrompt(job(), run(), "s")).not.toContain(
      "## Operator Consultation Required",
    );
    const text = await buildJobSystemPrompt(
      job({ team: teamWith({ requirePlanning: true }) }),
      run(),
      "s",
    );
    expect(text).toContain("## Operator Consultation Required");
    expect(text).toContain("operator_ask(question, context, urgency)");
  });

  it("adds the approval block only when plan approval is on", async () => {
    expect(await buildJobSystemPrompt(job(), run(), "s")).not.toContain("## Plan Approval");
    expect(
      await buildJobSystemPrompt(job({ team: teamWith({ planApproval: true }) }), run(), "s"),
    ).toContain("## Plan Approval");
  });

  it("builds the sandbox section from the job's own settings", async () => {
    const sandboxed = job({
      team: teamWith({
        sandbox: {
          enabled: true,
          strategy: "gateway",
          allowedPaths: ["/w/jobs/x"],
          denyNetwork: true,
          deniedCommands: ["curl", "wget"],
        },
      }),
    });

    const text = await buildJobSystemPrompt(sandboxed, run(), "s");

    expect(text).toContain("## Sandbox Mode");
    expect(text).toContain("The gateway sandbox is active for all spawned sessions.");
    expect(text).toContain("- `/w/jobs/x`");
    expect(text).toContain("Network access is **disabled** for task agents.");
    expect(text).toContain("Task agents must NOT run these commands: `curl`, `wget`");
  });

  it("falls back to the job's local workspace uris when the sandbox names no paths", async () => {
    const sandboxed = job({
      workspaces: [
        { provider: "local", uri: "/w" },
        { provider: "gdrive", uri: "gdrive://d" },
      ],
      team: teamWith({ sandbox: { enabled: true } }),
    });

    const text = await buildJobSystemPrompt(sandboxed, run(), "s");
    expect(text).toContain("- `/w`");
    expect(text).not.toContain("- `gdrive://d`");
  });

  it("adds nothing about sandboxing when the sandbox is off", async () => {
    const off = job({ team: teamWith({ sandbox: { enabled: false, denyNetwork: true } }) });
    expect(await buildJobSystemPrompt(off, run(), "s")).not.toContain("## Sandbox Mode");
  });

  it("carries the project-scope failure into the agent selection block instead of an empty roster", async () => {
    const unbound = job({ id: "job-unbound" });
    const text = await buildJobSystemPrompt(unbound, run(), "s");
    expect(text).toMatch(/must belong to exactly one Project/);
  });
});

describe("buildJobResumePrompt", () => {
  it("loads the resume template, prefixes it and interpolates the job title", async () => {
    const text = await buildJobResumePrompt(job(), []);
    expect(
      text.startsWith('[Subagent Context] You are resuming coordination of job: "Ship the thing".'),
    ).toBe(true);
    expect(text).not.toContain("{{jobTitle}}");
    expect(text.endsWith("\nJob ID: job-1")).toBe(true);
  });

  it("surfaces the resume reason, which is where an operator's answer arrives", async () => {
    // Without this the coordinator resumes blind, sees no answer and
    // re-escalates the same question (invoice-chaser 0e9b0a28).
    const text = await buildJobResumePrompt(
      job(),
      [],
      undefined,
      "The operator said: use haiku form",
    );
    expect(text).toContain("## Why you're being resumed");
    expect(text).toContain("The operator said: use haiku form");
  });

  it.each([[undefined], [""], ["   "], ["Unknown"]])(
    "omits the reason block for %s",
    async (reason) => {
      const text = await buildJobResumePrompt(job(), [], undefined, reason as string | undefined);
      expect(text).not.toContain("## Why you're being resumed");
    },
  );

  it("renders each pending task with its status, ids, dependencies and workspaces", async () => {
    const text = await buildJobResumePrompt(job(), [
      task({ status: "approved", dependsOn: ["task-0"], plan: "approved plan text" }),
    ]);

    expect(text).toContain('- [approved] "Write the haiku" (ID: task-1, Run: run-1)');
    expect(text).toContain("  Description: three lines");
    expect(text).toContain("  Approved plan: approved plan text");
    expect(text).toContain("  Depends on: task-0");
    expect(text).toContain("  Workspaces:");
    expect(text).toContain('  - [0] local:/w (Main) workspaceId="ws-1" basePath="jobs/x"');
  });

  it("clips a long description and plan, because this prompt is re-persisted on every resume", async () => {
    const long = "y".repeat(1000);
    const text = await buildJobResumePrompt(job(), [task({ description: long, plan: long })]);

    expect(text).not.toContain(long);
    expect(text).toContain("Descriptions above are clipped.");
    expect(text).toContain("job_status({ jobId, taskId })");
  });

  it("says there are no pending tasks, and then does NOT offer to expand them", async () => {
    const text = await buildJobResumePrompt(job(), []);
    expect(text).toContain("No pending tasks.");
    expect(text).not.toContain("Descriptions above are clipped.");
  });

  it("always tells the coordinator to prefer resuming a worker over spawning one", async () => {
    const text = await buildJobResumePrompt(job(), []);
    expect(text).toContain("worker_list({ jobId, runId, includeTerminal: true })");
    expect(text).toContain(
      "Prefer resuming an existing worker session over spawning a replacement.",
    );
  });

  it("names a previous session when there was one, and warns off session_digest", async () => {
    const text = await buildJobResumePrompt(job(), [], "agent:coord:subagent:job-job-1-run-0");

    expect(text).toContain("## Previous Session");
    expect(text).toContain("`agent:coord:subagent:job-job-1-run-0`");
    expect(text).toContain("Do not call `session_digest` automatically");

    expect(await buildJobResumePrompt(job(), [])).not.toContain("## Previous Session");
  });

  it("carries the sandbox section on resume too", async () => {
    const sandboxed = job({ team: teamWith({ sandbox: { enabled: true, strategy: "gateway" } }) });
    expect(await buildJobResumePrompt(sandboxed, [])).toContain("## Sandbox Mode");
  });
});
