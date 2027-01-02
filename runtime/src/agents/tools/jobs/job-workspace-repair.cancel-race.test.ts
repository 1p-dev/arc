/**
 * `job_workspace_repair` must return a coded refusal (`invalid_status`), not
 * `"repaired"`, when the job ends while workspace repair is awaiting
 * `ensureNamedWorkspaceForLocalPath`.
 *
 * The workspace row `ensureNamedWorkspaceForLocalPath` registered for the
 * local directory remains in `workspaces` (unlinked from the ended job)
 * rather than being deleted, so a pre-existing or re-usable local-path row
 * is not torn down underneath other callers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelJob } from "../../../jobs/lifecycle/cancel.js";
import { clearJobLocksForTests } from "../../../jobs/orchestrator/job-mutex.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import { dropTempStore, makeTempStoreDir, mkJob } from "../../../jobs/store/store-test-support.js";
import { closePlayerOneDb } from "../../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { workspaceGet } from "../../../workspaces/manager.js";
import { isMarkedToolRefusal, readToolResultRefusalCode } from "../tool-refusal.js";
import { createJobWorkspaceRepairTool } from "./job-workspace-repair.js";

const hookState = vi.hoisted(() => ({
  onEnsureWorkspace: undefined as undefined | ((workspaceId: string) => Promise<void>),
}));

vi.mock("../../../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../workspaces/manager.js")>();
  return {
    ...actual,
    ensureNamedWorkspaceForLocalPath: async (...args: Parameters<typeof actual.ensureNamedWorkspaceForLocalPath>) => {
      const workspace = await actual.ensureNamedWorkspaceForLocalPath(...args);
      if (hookState.onEnsureWorkspace) {
        const hook = hookState.onEnsureWorkspace;
        hookState.onEnsureWorkspace = undefined;
        await hook(workspace.id);
      }
      return workspace;
    },
  };
});

const JOB_ID = "job-ws-repair-cancel-race";
const CANCEL_REASON = "Operator cancelled while workspace repair was running.";
const NOW = new Date("2026-09-13T12:15:00.000Z");

let tmpDir: string | undefined;

beforeEach(() => {
  clearJobLocksForTests();
  hookState.onEnsureWorkspace = undefined;
  tmpDir = makeTempStoreDir("job-ws-repair-cancel-race");
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  hookState.onEnsureWorkspace = undefined;
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  clearJobLocksForTests();
  dropTempStore(tmpDir);
  tmpDir = undefined;
});

describe("job_workspace_repair cancellation race", () => {
  it("refuses as invalid_status instead of reporting repaired when cancelled before saveJob", async () => {
    if (!tmpDir) {
      throw new Error("Expected tmpDir to be set.");
    }
    const repairDir = path.join(tmpDir, "repair-ws");
    fs.mkdirSync(repairDir, { recursive: true });

    const originalWorkspaces = [
      { provider: "local" as const, uri: repairDir, label: "Repair WS", workspaceId: "ws-missing" },
    ];
    await saveJob(mkJob(JOB_ID, { workspaces: originalWorkspaces }));

    const createdWorkspaceIds: string[] = [];
    hookState.onEnsureWorkspace = async (workspaceId) => {
      createdWorkspaceIds.push(workspaceId);
      const outcome = await cancelJob({ jobId: JOB_ID, reason: CANCEL_REASON });
      expect(outcome.status, "cancelling the job during workspace repair must succeed").toBe("ok");
    };

    const result = await createJobWorkspaceRepairTool().execute("call-1", { jobId: JOB_ID });
    const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;

    expect(payload).toMatchObject({
      status: "error",
      error: "invalid_status",
      message: expect.stringMatching(/ended/i),
    });
    expect(payload.status).not.toBe("repaired");
    expect(payload.repaired).toBeUndefined();
    expect(readToolResultRefusalCode(result), "ended-job refusal must read as a refusal, not a fault").toBe(
      "invalid_status",
    );
    expect(
      isMarkedToolRefusal("details" in result ? result.details : undefined),
      "toolRefusalResult must mark the refusal on details",
    ).toBe(true);

    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.orchestrator?.cancellationReason).toBe(CANCEL_REASON);
    expect(stored?.workspaces).toEqual(originalWorkspaces);

    // The newly registered local-path workspace row stays in `workspaces`
    // unlinked from the cancelled job rather than being deleted.
    expect(createdWorkspaceIds).toHaveLength(1);
    const created = await workspaceGet(createdWorkspaceIds[0]);
    expect(created?.id).toBe(createdWorkspaceIds[0]);
  });
});
