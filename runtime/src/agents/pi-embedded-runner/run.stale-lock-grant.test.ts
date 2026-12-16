import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readLockClaim } from "../../locks/validate.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedEnqueueCommandInLane,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let claimLock: typeof import("../../locks/service.js").claimLock;
let releaseLock: typeof import("../../locks/service.js").releaseLock;
let setLockServiceDepsForTests: typeof import("../../locks/service-state.js").setLockServiceDepsForTests;
let stopLockService: typeof import("../../locks/sweeper.js").stopLockService;
let setPlayerOneDbPathForTests: typeof import("../../player-one-db/database.js").setPlayerOneDbPathForTests;

let scratch = "";

function lockClaim(over: Record<string, unknown> = {}) {
  const input = readLockClaim({ resource: "test-runner", reason: "runner check", ttl_minutes: 20, ...over });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

describe("runEmbeddedPiAgent stale lock grant lane-wait guard (T-1210)", () => {
  beforeAll(async () => {
    // Load after `loadRunOverflowCompactionHarness` (which calls `vi.resetModules`)
    // so `run.ts` and the test share the same `locks/store.ts` and `database.ts` instance.
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    ({ claimLock, releaseLock } = await import("../../locks/service.js"));
    ({ setLockServiceDepsForTests } = await import("../../locks/service-state.js"));
    ({ stopLockService } = await import("../../locks/sweeper.js"));
    ({ setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js"));
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
    mockedEnqueueCommandInLane.mockImplementation((_lane: string, task: () => unknown) => task());
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "run-stale-lock-grant-"));
    setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
    setLockServiceDepsForTests({
      now: () => Date.now(),
      newId: () => "claim-lane-1",
      deliver: async () => ({ deliveryId: "d-1", status: "queued" }),
      cancel: undefined,
    });
  });

  afterEach(() => {
    stopLockService();
    setLockServiceDepsForTests(null);
    setPlayerOneDbPathForTests(null);
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it("skips a lock grant turn released while waiting on the session lane and emits lifecycle end", async () => {
    await claimLock({ sessionKey: "agent:main:b", agentId: "main" }, lockClaim(), { queue: false });
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    // Simulate the claim being released while this run waited behind another turn on session-lane.
    mockedEnqueueCommandInLane.mockImplementation(async (lane: string, task: () => unknown) => {
      if (lane === "session-lane") {
        await releaseLock("agent:main:b", "test-runner");
      }
      return await task();
    });

    const onAgentEvent = vi.fn();
    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      onAgentEvent,
      inputSystemEntry: {
        type: "lock",
        text: 'You now hold the exclusive lock "test-runner".',
        idempotencyKey: "lock:claim-lane-1:granted",
        data: {
          source: "lock",
          event: "granted",
          resource: "test-runner",
          claimId: "claim-lane-1",
          kind: "exclusive",
        },
      },
    });

    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
    expect(result.payloads).toEqual([]);
    expect(onAgentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: "lifecycle",
        data: expect.objectContaining({ phase: "end", aborted: false }),
      }),
    );
  });

  it("runs normally when the lock claim is still held after acquiring the session lane", async () => {
    await claimLock({ sessionKey: "agent:main:b", agentId: "main" }, lockClaim(), { queue: false });
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      inputSystemEntry: {
        type: "lock",
        text: 'You now hold the exclusive lock "test-runner".',
        idempotencyKey: "lock:claim-lane-1:granted",
        data: {
          source: "lock",
          event: "granted",
          resource: "test-runner",
          claimId: "claim-lane-1",
          kind: "exclusive",
        },
      },
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });
});
