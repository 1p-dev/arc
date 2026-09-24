/**
 * `task_spawn_worker` hands the spawning turn's device facts to the spawn, so a
 * worker a turn that may not reach the operator's paired devices started is
 * stamped like any other helper (`agents/tools/policy/operator-devices.ts`).
 * The harness is the model test's (`task-spawn-worker.model.test.ts`): every
 * store doubled at its own boundary. That the facts reach the spawn itself is
 * pinned at the seam in gateway/server-plugins.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({
  hold: vi.fn(async () => null as { retryAt: number | null } | null),
}));

vi.mock("../../../jobs/orchestrator/provider-capacity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../jobs/orchestrator/provider-capacity.js")>()),
  providerCapacityHold: gate.hold,
}));

/** The stores between `execute` and `spawn`, none of which can run here. */
const stores = vi.hoisted(() => ({
  claim: vi.fn(async () => ({
    ok: true as const,
    task: {
      id: "task-1",
      runId: "run-1",
      title: "Write a haiku",
      description: "One haiku about rain.\nKeep it to 5-7-5.",
    },
    plan: null,
  })),
}));

vi.mock("../../../jobs/store/jobs.js", () => ({ getJob: async () => null }));
vi.mock("../../../jobs/store/tasks.js", () => ({ listTasks: async () => [] }));
vi.mock("../../../jobs/orchestrator/resource-governor.js", () => ({ governorCheck: async () => null }));
vi.mock("./task-claim.js", () => ({
  claimTaskInternal: stores.claim,
  rollbackClaim: vi.fn(async () => {}),
}));
vi.mock("../../../jobs/store/worker-ledger.js", () => ({
  recordWorkerSpawn: vi.fn(),
  recordWorkerSpawnResult: vi.fn(),
  markWorkerTerminal: vi.fn(),
}));
vi.mock("../../../jobs/store/task-sessions.js", () => ({ recordTaskSession: vi.fn() }));
vi.mock("../../announce-suppression/worker-inflight.js", () => ({ markWorkerInFlight: vi.fn() }));

const { createTaskSpawnWorkerTool } = await import("./task-spawn-worker.js");

const SPAWN_ARGS = {
  jobId: "job-1",
  taskId: "task-1",
  agentId: "worker",
  brief: "do it",
  taskType: "coding",
} as const;

describe("task_spawn_worker and the operator's paired devices", () => {
  it("passes the spawning turn to the spawn", async () => {
    gate.hold.mockResolvedValue(null);
    const turn = { sessionKey: "agent:coordinator:1", messageChannel: "whatsapp", senderIsOwner: false };
    const spawn = vi.fn(async (params: { sessionKey?: string }) => ({
      runId: "run-x",
      childSessionKey: params.sessionKey,
    }));
    const tool = createTaskSpawnWorkerTool("coordinator", "agent:coordinator:1", spawn as never, turn);
    await tool.execute("id", { ...SPAWN_ARGS });
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ requesterDeviceTurn: turn }));
  });
});
