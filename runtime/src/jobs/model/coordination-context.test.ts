// Characterisation pins for coordination-context (chunk 15 series 2).
//
// This module builds the strings a coordinator and a worker actually read when
// they wake up, and it had no direct suite -- only incidental cover through the
// prompt-builder and orchestrator tests. Two of its rules are scar tissue and
// are pinned as such: the plan and context files are read ONLY at the job's
// basePath (a leftover plan.md at the shared workspace root leaked into an
// unrelated coordinator on 2026-05-20), and transcript age answers null rather
// than Infinity when it cannot tell, so callers can fail safe.
//
// The agent-facing sentences are pinned by shape and by their load-bearing
// clauses rather than byte-for-byte: they are long, and a snapshot of them
// would fail on every wording change without saying which part mattered.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Job, Task, WorkspaceRef } from "../../orchestration/types.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { COPY_SHARED_FILE, COPY_SPECIAL_FILE, CopyRefusedError } from "../../workspaces/pinned-copy.js";
import { getJob, saveJob } from "../store/jobs.js";
import {
  backfillRunSessionKeys,
  buildCoordinatorContext,
  buildTaskWorkerContext,
  ensureJobWorkspaceSelection,
  escapeRegex,
  isActiveJob,
  makeCoordinationSessionKey,
  normaliseLocalPath,
  readPlanFile,
  resolveWorkspaceIdForLocalPathSync,
  transcriptAgeMs,
  workspaceErrorMessage,
} from "./coordination-context.js";

const T = "2026-08-01T00:00:00.000Z";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "jobs-core-coordination-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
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
    workspaces: [],
    team: {
      coordinator: { agentId: "coord", role: "lead", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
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

describe("workspaceErrorMessage", () => {
  it.each([
    ["invalid_workspace_path", "Invalid workspace path."],
    ["workspace_path_not_directory", "Requested path is not a directory."],
    ["workspace_path_not_file", "Requested path is not a file."],
    ["workspace_file_too_large", "File is too large to download via API."],
    ["workspace_upload_too_large", "File is too large to upload via API."],
    ["workspace_file_exists", "Target file already exists."],
    ["invalid_workspace_config", "Workspace configuration is invalid for this job."],
    ["invalid_workspace_selector", "Invalid workspace selector. Provide a valid workspaceIndex or workspaceLabel."],
  ])("turns %s into a sentence", (code, sentence) => {
    expect(workspaceErrorMessage(new Error(code))).toBe(sentence);
  });

  it("names the file a refused copy stopped on, by its workspace path", () => {
    expect(workspaceErrorMessage(new CopyRefusedError(COPY_SHARED_FILE, "t151/hard.txt"))).toBe(
      "'t151/hard.txt' is a hard link (another name on the disk shares its file), and a copy never reads through one. Delete it or replace it with an ordinary file, then try again.",
    );
    expect(workspaceErrorMessage(new CopyRefusedError(COPY_SPECIAL_FILE, "t151/socket"))).toBe(
      "'t151/socket' is a socket, a pipe or a device, which a copy cannot carry.",
    );
  });

  it("names the provider it does not support", () => {
    expect(workspaceErrorMessage(new Error("unsupported_workspace_provider:ftp"))).toBe(
      "Unsupported workspace provider: ftp",
    );
    // The `?? "unknown"` fallback beside this is unreachable: `split(":")[1]`
    // on a string that reached here (it starts with the prefix, so it has a
    // colon) is at worst the empty string, which `??` passes through. Pinned as
    // the behaviour that ships, not as the behaviour the code reads like.
    expect(workspaceErrorMessage(new Error("unsupported_workspace_provider:"))).toBe(
      "Unsupported workspace provider: ",
    );
  });

  it("explains a permission error instead of leaking a bare EACCES", () => {
    // Files written by an rclone daemon running as the wrong user are
    // unwritable for the runtime; the operator needs to be told that, not
    // shown an errno.
    for (const raw of ["EACCES: permission denied, open '/w/f'", "EPERM: operation not permitted"]) {
      expect(workspaceErrorMessage(new Error(raw))).toMatch(/owned by another system user/);
      expect(workspaceErrorMessage(new Error(raw))).toMatch(/rclone daemon is running as the wrong user/);
    }
  });

  it("does not mistake a word merely containing EACCES for the errno", () => {
    expect(workspaceErrorMessage(new Error("NOEACCESS something"))).toBe("NOEACCESS something");
  });

  it("never carries a host path: an errno becomes a sentence and any other absolute path is removed", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/home/u/.1p/workspaces/w/a/b'"), {
      code: "ENOENT",
    });
    expect(workspaceErrorMessage(enoent)).toBe("the path you gave: that path does not exist (ENOENT).");
    const uncoded = new Error("copy failed at /home/u/.1p/workspaces/w/a/b: disk gone");
    expect(workspaceErrorMessage(uncoded)).toMatch(/^copy failed at the path you gave/);
    expect(workspaceErrorMessage(uncoded)).not.toContain("/home");
    expect(workspaceErrorMessage(new Error("docs/notes.md is odd"))).toBe("docs/notes.md is odd");
  });

  it("passes an unrecognised message through, and names the generic failure otherwise", () => {
    expect(workspaceErrorMessage(new Error("something else went wrong"))).toBe("something else went wrong");
    expect(workspaceErrorMessage(new Error(""))).toBe("workspace_operation_failed");
    expect(workspaceErrorMessage("a bare string")).toBe("workspace_operation_failed");
    expect(workspaceErrorMessage(undefined)).toBe("workspace_operation_failed");
  });
});

describe("small helpers", () => {
  it("treats only completed and archived jobs as inactive", () => {
    expect(isActiveJob(job({ status: "active" }))).toBe(true);
    expect(isActiveJob(job({ status: "cancelled" }))).toBe(true);
    expect(isActiveJob(job({ status: "completed" }))).toBe(false);
    expect(isActiveJob(job({ status: "archived" }))).toBe(false);
  });

  it("escapes every regex metacharacter and leaves ordinary text alone", () => {
    expect(escapeRegex("a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o")).toBe(
      "a\\.b\\*c\\+d\\?e\\^f\\$g\\{h\\}i\\(j\\)k\\|l\\[m\\]n\\\\o",
    );
    expect(escapeRegex("plain-text_1")).toBe("plain-text_1");
    expect(new RegExp(escapeRegex("a.b")).test("axb")).toBe(false);
  });

  it("makes the canonical coordination session key", () => {
    expect(makeCoordinationSessionKey("coord", "job-1", "run-1")).toBe("agent:coord:subagent:job-job-1-run-1");
  });

  it("normalises a local path by resolving it and stripping trailing separators", () => {
    expect(normaliseLocalPath("/w/x/")).toBe(nodePath.resolve("/w/x"));
    expect(normaliseLocalPath("/w/x///")).toBe(nodePath.resolve("/w/x"));
    expect(normaliseLocalPath("/w/./x/../x")).toBe(nodePath.resolve("/w/x"));
  });

  it("backfillRunSessionKeys is a deliberate no-op", async () => {
    // Persisting synthetic coordinator keys makes the UI point at sessions
    // that were never created.
    await expect(backfillRunSessionKeys(job(), [])).resolves.toBeUndefined();
  });
});

describe("resolveWorkspaceIdForLocalPathSync", () => {
  function seedWorkspace(id: string, localPath: string): void {
    getOrchestrationDb()
      .prepare("INSERT INTO workspaces (id, slug, name, localPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, id, id, localPath, T, T);
  }

  it("matches a stored workspace whatever trailing separator either side carries", () => {
    seedWorkspace("ws-1", "/data/workspaces/main/");
    expect(resolveWorkspaceIdForLocalPathSync("/data/workspaces/main")).toBe("ws-1");
    expect(resolveWorkspaceIdForLocalPathSync("/data/workspaces/main/")).toBe("ws-1");
  });

  it("does not match a sibling whose path merely starts the same", () => {
    seedWorkspace("ws-1", "/data/workspaces/main");
    expect(resolveWorkspaceIdForLocalPathSync("/data/workspaces/main-2")).toBeNull();
  });

  it("answers null when nothing matches, and skips rows with no path", () => {
    seedWorkspace("ws-blank", "");
    expect(resolveWorkspaceIdForLocalPathSync("/nowhere")).toBeNull();
  });
});

describe("transcriptAgeMs", () => {
  it("answers null -- not Infinity -- when the session cannot be resolved", () => {
    // The zombie-run reaper uses the null/non-null discriminator to tell
    // "definitely stale" from "cannot tell", and must fail safe on the latter.
    expect(transcriptAgeMs("webchat:room:1")).toBeNull();
    expect(transcriptAgeMs("agent:ghost:1")).toBeNull();
  });
});

describe("readPlanFile", () => {
  it("reads plan.md at the job's basePath", async () => {
    const dir = nodePath.join(tmpDir, "jobs", "x");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "plan.md"), "the plan");

    expect(await readPlanFile({ provider: "local", uri: tmpDir, path: "jobs/x" })).toBe("the plan");
  });

  it("refuses to read the shared workspace ROOT when the workspace is not job-scoped", async () => {
    nodeFs.writeFileSync(nodePath.join(tmpDir, "plan.md"), "another job's plan");
    expect(await readPlanFile({ provider: "local", uri: tmpDir })).toBeNull();
  });

  it("answers null when there is no plan at the scoped location", async () => {
    expect(await readPlanFile({ provider: "local", uri: tmpDir, path: "jobs/x" })).toBeNull();
  });
});

describe("buildTaskWorkerContext", () => {
  const workspaces: WorkspaceRef[] = [
    { provider: "local", uri: "/w", path: "jobs/x", label: "Main" },
    { provider: "gdrive", uri: "gdrive://d", mountPath: "/mnt/d" },
  ];

  it("names the job, the task and the run, and lists the task's workspaces by index", async () => {
    const text = await buildTaskWorkerContext(job(), task({ workspaceIndexes: [1] }), workspaces);

    expect(text).toContain("Job: Ship the thing (job-1)");
    expect(text).toContain("Task: Write the haiku (task-1)");
    expect(text).toContain("Run: run-1");
    expect(text).toContain("Task details: three lines");
    expect(text).toContain("- [1] gdrive:gdrive://d [mount: /mnt/d]");
    expect(text).not.toContain("- [0] local:/w");
  });

  it("defaults to workspace 0 when the task names none, and says so on an empty list", async () => {
    expect(await buildTaskWorkerContext(job(), task(), workspaces)).toContain("- [0] local:/w (Main)");
    expect(await buildTaskWorkerContext(job(), task(), [])).toContain("- [0] primary workspace");
  });

  it("says the details are missing rather than leaving the line blank", async () => {
    expect(await buildTaskWorkerContext(job(), task({ description: "" }), workspaces)).toContain(
      "Task details: (none provided)",
    );
  });

  it("carries the workspace, link and completion obligations every worker is held to", async () => {
    const text = await buildTaskWorkerContext(job(), task(), workspaces);
    expect(text).toContain("WORKSPACE OBLIGATION:");
    expect(text).toContain("FILE LINK OBLIGATION:");
    expect(text).toContain("TASK COMPLETION OBLIGATION:");
    expect(text).toContain("COMPLETION RESULT SHAPE:");
    expect(text).toContain("PLAN UPDATE OBLIGATION:");
  });

  it("swaps in the Flowdown boundaries for a compile job, and the revision one for a revise", async () => {
    const compile = job({
      team: {
        coordinator: { agentId: "coord", role: "lead", mode: "normal" },
        members: [],
        config: { planApproval: false, workflow: { kind: "flowdown-compile" } as never },
      },
    });
    const compileText = await buildTaskWorkerContext(compile, task(), workspaces);
    expect(compileText).toContain("FLOWDOWN COMPLETION RESULT:");
    expect(compileText).toContain("FLOWDOWN PLAN BOUNDARY:");
    expect(compileText).not.toContain("COMPLETION RESULT SHAPE:");
    expect(compileText).not.toContain("PLAN UPDATE OBLIGATION:");

    const revise = job({
      team: {
        coordinator: { agentId: "coord", role: "lead", mode: "normal" },
        members: [],
        config: {
          planApproval: false,
          workflow: { kind: "flowdown-compile", operation: "revise" } as never,
        },
      },
    });
    const reviseText = await buildTaskWorkerContext(revise, task(), workspaces);
    expect(reviseText).toContain("FLOWDOWN REVISION BOUNDARY:");
    expect(reviseText).not.toContain("FLOWDOWN PLAN BOUNDARY:");
  });

  it("injects the plan's Status block and the matching phase, capped and told it was cut", async () => {
    const dir = nodePath.join(tmpDir, "jobs", "x");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(dir, "plan.md"),
      [
        "# Plan",
        "## Status",
        "Phase 2 in flight",
        "## Phases",
        "### Phase 1 -- setup",
        "done already",
        "### Phase 2 -- the writing",
        // The phase is matched by a line in its BODY containing the task
        // title, not by its heading.
        "Write the haiku, three lines",
        "### Phase 3 -- review",
        "later",
      ].join("\n"),
    );
    const local: WorkspaceRef[] = [{ provider: "local", uri: tmpDir, path: "jobs/x" }];

    const text = await buildTaskWorkerContext(job(), task(), local);

    expect(text).toContain("## Plan Context");
    expect(text).toContain("Phase 2 in flight");
    expect(text).toContain("### Phase 2 -- the writing");
    expect(text).toContain("Write the haiku, three lines");
    expect(text).not.toContain("### Phase 3 -- review");
  });

  it("includes context.md as Memory Context, and never reads it from the workspace root", async () => {
    const dir = nodePath.join(tmpDir, "jobs", "x");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "context.md"), "remember this");
    nodeFs.writeFileSync(nodePath.join(tmpDir, "context.md"), "another job's memory");

    const scoped = await buildTaskWorkerContext(job(), task(), [{ provider: "local", uri: tmpDir, path: "jobs/x" }]);
    expect(scoped).toContain("## Memory Context");
    expect(scoped).toContain("remember this");

    const unscoped = await buildTaskWorkerContext(job(), task(), [{ provider: "local", uri: tmpDir }]);
    expect(unscoped).not.toContain("## Memory Context");
    expect(unscoped).not.toContain("another job's memory");
  });

  it("adds the sandbox constraints only when the job is sandboxed", async () => {
    expect(await buildTaskWorkerContext(job(), task(), workspaces)).not.toMatch(/sandbox/i);

    const sandboxed = job({
      team: {
        coordinator: { agentId: "coord", role: "lead", mode: "normal" },
        members: [],
        config: { planApproval: false, sandbox: { enabled: true, strategy: "gateway" } },
      },
    });
    expect(await buildTaskWorkerContext(sandboxed, task(), workspaces)).toMatch(/sandbox/i);
  });
});

describe("buildCoordinatorContext", () => {
  it("counts the board by bucket and names the coordinator's role", () => {
    const tasks = [
      task({ id: "a", status: "pending" }),
      task({ id: "b", status: "claimed" }),
      task({ id: "c", status: "planning" }),
      task({ id: "d", status: "approved" }),
      task({ id: "e", status: "done" }),
      task({ id: "f", status: "failed" }),
    ];

    const text = buildCoordinatorContext(job(), tasks, "coord");

    expect(text).toContain("### Job: Ship the thing (ID: job-1)");
    expect(text).toContain("Role: coordinator (lead)");
    expect(text).toContain("Tasks: 1 pending, 3 in progress, 1 done");
  });

  it("falls back to the member's role when the coordinator has none", () => {
    const j = job({
      team: {
        coordinator: { agentId: "coord", role: "", mode: "normal" },
        members: [{ agentId: "coord", role: "reviewer" }],
        config: { planApproval: false },
      },
    });
    expect(buildCoordinatorContext(j, [], "coord")).toContain("Role: coordinator (reviewer)");
  });

  it("falls back to 'member' when the agent is on neither list", () => {
    const j = job({
      team: {
        coordinator: { agentId: "coord", role: "", mode: "normal" },
        members: [],
        config: { planApproval: false },
      },
    });
    expect(buildCoordinatorContext(j, [], "stranger")).toContain("Role: coordinator (member)");
  });

  it("lists only the tasks assigned to this agent, and omits the section when there are none", () => {
    const tasks = [
      task({ id: "mine", title: "Mine", assignedTo: "coord", status: "claimed" }),
      task({ id: "theirs", title: "Theirs", assignedTo: "worker" }),
    ];

    const text = buildCoordinatorContext(job(), tasks, "coord");
    expect(text).toContain("Current assigned tasks:");
    expect(text).toContain("- [claimed] Mine (ID: mine, Run: run-1)");
    expect(text).not.toContain("Theirs");

    expect(buildCoordinatorContext(job(), tasks, "nobody")).not.toContain("Current assigned tasks:");
  });

  it("carries the delegation rules the coordinator must not break", () => {
    const text = buildCoordinatorContext(job(), [], "coord");
    expect(text).toContain("PROJECT SCOPE OBLIGATION:");
    expect(text).toContain("NEVER do task work yourself.");
    expect(text).toContain("Available job tools:");
    expect(text).toContain("task_spawn_worker");
  });

  it("adds the Flowdown boundary that matches the workflow operation", () => {
    const compile = job({
      team: {
        coordinator: { agentId: "coord", role: "lead", mode: "normal" },
        members: [],
        config: { planApproval: false, workflow: { kind: "flowdown-compile" } as never },
      },
    });
    expect(buildCoordinatorContext(compile, [], "coord")).toContain("FLOWDOWN PLAN BOUNDARY:");

    const revise = job({
      team: {
        coordinator: { agentId: "coord", role: "lead", mode: "normal" },
        members: [],
        config: {
          planApproval: false,
          workflow: { kind: "flowdown-compile", operation: "revise" } as never,
        },
      },
    });
    expect(buildCoordinatorContext(revise, [], "coord")).toContain("FLOWDOWN REVISION:");
  });
});

describe("ensureJobWorkspaceSelection", () => {
  it("refuses a workspace row that is not a workspace at all", async () => {
    await expect(ensureJobWorkspaceSelection(job({ workspaces: [{ uri: "x" } as never] }))).rejects.toThrow(
      "invalid_workspace_config",
    );
  });

  it("refuses a non-local workspace with a blank uri", async () => {
    await expect(
      ensureJobWorkspaceSelection(job({ workspaces: [{ provider: "gdrive", uri: "   " }] })),
    ).rejects.toThrow("invalid_workspace_config");
  });

  it("selects by label, case-insensitively, and refuses a label nothing carries", async () => {
    const j = job({
      workspaces: [
        { provider: "gdrive", uri: "gdrive://a", label: "Alpha" },
        { provider: "gdrive", uri: "gdrive://b", label: "Beta" },
      ],
    });

    const chosen = await ensureJobWorkspaceSelection(j, { workspaceLabel: "beta" });
    expect(chosen.workspaceIndex).toBe(1);
    expect(chosen.workspace.uri).toBe("gdrive://b");

    await expect(ensureJobWorkspaceSelection(j, { workspaceLabel: "Gamma" })).rejects.toThrow(
      "invalid_workspace_selector",
    );
  });

  it("refuses an index that is out of range or not an integer", async () => {
    const j = job({ workspaces: [{ provider: "gdrive", uri: "gdrive://a" }] });
    for (const workspaceIndex of [1, -1, 1.5]) {
      await expect(ensureJobWorkspaceSelection(j, { workspaceIndex })).rejects.toThrow("invalid_workspace_selector");
    }
  });

  it("defaults to the first workspace and leaves a settled job unwritten", async () => {
    const j = job({ workspaces: [{ provider: "gdrive", uri: "gdrive://a" }] });
    const result = await ensureJobWorkspaceSelection(j);

    expect(result.workspaceIndex).toBe(0);
    expect(result.workspaces).toHaveLength(1);
    // Nothing changed, so the job was not re-saved: updatedAt is untouched.
    expect(j.updatedAt).toBe(T);
  });

  it("preserves concurrent orchestrator updates when backfilling missing workspaces", async () => {
    const id = "job-backfill-preserves-orchestrator";
    await saveJob(job({ id, workspaces: [], orchestrator: { needsResume: true, resumeAttempts: 2 } }));

    // Take a stale snapshot, then let a concurrent pass claim the last resume attempt.
    const stale = (await getJob(id))!;
    const fresh = (await getJob(id))!;
    fresh.orchestrator = {
      ...fresh.orchestrator,
      resumeAttempts: 3,
      lastResumedAt: "2026-08-01T00:05:00.000Z",
    };
    await saveJob(fresh);

    const result = await ensureJobWorkspaceSelection(stale);
    expect(result.workspaces).toHaveLength(1);

    const stored = await getJob(id);
    expect(stored?.workspaces).toEqual(result.workspaces);
    expect(stored?.orchestrator?.resumeAttempts).toBe(3);
    expect(stored?.orchestrator?.lastResumedAt).toBe("2026-08-01T00:05:00.000Z");
  });

  it("does not overwrite workspaces or orchestrator state when another pass already populated workspaces", async () => {
    const id = "job-backfill-already-populated";
    await saveJob(job({ id, workspaces: [], orchestrator: { needsResume: true, resumeAttempts: 2 } }));

    const stale = (await getJob(id))!;
    const customUri = nodePath.join(tmpDir, "custom-workspace");
    const fresh = (await getJob(id))!;
    fresh.workspaces = [{ provider: "local", uri: customUri }];
    fresh.orchestrator = {
      ...fresh.orchestrator,
      resumeAttempts: 3,
      lastResumedAt: "2026-08-01T00:06:00.000Z",
    };
    await saveJob(fresh);

    await ensureJobWorkspaceSelection(stale);

    const stored = await getJob(id);
    expect(stored?.workspaces).toEqual([{ provider: "local", uri: customUri }]);
    expect(stored?.orchestrator?.resumeAttempts).toBe(3);
    expect(stored?.orchestrator?.lastResumedAt).toBe("2026-08-01T00:06:00.000Z");
    expect(stale.workspaces).toEqual([{ provider: "local", uri: customUri }]);
  });

  it("does not resurrect or fail on a job deleted before workspace backfill persists", async () => {
    const id = "job-backfill-deleted";
    await saveJob(job({ id, workspaces: [] }));

    const stale = (await getJob(id))!;
    const db = getOrchestrationDb();
    db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
    db.prepare("INSERT OR REPLACE INTO job_tombstones (jobId, deletedAt) VALUES (?, ?)").run(id, T);

    await expect(ensureJobWorkspaceSelection(stale)).resolves.toBeDefined();
    expect(await getJob(id)).toBeNull();
  });
});
