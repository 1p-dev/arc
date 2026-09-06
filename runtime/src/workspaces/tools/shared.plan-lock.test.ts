import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowdownCompileDispatch } from "../../flowdown/compile-dispatch-registry.js";
import type { Job, WorkspaceRef } from "../../orchestration/types.js";
import { flowdownCompilePlanLockMessage } from "./shared.js";

/**
 * `flowdownCompilePlanLockMessage` -- the guard that keeps an agent from
 * editing or deleting the Flowdown compiler's bound context out from under it.
 *
 * It arrived with the tree-delete fix (F5, 2026-09-04) with no coverage, and
 * with a hand-rolled `resolved === planPath || planPath.startsWith(...)`. That
 * comparison is the deploy-93 class: the job's workspace uri and the caller's
 * ref are two independently resolved routes to one directory, and two routes to
 * one directory routinely differ in spelling -- `~/.openclaw` is a symlink onto
 * `~/.easy` on every migrated host. A byte comparison calls them different
 * files and the lock silently does not fire. `isSamePath`/`isWithin` fold them.
 *
 * The last case here is that fix, and it is red against the byte comparison.
 */

const getJobIdForSession = vi.hoisted(() => vi.fn<(sessionKey: string) => string | null>());
const getJob = vi.hoisted(() => vi.fn<(jobId: string) => Promise<Job | null>>());
const getFlowdownCompileDispatch = vi.hoisted(() =>
  vi.fn<(jobId: string, stage: string) => FlowdownCompileDispatch | null>(),
);

vi.mock("../../jobs/store/jobs.js", () => ({ getJobIdForSession, getJob }));
vi.mock("../../flowdown/compile-dispatch-registry.js", () => ({ getFlowdownCompileDispatch }));

const SESSION = "agent:main:job-1";
const JOB_ID = "job-1";

let root: string;

function workspaceJob(uri: string, overrides: Partial<Job> = {}): Job {
  return {
    id: JOB_ID,
    title: "compile",
    description: "",
    status: "active",
    createdAt: "2026-09-06T00:00:00.000Z",
    updatedAt: "2026-09-06T00:00:00.000Z",
    // `path` is the sub-directory the job's plan lives in, and it is folded
    // into planPath rather than into the target refs -- so the fixture keeps
    // the two sides asymmetric, the way the real callers are.
    workspaces: [{ provider: "local", uri, path: "docs" } as WorkspaceRef],
    team: { config: { workflow: { kind: "flowdown-compile" } } },
    runs: [],
    ...overrides,
  } as unknown as Job;
}

function ref(uri: string): WorkspaceRef {
  return { provider: "local", uri } as WorkspaceRef;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "easy-plan-lock-"));
  fs.mkdirSync(path.join(root, "real", "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "real", "docs", "plan.md"), "# plan\n");
  getJobIdForSession.mockReturnValue(JOB_ID);
  getJob.mockResolvedValue(workspaceJob(path.join(root, "real")));
  getFlowdownCompileDispatch.mockReturnValue({
    jobId: JOB_ID,
    stage: "compiler",
    taskId: "task-1",
    sourceHash: "aaa",
    planHash: "bbb",
    reservedAt: 0,
  });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("flowdownCompilePlanLockMessage refuses only when plan.md is in the blast radius", () => {
  it("locks a call aimed straight at plan.md, and names the call that re-seals the job", async () => {
    const message = await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
      { ref: ref(path.join(root, "real")), relPath: "docs/plan.md" },
    ]);
    // The whole point of the guard is that the caller is told how to proceed,
    // not merely refused: the last caller guessed the unlock wrong twice.
    expect(message).toContain("locked because it is the compiler's bound context");
    expect(message).toContain("job_provide_input");
    expect(message).toContain("supersedeActiveStage: true");
  });

  it("leaves a sibling file in the same workspace alone", async () => {
    // The control that the lock is not simply answering yes: same workspace,
    // same directory, a different file.
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
        { ref: ref(path.join(root, "real")), relPath: "docs/notes.md" },
      ]),
    ).toBeNull();
  });

  it("locks a tree delete one level up, and does NOT lock the same target without subtree", async () => {
    const target = { ref: ref(path.join(root, "real")), relPath: "docs" };
    expect(await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [{ ...target, subtree: true }])).toContain(
      "locked",
    );
    // Without `subtree` the call is aimed AT `docs`, not at everything under
    // it, and the plan is not in its blast radius. This pair is the whole
    // reason the flag exists.
    expect(await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [target])).toBeNull();
  });

  it("does not lock a subtree that does not contain the plan", async () => {
    fs.mkdirSync(path.join(root, "real", "src"), { recursive: true });
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
        { ref: ref(path.join(root, "real")), relPath: "src", subtree: true },
      ]),
    ).toBeNull();
  });

  it("scans every target, not only the first", async () => {
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
        { ref: ref(path.join(root, "real")), relPath: "docs/notes.md" },
        { ref: ref(path.join(root, "real")), relPath: "docs/plan.md" },
      ]),
    ).toContain("locked");
  });

  it("stays out of the way when the call is not a sealed compile", async () => {
    // Each guard on its own, so a change that collapses them is visible.
    expect(await flowdownCompilePlanLockMessage({}, [{ ref: ref(root), relPath: "docs/plan.md" }])).toBeNull();

    getJobIdForSession.mockReturnValueOnce(null);
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
        { ref: ref(path.join(root, "real")), relPath: "docs/plan.md" },
      ]),
    ).toBeNull();

    getJob.mockResolvedValueOnce(
      workspaceJob(path.join(root, "real"), {
        team: { config: { workflow: { kind: "review" } } },
      } as unknown as Partial<Job>),
    );
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
        { ref: ref(path.join(root, "real")), relPath: "docs/plan.md" },
      ]),
    ).toBeNull();

    // A dispatch with no planHash is a lane that has not sealed anything yet.
    getFlowdownCompileDispatch.mockReturnValueOnce({
      jobId: JOB_ID,
      stage: "compiler",
      taskId: "task-1",
      sourceHash: "aaa",
      planHash: null,
      reservedAt: 0,
    });
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
        { ref: ref(path.join(root, "real")), relPath: "docs/plan.md" },
      ]),
    ).toBeNull();
  });

  it("locks through a second spelling of the same directory", async () => {
    // Deploy 93 in miniature. The job holds one route to the workspace and the
    // caller's ref arrives by another -- here a symlink, on a migrated host the
    // `~/.openclaw` -> `~/.easy` pair. Byte comparison: two different files, no
    // lock, the compiler's plan quietly edited. Through the canon API: one file.
    const linked = path.join(root, "link");
    fs.symlinkSync(path.join(root, "real"), linked, "dir");

    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [{ ref: ref(linked), relPath: "docs/plan.md" }]),
    ).toContain("locked");
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [
        { ref: ref(linked), relPath: "docs", subtree: true },
      ]),
    ).toContain("locked");
    // ...and the spelling does not make everything match: a genuinely different
    // file reached by the same second spelling is still not the plan.
    expect(
      await flowdownCompilePlanLockMessage({ sessionKey: SESSION }, [{ ref: ref(linked), relPath: "docs/notes.md" }]),
    ).toBeNull();
  });
});
