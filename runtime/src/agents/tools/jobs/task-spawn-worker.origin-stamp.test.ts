/**
 * `task_spawn_worker` stamps the worker's first message with the spawning turn's origin, as the real run-origin
 * reader holds it (`agents/turn-origin.ts`), so an inside coordinator's worker is inside and an outside turn's worker
 * stays outside (T-inside-rule, trust point 3: every inside runtime source of inter_session stamps). An unknown run
 * stamps nothing, which reads as outside.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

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
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../../turn-origin.js");

const SPAWN_ARGS = {
  jobId: "job-1",
  taskId: "task-1",
  agentId: "worker",
  brief: "do it",
  taskType: "coding",
} as const;

async function spawnedProvenance(turn: { sessionKey: string; runId?: string }) {
  gate.hold.mockResolvedValue(null);
  const spawn = vi.fn(async (params: { sessionKey?: string }) => ({
    runId: "run-x",
    childSessionKey: params.sessionKey,
  }));
  const tool = createTaskSpawnWorkerTool("coordinator", "agent:coordinator:1", spawn as never, turn);
  await tool.execute("id", { ...SPAWN_ARGS });
  const call = spawn.mock.calls[0]?.[0] as { inputProvenance?: Record<string, unknown> } | undefined;
  return call?.inputProvenance;
}

describe("task_spawn_worker stamps the spawning turn's origin", () => {
  afterEach(() => resetRunTurnOriginsForTest());

  it("an inside coordinator's turn stamps operator", async () => {
    holdRunTurnOrigin("coord-run", { origin: "operator", passedOn: false });
    const provenance = await spawnedProvenance({ sessionKey: "agent:coordinator:1", runId: "coord-run" });
    expect(provenance).toMatchObject({ kind: "inter_session", sourceTool: "task_spawn_worker", origin: "operator" });
  });

  it.each(["contact", "remote", "hook", "api", "cron"] as const)(
    "a %s turn's worker carries that origin",
    async (origin) => {
      holdRunTurnOrigin("coord-run", { origin, passedOn: true });
      const provenance = await spawnedProvenance({ sessionKey: "agent:coordinator:1", runId: "coord-run" });
      expect(provenance?.origin).toBe(origin);
    },
  );

  it("a run the runtime does not hold stamps no origin, which is outside", async () => {
    const provenance = await spawnedProvenance({ sessionKey: "agent:coordinator:1", runId: "unknown-run" });
    expect(provenance).toMatchObject({ kind: "inter_session" });
    expect(provenance).not.toHaveProperty("origin");
  });
});
