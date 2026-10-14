import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runFlowBuild: vi.fn(),
  assertFlowdownModernBuildAcceptance: vi.fn(),
  createFlowdownCompilerBuildAdmission: vi.fn(),
  ensureProjectEntityLinked: vi.fn(),
  resolveCreationProjectIds: vi.fn(),
  verifyFlowdownOperatorPreflightPermit: vi.fn(),
  getFlowdownCompileDispatch: vi.fn(),
  verifyFlowdownCompileContext: vi.fn(),
  getJob: vi.fn(),
  getJobIdForSession: vi.fn(),
  listRuns: vi.fn(),
  listTasks: vi.fn(),
  getWorkerRunBySession: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js", () => ({
  runFlowBuild: mocks.runFlowBuild,
  assertFlowdownModernBuildAcceptance: mocks.assertFlowdownModernBuildAcceptance,
  createFlowdownCompilerBuildAdmission: mocks.createFlowdownCompilerBuildAdmission,
}));

// The moved build tool imports the projects store and entity-links modules
// directly (THE FLIP); seam-specifier mocks would be inert against it.
vi.mock("../../runtime/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/store.js")>()),
  flowProjectEntityId: (workspaceId: string, flowName: string) => `${workspaceId}::${flowName}`,
  resolveCreationProjectIds: mocks.resolveCreationProjectIds,
}));

vi.mock("../../runtime/src/projects/entity-links.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/entity-links.js")>()),
  ensureProjectEntityLinked: mocks.ensureProjectEntityLinked,
}));

vi.mock("../../runtime/src/flowdown/builds/operator-preflight.js", () => ({
  FLOWDOWN_COMPILER_AGENT_ID: "flowdown-compiler",
  verifyFlowdownOperatorPreflightPermit: mocks.verifyFlowdownOperatorPreflightPermit,
}));

// The stage-state predicate stays real: it is a pure reading of a task status,
// and a stand-in for it would let the gate's refusal order drift unseen.
vi.mock("../../runtime/src/flowdown/compile-dispatch-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/flowdown/compile-dispatch-registry.js")>()),
  getFlowdownCompileDispatch: mocks.getFlowdownCompileDispatch,
  verifyFlowdownCompileContext: mocks.verifyFlowdownCompileContext,
}));

// One factory, not two: the jobs store and the worker ledger were separate
// plugin modules and had a `vi.mock` each. They are one seam now, and a second
// call on the same specifier REPLACES the first -- the store's four doubles
// would have vanished silently, leaving the tool calling undefined.
vi.mock("../../runtime/src/jobs/store/jobs.js", () => ({
  getJob: mocks.getJob,
  getJobIdForSession: mocks.getJobIdForSession,
  listJobs: vi.fn(() => []),
}));
vi.mock("../../runtime/src/jobs/store/runs.js", () => ({ listRuns: mocks.listRuns }));
vi.mock("../../runtime/src/jobs/store/tasks.js", () => ({ listTasks: mocks.listTasks }));
vi.mock("../../runtime/src/jobs/store/worker-ledger.js", () => ({
  getWorkerRunBySession: mocks.getWorkerRunBySession,
}));

import { createFlowBuildTool } from "../../runtime/src/gateway/player-one-registrations/runtime/flowBuildTool.js";

const SESSION_KEY = "agent:flowdown-compiler:subagent:project-link";
const JOB_ID = "job-project-link";
const RUN_ID = "run-project-link";
const TASK_ID = "task-project-link";
const SOURCE_HASH = "a".repeat(64);
const REVIEW_HASH = "b".repeat(64);
const FLOW_PATH = "D:\\flowdown-tests\\daily-brief\\FLOW.md";
const ADMISSION = { marker: Symbol("compiler-admission"), acceptanceMode: "modern" as const };

const VALID_BUILD = {
  workspaceId: "workspace-projects",
  flowName: "daily-brief",
  flowPath: FLOW_PATH,
  artifact: { command: "node", args: ["artifact.mjs"], cwd: "D:\\flowdown-tests\\daily-brief" },
  smokeRuns: [{ name: "main", input: {}, tape: [] }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runFlowBuild.mockResolvedValue({
    build: { id: "build-1" },
    acceptance: { ok: true },
    triggers: [],
  });
  mocks.createFlowdownCompilerBuildAdmission.mockReturnValue(ADMISSION);
  mocks.resolveCreationProjectIds.mockReturnValue(["project-a"]);
  mocks.getJobIdForSession.mockReturnValue(JOB_ID);
  mocks.verifyFlowdownOperatorPreflightPermit.mockReturnValue({
    ok: true,
    current: { sourceHash: SOURCE_HASH, reviewHash: REVIEW_HASH },
  });
  mocks.getJob.mockResolvedValue({
    id: JOB_ID,
    status: "active",
    team: {
      config: {
        workflow: {
          kind: "flowdown-compile",
          flowPath: FLOW_PATH,
          workspaceId: VALID_BUILD.workspaceId,
          operatorPreflight: {
            version: 1,
            sourceHash: SOURCE_HASH,
            reviewHash: REVIEW_HASH,
            token: "permit",
          },
          verification: {
            version: 1,
            sourceHash: SOURCE_HASH,
            reviewHash: REVIEW_HASH,
            flowPath: FLOW_PATH,
            workspaceId: VALID_BUILD.workspaceId,
            complexity: { mode: "simple" },
          },
        },
      },
    },
  });
  mocks.getFlowdownCompileDispatch.mockReturnValue({
    taskId: TASK_ID,
    sourceHash: SOURCE_HASH,
    planHash: "plan-hash",
  });
  mocks.verifyFlowdownCompileContext.mockReturnValue({
    ok: true,
    planHash: "plan-hash",
  });
  mocks.getWorkerRunBySession.mockReturnValue({
    jobId: JOB_ID,
    runId: RUN_ID,
    taskId: TASK_ID,
    agentId: "flowdown-compiler",
    workerSessionKey: SESSION_KEY,
    status: "running",
  });
  mocks.listTasks.mockResolvedValue([{
    id: TASK_ID,
    runId: RUN_ID,
    status: "claimed",
    assignedTo: "flowdown-compiler",
    sessionKey: SESSION_KEY,
  }]);
  mocks.listRuns.mockResolvedValue([{ id: RUN_ID, status: "active" }]);
});

function buildTool() {
  return createFlowBuildTool(SESSION_KEY, "flowdown-compiler", mocks.runFlowBuild);
}

describe("flow_build project membership", () => {
  it("links an accepted sealed compiler build to an explicit project", async () => {
    const result = await buildTool().execute("call-1", {
      ...VALID_BUILD,
      project_id: "project-a",
    });

    expect(result.status).toBe("ok");
    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      projectId: "project-a",
      sessionKey: SESSION_KEY,
    });
    expect(mocks.runFlowBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        project_id: "project-a",
        executionProjectId: "project-a",
      }),
      ADMISSION,
    );
    expect(mocks.ensureProjectEntityLinked).toHaveBeenCalledWith(
      "flow",
      "workspace-projects::daily-brief",
      ["project-a"],
    );
  });

  it("uses chat inheritance when project_id is omitted", async () => {
    mocks.resolveCreationProjectIds.mockReturnValue(["project-from-chat"]);
    await buildTool().execute("call-2", VALID_BUILD);

    expect(mocks.resolveCreationProjectIds).toHaveBeenCalledWith({
      projectId: undefined,
      sessionKey: SESSION_KEY,
    });
    expect(mocks.runFlowBuild).toHaveBeenCalledWith(
      expect.objectContaining({ executionProjectId: "project-from-chat" }),
      ADMISSION,
    );
    expect(mocks.ensureProjectEntityLinked).toHaveBeenCalledWith(
      "flow",
      "workspace-projects::daily-brief",
      ["project-from-chat"],
    );
  });

  it("does not link a flow when its accepted-build mutation fails", async () => {
    mocks.runFlowBuild.mockRejectedValueOnce(new Error("smoke failed"));
    const result = await buildTool().execute("call-3", VALID_BUILD);

    expect(result).toMatchObject({ status: "error", error: "flow_build_failed" });
    expect(mocks.ensureProjectEntityLinked).not.toHaveBeenCalled();
  });
});
