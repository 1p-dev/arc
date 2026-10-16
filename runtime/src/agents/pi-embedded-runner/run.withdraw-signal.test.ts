import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedEnqueueCommandInLane,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

/**
 * The 2026-10-16 shakedown: a scheduled run queued behind a 23-minute chat
 * turn outlived its job's 60 s timeout in the queue, then started anyway. It
 * wrote the job's prompt into the chat, failed every model at once as "timed
 * out" and posted a provider timeout notice there. A turn whose withdrawSignal
 * has fired by the time it would start must not start at all.
 */
describe("runEmbeddedPiAgent withdrawSignal", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
  });

  it("hands the session lane the signal, so a queued turn is withdrawn when it fires", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());
    const withdraw = new AbortController();

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, withdrawSignal: withdraw.signal });

    // The harness names the lanes "session-lane" and "global-lane".
    expect(mockedEnqueueCommandInLane).toHaveBeenCalledWith(
      "session-lane",
      expect.any(Function),
      expect.objectContaining({ signal: withdraw.signal }),
    );
  });

  it("does not start a turn withdrawn while it waited behind the session lane", async () => {
    const withdraw = new AbortController();
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown) => {
      if (lane === "session-lane") {
        // The job's timeout fires while the turn waits for the session to free.
        withdraw.abort("cron: job execution timed out");
      }
      return task();
    });

    await expect(
      runEmbeddedPiAgent({ ...overflowBaseRunParams, withdrawSignal: withdraw.signal }),
    ).rejects.toMatchObject({ name: "CommandLaneWithdrawnError" });
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
  });
});
