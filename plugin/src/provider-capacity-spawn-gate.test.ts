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
 * in a silent wait), and any error fails OPEN.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAuthProfileStore, resolveProviderCapacity } from "openclaw/plugin-sdk/provider-auth";
import { _resetProviderCapacityCache, providerCapacityHold } from "./provider-capacity.js";
import { createTaskSpawnWorkerTool } from "./tools/task-spawn-worker.js";

beforeEach(() => {
  _resetProviderCapacityCache();
  vi.mocked(loadAuthProfileStore).mockReturnValue({ version: 1, profiles: {} } as never);
});

afterEach(() => {
  _resetProviderCapacityCache();
  vi.mocked(resolveProviderCapacity).mockReset();
});

describe("#502 c1: provider capacity gate semantics the spawn path adopts", () => {
  it("exhausted WITH a clock produces a hold carrying the retry instant", async () => {
    const retryAt = Date.now() + 10 * 60_000;
    vi.mocked(resolveProviderCapacity).mockReturnValue({ status: "exhausted", retryAt } as never);

    const hold = await providerCapacityHold();
    expect(hold).not.toBeNull();
    expect(hold?.retryAt).toBe(retryAt);
  });

  it("exhausted with NO clock holds without a retry instant -- callers must fall through", async () => {
    vi.mocked(resolveProviderCapacity).mockReturnValue({ status: "exhausted", retryAt: null } as never);

    const hold = await providerCapacityHold();
    // The hold exists but has no clock. Waiting cannot fix disabled, billing
    // or revoked auth, so a caller that treats this as a wait would hide the
    // condition instead of surfacing it.
    expect(hold?.retryAt ?? null).toBeNull();
  });

  it("available produces no hold at all", async () => {
    vi.mocked(resolveProviderCapacity).mockReturnValue({ status: "available" } as never);
    expect(await providerCapacityHold()).toBeNull();
  });

  it("fails OPEN: a gate that cannot read the store never blocks progress", async () => {
    vi.mocked(loadAuthProfileStore).mockImplementation(() => {
      throw new Error("auth store unreadable");
    });
    expect(await providerCapacityHold()).toBeNull();
  });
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
    vi.mocked(resolveProviderCapacity).mockReturnValue({ status: "exhausted", retryAt } as never);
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
    vi.mocked(resolveProviderCapacity).mockReturnValue({ status: "exhausted", retryAt: null } as never);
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
    vi.mocked(resolveProviderCapacity).mockReturnValue({ status: "available" } as never);
    const { tool } = toolWithSpy();

    const result: any = await tool.execute("id", {
      jobId: "job-1", taskId: "task-1", agentId: "worker", brief: "do it", taskType: "build",
    });
    const body = JSON.parse(result.content[0].text);
    expect(body.error).not.toBe("provider_capacity");
  });
});
