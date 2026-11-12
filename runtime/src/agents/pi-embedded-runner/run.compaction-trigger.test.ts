import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneCompactionRequest } from "../compaction-scheduler.js";
import { makeAttemptResult, makeCompactionSuccess } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedCompactDirect,
  mockedContextEngine,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams as baseParams,
} from "./run.overflow-compaction.harness.js";

// The session's trigger at a measured percentage
// (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md#where-it-compacts):
// crossed mid-turn the attempt pauses at its seam and run.ts compacts and
// resumes the turn; crossed on the last reply the attempt ends with the
// request pending and run.ts compacts before the run ends. At 50% of a
// 200,000-token window over a 20,000-token base the threshold is 110,000.

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

const triggerRequest: PlayerOneCompactionRequest = {
  mechanism: "local_player_one",
  cause: "measured_threshold",
  measuredPromptTokens: 112_000,
  boundaries: {
    contextWindowTokens: 200_000,
    warningBoundaryTokens: 105_000,
    compactionTriggerTokens: 110_000,
    reasons: [],
  },
};

const checkpoint = { summary: "## Goal\n- the task", firstKeptEntryId: "entry-9" };

type AttemptParams = {
  onTurnPersisted?: () => void;
  resumeFailedTurn?: boolean;
  compactionTriggerDisarmed?: boolean;
};

function attemptParams(index: number): AttemptParams {
  return mockedRunEmbeddedAttempt.mock.calls[index]?.[0] as AttemptParams;
}

/** The first attempt persists its turn and pauses at its seam for the trigger; the next one finishes the turn. */
function queuePausedThenFinished(): void {
  mockedRunEmbeddedAttempt
    .mockImplementationOnce(async (params) => {
      (params as AttemptParams).onTurnPersisted?.();
      return makeAttemptResult({
        assistantTexts: [],
        playerOneCompactionRequest: triggerRequest,
        playerOneCompactionPaused: true,
        compactionCacheCallCheckpoint: checkpoint,
      });
    })
    .mockResolvedValueOnce(makeAttemptResult({ assistantTexts: ["Carried on from the summary."] }));
}

/** The harness's payload builder, a mock: what the run hands on as its reply. */
let buildPayloads: { mock: { calls: unknown[][]; invocationCallOrder: number[] } };

function payloadTexts(): unknown[] {
  return buildPayloads.mock.calls.map(([params]) => (params as { assistantTexts?: string[] }).assistantTexts);
}

describe("the session's trigger in a run", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    buildPayloads = (await import("./run/payloads.js")).buildEmbeddedRunPayloads as unknown as typeof buildPayloads;
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    mockedCompactDirect.mockReset();
    mockedContextEngine.info.ownsCompaction = false;
  });

  it("crossed mid-turn, compacts once at the seam from the turn's own request and carries on", async () => {
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(makeCompactionSuccess({ summary: checkpoint.summary }));

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        // To the threshold, keeping the recent part: not forced like the floor.
        force: false,
        currentTokenCount: 112_000,
        runtimeContext: expect.objectContaining({
          trigger: "local_player_one",
          cacheCallCheckpoint: checkpoint,
        }),
      }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(attemptParams(1).resumeFailedTurn).toBe(true);
    expect(mockedCompactDirect.mock.invocationCallOrder[0]).toBeLessThan(
      mockedRunEmbeddedAttempt.mock.invocationCallOrder[1] ?? 0,
    );
    expect(result.meta.error).toBeUndefined();
    expect(payloadTexts().at(-1)).toEqual(["Carried on from the summary."]);
  });

  it("disarms the trigger for the attempt it resumes, and only that one", async () => {
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(makeCompactionSuccess({ summary: checkpoint.summary }));

    await runEmbeddedPiAgent(baseParams);

    expect(attemptParams(0).compactionTriggerDisarmed).toBe(false);
    expect(attemptParams(1).compactionTriggerDisarmed).toBe(true);
  });

  it.each([
    ["found nothing to reduce", { ok: false as const, compacted: false as const, reason: "nothing to compact" }],
    ["failed", { ok: false as const, compacted: false as const, reason: "provider error" }],
  ])("carries on when its compaction %s: the trigger never ends a turn", async (_outcome, outcome) => {
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(outcome);

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(attemptParams(1).compactionTriggerDisarmed).toBe(true);
    expect(result.meta.error).toBeUndefined();
  });

  it("crossed on the turn's last reply, compacts before the run ends and the turn stays ended", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: ["Here is what I found."],
        playerOneCompactionRequest: { ...triggerRequest, measuredPromptTokens: 111_000 },
        compactionCacheCallCheckpoint: checkpoint,
      }),
    );
    mockedCompactDirect.mockResolvedValueOnce(makeCompactionSuccess({ summary: checkpoint.summary }));

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        force: false,
        currentTokenCount: 111_000,
        runtimeContext: expect.objectContaining({ cacheCallCheckpoint: checkpoint }),
      }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.error).toBeUndefined();
    // The reply is the turn's, and the run hands it on once the compaction is
    // done: a channel without block streaming sends it then.
    expect(payloadTexts().at(-1)).toEqual(["Here is what I found."]);
    expect(mockedCompactDirect.mock.invocationCallOrder[0]).toBeLessThan(
      buildPayloads.mock.invocationCallOrder.at(-1) ?? 0,
    );
  });
});
