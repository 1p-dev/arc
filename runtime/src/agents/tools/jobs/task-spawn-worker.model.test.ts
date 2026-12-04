/**
 * `task_spawn_worker` lets a coordinator name the model and the effort its
 * worker runs on (private-repo/1p/plans/agent-model-choice/PLAN.md).
 *
 * Two things are worth pinning here and nothing else: that the arguments exist
 * on the schema the coordinator reads, and that an unreadable effort is
 * refused BEFORE the task is claimed. The claim is the thing a refusal must
 * not have to unwind -- the file already pre-flights provider capacity and the
 * Flowdown permit ahead of it for the same reason. The model's own catalogue
 * check needs a catalogue and lives inside the spawn, where every spawn path
 * gets it (agents/subagent-spawn.ts); that it reaches the spawn at all is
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

/**
 * The shortest honest road from `execute` to `spawn`.
 *
 * Everything between the two is a store: the job, its tasks, the load
 * governor, the delegated claim and the worker ledger. None of them has an
 * opinion about the model, and none of them can run here, so each is doubled
 * at its own module boundary and the test says only what it is about -- that
 * the model and the effort the coordinator named arrive at the spawn call.
 * Without this the branch proved the ARGUMENTS existed on the schema and the
 * seam beyond the spawn carried them, with nothing joining the two.
 */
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
// Whether a decision model can answer, for `auto`: answering unless a test says not.
const auto = vi.hoisted(() => ({ unavailable: undefined as string | undefined }));
vi.mock("../../auto-model/available.js", () => ({ autoModelUnavailable: () => auto.unavailable }));
vi.mock("../../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/config.js")>()),
  loadConfig: () => ({}),
}));

const { createTaskSpawnWorkerTool, TaskSpawnWorkerInput } = await import("./task-spawn-worker.js");

function toolWithSpy() {
  // The registry hands back the key it was given; the tool refuses any other.
  const spawn = vi.fn(async (params: { sessionKey?: string }) => ({
    runId: "run-x",
    childSessionKey: params.sessionKey,
  }));
  const tool = createTaskSpawnWorkerTool("coordinator", "agent:coordinator:1", spawn as never);
  return { tool, spawn };
}

const SPAWN_ARGS = {
  jobId: "job-1",
  taskId: "task-1",
  agentId: "worker",
  brief: "do it",
  taskType: "coding",
} as const;

function body(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: [{ text: string }] }).content[0].text);
}

describe("task_spawn_worker — naming the worker's model and effort", () => {
  it("offers both on the schema, and neither is required", () => {
    const properties = TaskSpawnWorkerInput.properties as Record<string, { description?: string }>;
    expect(properties.model).toBeDefined();
    expect(properties.effort).toBeDefined();
    expect(TaskSpawnWorkerInput.required).not.toContain("model");
    expect(TaskSpawnWorkerInput.required).not.toContain("effort");
    // The cost rule is the skill's, but the tool says it too: an agent reading
    // only the schema must still know not to upgrade itself unasked.
    expect(properties.model?.description).toMatch(/operator or your instructions/i);
  });

  it("refuses an unreadable effort by name, before the claim and without spawning", async () => {
    gate.hold.mockResolvedValue(null);
    const { tool, spawn } = toolWithSpy();

    const result = await tool.execute("id", {
      jobId: "job-1",
      taskId: "task-1",
      agentId: "worker",
      brief: "do it",
      taskType: "coding",
      effort: "enormous",
    });

    expect(body(result)).toMatchObject({ status: "error", error: "invalid_effort" });
    expect(String(body(result).message)).toContain("enormous");
    expect(spawn).not.toHaveBeenCalled();
    // Before the claim means before the capacity gate too: nothing was touched.
    expect(gate.hold).not.toHaveBeenCalled();
  });

  it("carries the named model and effort into the spawn, and pins nothing else", async () => {
    gate.hold.mockResolvedValue(null);
    const { tool, spawn } = toolWithSpy();

    const result = await tool.execute("id", {
      ...SPAWN_ARGS,
      model: "player-one-dev-fake/echo-128k",
      effort: "high",
    });

    expect(body(result)).toMatchObject({ status: "ok", claimDelegated: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][0]).toMatchObject({
      model: "player-one-dev-fake/echo-128k",
      thinking: "high",
      // The chat is named after the job task, not after the task text's
      // first line (the worker-init envelope), and the description is the
      // task description's first line.
      title: "Write a haiku",
      description: "One haiku about rain.",
      // taskType still routes beside a named model; naming one does not
      // silently drop the capability route the coordinator also asked for.
      routeRole: expect.any(String),
    });
    // The child session is a job-worker key, so the pin sits on the session
    // the resolver reads (agents/session-model-authority.ts, tier `spawn`).
    expect(String(spawn.mock.calls[0][0].sessionKey)).toContain(":subagent:job-job-1-run-1-");
  });

  it("names neither when the coordinator names neither, leaving the chain alone", async () => {
    gate.hold.mockResolvedValue(null);
    const { tool, spawn } = toolWithSpy();

    await tool.execute("id", SPAWN_ARGS);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][0]).not.toHaveProperty("model");
    expect(spawn.mock.calls[0][0]).not.toHaveProperty("thinking");
  });

  it("accepts every level of the vocabulary", async () => {
    gate.hold.mockResolvedValue(null);
    const { tool } = toolWithSpy();

    for (const effort of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive"]) {
      const result = await tool.execute("id", {
        jobId: "job-1",
        taskId: "task-1",
        agentId: "worker",
        brief: "do it",
        taskType: "coding",
        effort,
      });
      // Whatever it fails on downstream (there is no such job here), it must
      // not be the level.
      expect(body(result).error).not.toBe("invalid_effort");
    }
  });
});

describe("task_spawn_worker — starting the worker on Auto", () => {
  it("carries auto into the spawn, naming no model or effort", async () => {
    gate.hold.mockResolvedValue(null);
    const { tool, spawn } = toolWithSpy();

    const result = await tool.execute("id", { ...SPAWN_ARGS, auto: true });

    expect(body(result)).toMatchObject({ status: "ok" });
    expect(spawn.mock.calls[0][0]).toMatchObject({ autoModel: true });
    expect(spawn.mock.calls[0][0]).not.toHaveProperty("model");
    expect(spawn.mock.calls[0][0]).not.toHaveProperty("thinking");
  });

  it("refuses auto beside a model or effort, before the claim", async () => {
    gate.hold.mockClear();
    const { tool, spawn } = toolWithSpy();
    for (const named of [{ model: "player-one-dev-fake/echo-128k" }, { effort: "high" }]) {
      const result = await tool.execute("id", { ...SPAWN_ARGS, auto: true, ...named });
      expect(body(result)).toMatchObject({ status: "error", error: "invalid_params" });
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(gate.hold).not.toHaveBeenCalled();
  });

  it("refuses auto while no decision model can answer, before the claim", async () => {
    gate.hold.mockClear();
    auto.unavailable = "Auto needs a decision model connected";
    const { tool, spawn } = toolWithSpy();
    try {
      const result = await tool.execute("id", { ...SPAWN_ARGS, auto: true });
      expect(body(result)).toMatchObject({ status: "error", error: "auto_unavailable" });
      expect(spawn).not.toHaveBeenCalled();
      expect(gate.hold).not.toHaveBeenCalled();
    } finally {
      auto.unavailable = undefined;
    }
  });

  it("offers auto on the schema, not required", () => {
    const properties = TaskSpawnWorkerInput.properties as Record<string, { description?: string }>;
    expect(properties.auto?.description).toMatch(/decision model/);
    expect(TaskSpawnWorkerInput.required).not.toContain("auto");
  });
});
