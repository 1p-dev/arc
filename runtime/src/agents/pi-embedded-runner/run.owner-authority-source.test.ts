import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeAttemptResult, mockOverflowRetrySuccess } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedCompactDirect,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

/**
 * FAIL 2 of the int-7 probe of mai (.local/next-stage/mai-probe-int7.md): every
 * live `[tools-load]` owner-only refusal read `authoritySource=absent`, on both
 * ingresses, so the diagnostic 0.3.209 shipped could not report which arm of the
 * one resolver produced the verdict.
 *
 * The gap was here. Every other hop carries `ownerAuthoritySource` -- the agent
 * RPC, `commands/agent.ts`, `run/attempt.ts`, `pi-tools.ts`, `player-one-tools.ts`,
 * `core-tools-install.ts` -- but this runner builds its downstream arguments as
 * explicit field lists, and those lists named `senderIsOwner` alone. The
 * authority reached tool registration; the source naming it did not.
 */
describe("runEmbeddedPiAgent carries the owner-authority source to tool registration", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
  });

  it("hands the attempt the arm the verdict came from, beside the verdict", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      senderIsOwner: false,
      ownerAuthoritySource: "none",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ senderIsOwner: false, ownerAuthoritySource: "none" }),
    );
  });

  it("names the session-stamp arm, which is the reading the flip needed", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ senderIsOwner: true, ownerAuthoritySource: "session-stamp" }),
    );
  });

  it("leaves the source absent when the caller resolved none, so a registration gap stays legible", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, senderIsOwner: false });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(expect.objectContaining({ ownerAuthoritySource: undefined }));
  });

  it("hands the attempt a scheduled task's steering closure", async () => {
    // A cron job bound to an existing chat closes its run to mid-turn
    // messages (cron/isolated-agent/run.ts). The attempt builds the handle that
    // enforces it, and this runner's explicit field list must not drop it.
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, closedToSteering: "scheduled-task" });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ closedToSteering: "scheduled-task" }),
    );
  });

  it("hands the attempt where a scheduled job's answer is delivered", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());
    const answerTarget = { channel: "telegram", to: "-1001" };

    await runEmbeddedPiAgent({ ...overflowBaseRunParams, trigger: "cron", answerTarget });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledWith(expect.objectContaining({ trigger: "cron", answerTarget }));
  });

  it("carries it into the compaction run's runtime context too", async () => {
    mockOverflowRetrySuccess({
      runEmbeddedAttempt: mockedRunEmbeddedAttempt,
      compactDirect: mockedCompactDirect,
    });

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    });

    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeContext: expect.objectContaining({ senderIsOwner: true, ownerAuthoritySource: "connection" }),
      }),
    );
  });
});
