// Regression coverage for the job 005b8509 task-store fixes.
//
// Flaw 1 -- the lost-update clobber: every single-task mutator used to do
// `listTasks -> mutate one -> saveTasks`, and saveTasks rewrites the WHOLE task
// array (DELETE all + reinsert). Two writers racing that cycle reinserted each
// other's stale snapshot, silently reverting a sibling's claim. These tests pin
// the atomic primitives that replaced it (claimTaskConditional / updateTaskFields
// / insertTask) and the property that makes the clobber impossible: a mutation
// touches exactly one row.
//
// Flaw 2.3 -- output validation: a worker that bypassed the workspace tools wrote
// to a phantom `workspaces/<uuid>/...` path, so its declared workspace:// link did
// not resolve. findMissingDeclaredOutputs catches that at task_complete.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { insertTask, getTask, listTasks, claimTaskConditional, updateTaskFields } from "../../runtime/src/jobs/store/tasks.js";
import { findMissingDeclaredOutputs } from "../../runtime/src/agents/tools/jobs/task-complete.js";
import { TaskCompleteInput } from "../../runtime/src/agents/tools/registry/tool-schemas.js";
import type { Job, Task } from "../../runtime/src/orchestration/types.js";

const JOB = "job-atomic-test";

function mkTask(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    jobId: JOB,
    runId: "run-1",
    title: `T-${id}`,
    description: "desc",
    status: "pending",
    dependsOn: [],
    createdBy: "test",
    createdAt: new Date("2026-06-23T00:00:00.000Z").toISOString(),
    workspaceIndexes: [0],
    artifacts: [],
    recoveryAttempts: 0,
    ...over,
  };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "task-store-atomic-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("atomic task store (flaw 1)", () => {
  it("claimTaskConditional flips pending->claimed once and refuses a second claim", async () => {
    await insertTask(JOB, mkTask("a"));

    const first = await claimTaskConditional(JOB, "a", { assignedTo: "w1", sessionKey: undefined, claimedAt: "t1" });
    const second = await claimTaskConditional(JOB, "a", { assignedTo: "w2", sessionKey: undefined, claimedAt: "t2" });

    expect(first).toBe(true);
    expect(second).toBe(false); // already claimed -> WHERE status IN (...) matches 0 rows

    const t = await getTask("a", JOB);
    expect(t?.status).toBe("claimed");
    expect(t?.assignedTo).toBe("w1"); // the loser did not overwrite the winner
  });

  it("claimTaskConditional also accepts an approved task", async () => {
    await insertTask(JOB, mkTask("a", { status: "approved", plan: "p", planApprovedBy: "op" }));
    expect(await claimTaskConditional(JOB, "a", { assignedTo: "w1", claimedAt: "t1" })).toBe(true);
    expect((await getTask("a", JOB))?.status).toBe("claimed");
  });

  it("updateTaskFields touches only the target row -- no sibling clobber", async () => {
    await insertTask(JOB, mkTask("a"));
    await insertTask(JOB, mkTask("b"));

    // B gets claimed (this is the sibling the old full-array save used to revert).
    await claimTaskConditional(JOB, "b", { assignedTo: "wb", claimedAt: "tb" });
    // Mutating A must not disturb B at all.
    await updateTaskFields(JOB, "a", { sessionKey: "sess-a" });

    const a = await getTask("a", JOB);
    const b = await getTask("b", JOB);
    expect(a?.sessionKey).toBe("sess-a");
    expect(a?.status).toBe("pending");
    expect(b?.status).toBe("claimed");
    expect(b?.assignedTo).toBe("wb");
  });

  it("updateTaskFields clears a column when the field is passed as undefined", async () => {
    await insertTask(JOB, mkTask("a", { status: "claimed", assignedTo: "w1", sessionKey: "s1", claimedAt: "t1" }));

    await updateTaskFields(JOB, "a", {
      status: "pending",
      assignedTo: undefined,
      sessionKey: undefined,
      claimedAt: undefined,
    });

    const a = await getTask("a", JOB);
    expect(a?.status).toBe("pending");
    expect(a?.assignedTo).toBeUndefined();
    expect(a?.sessionKey).toBeUndefined();
    expect(a?.claimedAt).toBeUndefined();
  });

  it("a stale snapshot can no longer revert a concurrent claim (the 005b8509 shape)", async () => {
    await insertTask(JOB, mkTask("a"));
    await insertTask(JOB, mkTask("b"));

    // A second writer reads the world while both are pending -- the stale view.
    const staleSnapshot = await listTasks(JOB);
    expect(staleSnapshot.every((t) => t.status === "pending")).toBe(true);

    // Writer 1 claims A.
    await claimTaskConditional(JOB, "a", { assignedTo: "wa", claimedAt: "ta" });

    // Writer 2 -- holding the stale "both pending" snapshot -- links B. The fix
    // makes it patch ONLY B's row instead of re-saving the whole stale array, so
    // A's freshly-won claim survives. (The pre-fix saveTasks(staleSnapshot) would
    // have reinserted A as pending and lost the claim.)
    await updateTaskFields(JOB, "b", { sessionKey: "sess-b" });

    const a = await getTask("a", JOB);
    expect(a?.status).toBe("claimed");
    expect(a?.assignedTo).toBe("wa");
  });
});

describe("task_complete output validation (flaw 2.3)", () => {
  function localJob(uri: string, workspaceId = "WS1", path = "jobs/2026/Jun/demo"): Job {
    return { workspaces: [{ provider: "local", uri, path, workspaceId }] } as unknown as Job;
  }

  it("passes when the declared workspace link resolves to a real file", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(nodePath.join(wsDir, "jobs/2026/Jun/demo/findings"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(wsDir, "jobs/2026/Jun/demo/findings/02.md"), "x");

    const result = "Done. **Link:** workspace://WS1/jobs/2026/Jun/demo/findings/02.md";
    expect(await findMissingDeclaredOutputs(localJob(wsDir), result)).toEqual([]);
  });

  it("does not treat a JSON closing quote as part of the workspace path", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(nodePath.join(wsDir, "jobs/2026/Jun/demo"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(wsDir, "jobs/2026/Jun/demo/plan.md"), "x");

    const result = JSON.stringify({
      plan: "workspace://WS1/jobs/2026/Jun/demo/plan.md",
    });
    expect(await findMissingDeclaredOutputs(localJob(wsDir), result)).toEqual([]);
  });

  it("flags a declared link that does not resolve (the phantom-dir write)", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(wsDir, { recursive: true });

    // Worker-01's real result shape: claims a findings file it never actually
    // wrote to the resolved workspace path.
    const result =
      "Findings written to:\n**Link:** workspace://WS1/jobs/2026/Jun/demo/findings/01-market-overview.md";
    expect(await findMissingDeclaredOutputs(localJob(wsDir), result)).toEqual([
      "jobs/2026/Jun/demo/findings/01-market-overview.md",
    ]);
  });

  it("ignores links into other workspaces and tolerates markdown punctuation", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(wsDir, { recursive: true });

    // A link to a different workspace id must not be validated here.
    const other = "see [it](workspace://OTHER/some/file.md)";
    expect(await findMissingDeclaredOutputs(localJob(wsDir), other)).toEqual([]);

    // A trailing markdown ")" must be stripped from the captured path.
    const md = "ref [x](workspace://WS1/missing/file.md)";
    expect(await findMissingDeclaredOutputs(localJob(wsDir), md)).toEqual(["missing/file.md"]);
  });

  // Issue #431. A task that tidies after itself and then reports what it removed
  // was refused: at the moment of the check a deliberately deleted file and a
  // phantom-path write are both simply absent. The worker settles it by naming
  // the paths it deleted, so "I removed X" is a different claim from "I produced
  // X" -- and the phantom-path gate is untouched for everything it does not name.
  it("accepts a declared output the task deliberately deleted, once the deletion is named", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(wsDir, { recursive: true });

    const result = "Cleanup done. Removed workspace://WS1/jobs/2026/Jun/demo/scratch/probe.txt";

    // Unnamed, the same result is still refused -- the gate is intact.
    expect(await findMissingDeclaredOutputs(localJob(wsDir), result)).toEqual([
      "jobs/2026/Jun/demo/scratch/probe.txt",
    ]);

    expect(
      await findMissingDeclaredOutputs(localJob(wsDir), result, [
        "jobs/2026/Jun/demo/scratch/probe.txt",
      ]),
    ).toEqual([]);
  });

  it("accepts a deletion named as a full workspace:// link, or with a leading slash or dot", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(wsDir, { recursive: true });

    const result = "Removed workspace://WS1/jobs/2026/Jun/demo/scratch/probe.txt";
    for (const claimed of [
      "workspace://WS1/jobs/2026/Jun/demo/scratch/probe.txt",
      "/jobs/2026/Jun/demo/scratch/probe.txt",
      "./jobs/2026/Jun/demo/scratch/probe.txt",
      "  jobs/2026/Jun/demo/scratch/probe.txt  ",
    ]) {
      expect(await findMissingDeclaredOutputs(localJob(wsDir), result, [claimed])).toEqual([]);
    }
  });

  it("blocks the outputs the worker did not name, even when it named another", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(wsDir, { recursive: true });

    const result = [
      "Removed workspace://WS1/jobs/2026/Jun/demo/scratch/probe.txt",
      "Findings at workspace://WS1/jobs/2026/Jun/demo/findings/01.md",
    ].join("\n");

    expect(
      await findMissingDeclaredOutputs(localJob(wsDir), result, [
        "jobs/2026/Jun/demo/scratch/probe.txt",
      ]),
    ).toEqual(["jobs/2026/Jun/demo/findings/01.md"]);
  });

  it("ignores a named deletion that is not a declared output at all", async () => {
    const wsDir = nodePath.join(tmpDir, "ws");
    nodeFs.mkdirSync(nodePath.join(wsDir, "jobs/2026/Jun/demo"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(wsDir, "jobs/2026/Jun/demo/plan.md"), "x");

    const result = "Plan at workspace://WS1/jobs/2026/Jun/demo/plan.md";
    expect(
      await findMissingDeclaredOutputs(localJob(wsDir), result, ["something/else.md"]),
    ).toEqual([]);
  });

  // The helper can honour a deletion claim only if a worker can actually make
  // one. Drop `deletedOutputs` from the tool schema and every test above stays
  // green while no worker can ever reach that path, and #431 is back.
  it("exposes deletedOutputs on the task_complete schema so a worker can name one", () => {
    const props = TaskCompleteInput.properties as Record<string, { type?: string; items?: { type?: string } }>;
    expect(props.deletedOutputs?.type).toBe("array");
    expect(props.deletedOutputs?.items?.type).toBe("string");
  });

  it("no-ops for a non-local or missing workspace", async () => {
    expect(await findMissingDeclaredOutputs(null, "workspace://WS1/x.md")).toEqual([]);
    const remote = { workspaces: [{ provider: "remote", uri: "", path: "", workspaceId: "WS1" }] } as unknown as Job;
    expect(await findMissingDeclaredOutputs(remote, "workspace://WS1/x.md")).toEqual([]);
  });
});
