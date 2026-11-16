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

// An agent starting a compaction of its own session (`oc_subagents` action
// `compact`): the attempt pauses at its next safe seam with an
// `agent_requested` request, and run.ts compacts through the one managed path
// and resumes the turn (private-repo/1p/plans/compaction/sections/01-ownership.md).

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

const agentRequest: PlayerOneCompactionRequest = {
  mechanism: "local_player_one",
  cause: "agent_requested",
  boundaries: {
    contextWindowTokens: 200_000,
    warningBoundaryTokens: 195_000,
    compactionTriggerTokens: 200_000,
    reasons: [],
  },
};

type AttemptParams = { onTurnPersisted?: () => void; resumeFailedTurn?: boolean; sessionKey?: string };

/** The first attempt persists its turn and pauses for the agent's request; the next one finishes. */
function queuePausedThenFinished(): void {
  mockedRunEmbeddedAttempt
    .mockImplementationOnce(async (params) => {
      (params as AttemptParams).onTurnPersisted?.();
      return makeAttemptResult({
        assistantTexts: [],
        playerOneCompactionRequest: agentRequest,
        playerOneCompactionPaused: true,
      });
    })
    .mockResolvedValueOnce(makeAttemptResult({ assistantTexts: ["Carried on from the summary."] }));
}

describe("an agent-started compaction", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    mockedCompactDirect.mockReset();
    mockedContextEngine.info.ownsCompaction = false;
  });

  it("runs through the existing compaction service once, forced, with the agent as the source", async () => {
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "Earlier work.", tokensBefore: 90_000 }),
    );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: baseParams.sessionKey,
        sessionFile: baseParams.sessionFile,
        force: true,
        runtimeContext: expect.objectContaining({
          trigger: "local_player_one",
          mechanism: "local_player_one",
          requestSource: "agent",
        }),
      }),
    );
    expect(result.meta.error).toBeUndefined();
  });

  it("is safe mid-turn: the paused turn resumes from its persisted transcript, its prompt not sent again", async () => {
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "Earlier work.", tokensBefore: 90_000 }),
    );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    const resumed = mockedRunEmbeddedAttempt.mock.calls[1]?.[0] as AttemptParams;
    expect(resumed.resumeFailedTurn).toBe(true);
    expect(result.meta.error).toBeUndefined();
  });

  it.each([
    ["found nothing to reduce", { ok: false as const, compacted: false as const, reason: "nothing to compact" }],
    ["failed", { ok: false as const, compacted: false as const, reason: "provider error" }],
  ])("the turn goes on when the compaction %s: the agent's request never ends its turn", async (_outcome, outcome) => {
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(outcome);

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.meta.error).toBeUndefined();
  });

  it("the turn resumes in a fresh attempt on the same session, after the compaction", async () => {
    // A fresh attempt is what gives the pins again (attach-pinned-files.ts:
    // no copy is in view after a compaction; its own test "is written again
    // after a compaction left no copy in view" pins that) and rebuilds the
    // persistent skills and loaded tools from the session row. This pins only
    // that an agent's own compaction ends its attempt and starts that fresh one.
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "Earlier work.", tokensBefore: 90_000 }),
    );

    await runEmbeddedPiAgent(baseParams);

    const [first, second] = mockedRunEmbeddedAttempt.mock.calls.map(([params]) => params as AttemptParams);
    expect(second).not.toBe(first);
    expect(second?.sessionKey).toBe(baseParams.sessionKey);
    expect(mockedCompactDirect.mock.invocationCallOrder[0]).toBeLessThan(
      mockedRunEmbeddedAttempt.mock.invocationCallOrder[1] ?? 0,
    );
  });

  it("asked in a batch that ends the turn, it runs as the turn ends and the turn stays ended", async () => {
    // A yield in the same batch ends the loop before the next model call, so
    // the attempt never pauses: the request is still pending when it ends.
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({ assistantTexts: [], playerOneCompactionRequest: agentRequest }),
    );
    mockedCompactDirect.mockResolvedValueOnce(
      makeCompactionSuccess({ summary: "Earlier work.", tokensBefore: 90_000 }),
    );

    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeContext: expect.objectContaining({ requestSource: "agent" }) }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.error).toBeUndefined();
  });
});
