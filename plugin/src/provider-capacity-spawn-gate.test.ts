/**
 * #502 (c1): the spawn path consults provider capacity, as the resume path
 * already does.
 *
 * The reported chain ended with the coordinator re-dispatching workers into an
 * exhausted provider, ladder rung by ladder rung. `resumeJob` has been gated
 * since v0.3.152, but `task_spawn_worker` consults nothing -- so once a
 * coordinator is awake for any reason, nothing stops it spawning into the same
 * closed door.
 *
 * Same gate, same semantics as the resume path, deliberately: a hold WITH a
 * clock defers, a hold with no clock falls through (every account unusable for
 * a reason waiting will not fix, which belongs in front of the operator, not
 * in a silent wait), and any error fails OPEN. The gate's own rules are pinned
 * beside it in the gateway; this suite pins what the spawn path does with the
 * answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The gate itself is gateway code now (`jobs/orchestrator/provider-capacity.ts`),
// and the harness routes `easy-jobs-orchestration` at the real module because
// `withJobLock` must be the real one. So this suite overlays exactly one export
// on the real seam and leaves the rest alone: what it is about is the SPAWN
// path's reaction to a hold, not the gate's own caching, staleness and
// fail-open rules, which are pinned beside the module in
// `easyclaw/src/jobs/orchestrator/provider-capacity.test.ts`.
const gate = vi.hoisted(() => ({
  hold: vi.fn(async () => null as { retryAt: number | null } | null),
}));

vi.mock("easy/plugin-sdk/easy-jobs-orchestration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/easy-jobs-orchestration")>()),
  providerCapacityHold: gate.hold,
}));

const { createTaskSpawnWorkerTool } = await import("./tools/task-spawn-worker.js");

beforeEach(() => {
  gate.hold.mockResolvedValue(null);
});

afterEach(() => {
  gate.hold.mockReset();
});

describe("#502 c1: task_spawn_worker refuses to spawn into a closed door", () => {
  /** The tool with a spawn fn that must never be reached when held. */
  function toolWithSpy() {
    const spawn = vi.fn(async () => ({ runId: "run-x" }));
    const tool = createTaskSpawnWorkerTool("coordinator", "agent:coordinator:1", spawn as never);
    return { tool, spawn };
  }

  it("held WITH a clock: refuses, names the instant, and never calls spawn", async () => {
    const retryAt = Date.now() + 12 * 60_000;
    gate.hold.mockResolvedValue({ retryAt });
    const { tool, spawn } = toolWithSpy();

    const result: any = await tool.execute("id", {
      jobId: "job-1", taskId: "task-1", agentId: "worker", brief: "do it", taskType: "build",
    });
    const body = JSON.parse(result.content[0].text);

    expect(body.error).toBe("provider_capacity");
    expect(body.message).toContain(new Date(retryAt).toISOString());
    // The point of the gate: no worker was burned on a closed door, and the
    // task was not touched, so nothing needs unwinding.
    expect(spawn).not.toHaveBeenCalled();
  });

  it("held with NO clock: falls through to the existing path, not a silent wait", async () => {
    gate.hold.mockResolvedValue({ retryAt: null });
    const { tool } = toolWithSpy();

    const result: any = await tool.execute("id", {
      jobId: "job-1", taskId: "task-1", agentId: "worker", brief: "do it", taskType: "build",
    });
    const body = JSON.parse(result.content[0].text);

    // Whatever it fails on downstream, it must NOT be the capacity gate: a
    // condition with no clock belongs in front of the operator.
    expect(body.error).not.toBe("provider_capacity");
  });

  it("available: the gate is transparent", async () => {
    gate.hold.mockResolvedValue(null);
    const { tool } = toolWithSpy();

    const result: any = await tool.execute("id", {
      jobId: "job-1", taskId: "task-1", agentId: "worker", brief: "do it", taskType: "build",
    });
    const body = JSON.parse(result.content[0].text);
    expect(body.error).not.toBe("provider_capacity");
  });
});
