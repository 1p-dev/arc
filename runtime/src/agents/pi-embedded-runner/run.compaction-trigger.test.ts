import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import type { PlayerOneCompactionRequest } from "../compaction-scheduler.js";
import { makeAttemptResult, makeCompactionSuccess, makeOverflowError } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedCompactDirect,
  mockedContextEngine,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams as baseParams,
} from "./run.overflow-compaction.harness.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

// The session's trigger at a measured percentage
// (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md#where-it-compacts):
// crossed mid-turn the attempt pauses at its seam and run.ts compacts and
// resumes the turn; crossed on the last reply the attempt ends with the
// request pending and run.ts queues a run that only compacts behind the turn,
// returning its reply without waiting. At 50% of a 200,000-token window over a
// 20,000-token base the threshold is 110,000.

// The compaction queued after the turn: it never settles here, so a run that
// waited for it would never return.
const queueEndOfTurnCompaction = vi.hoisted(() => vi.fn((_params: unknown) => new Promise<void>(() => {})));
vi.mock("./run/end-of-turn-compaction.runtime.js", () => ({ queueEndOfTurnCompaction }));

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

  it("crossed on the turn's last reply, queues a run that only compacts and returns the reply without waiting", async () => {
    queueEndOfTurnCompaction.mockClear();
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: ["Here is what I found."],
        playerOneCompactionRequest: { ...triggerRequest, measuredPromptTokens: 111_000 },
      }),
    );

    // Returns although the queued compaction never settles.
    const result = await runEmbeddedPiAgent(baseParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(mockedCompactDirect).not.toHaveBeenCalled();
    expect(queueEndOfTurnCompaction).toHaveBeenCalledOnce();
    expect(queueEndOfTurnCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: baseParams.sessionKey,
        sessionId: baseParams.sessionId,
        route: expect.objectContaining({ provider: expect.any(String), model: expect.any(String) }),
        // The separate compactor, if the run that only compacts makes nothing.
        compactor: expect.objectContaining({
          sessionId: baseParams.sessionId,
          sessionFile: baseParams.sessionFile,
          trigger: "local_player_one",
          currentTokenCount: 111_000,
        }),
      }),
    );
    expect(result.meta.error).toBeUndefined();
    expect(payloadTexts().at(-1)).toEqual(["Here is what I found."]);
  });

  it("without a session key to queue on, compacts in the run as before", async () => {
    queueEndOfTurnCompaction.mockClear();
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: ["Here is what I found."],
        playerOneCompactionRequest: { ...triggerRequest, measuredPromptTokens: 111_000 },
        compactionCacheCallCheckpoint: checkpoint,
      }),
    );
    mockedCompactDirect.mockResolvedValueOnce(makeCompactionSuccess({ summary: checkpoint.summary }));

    const result = await runEmbeddedPiAgent({ ...baseParams, sessionKey: undefined });

    expect(queueEndOfTurnCompaction).not.toHaveBeenCalled();
    expect(mockedCompactDirect).toHaveBeenCalledOnce();
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({ force: false, currentTokenCount: 111_000 }),
    );
    expect(result.meta.error).toBeUndefined();
  });

  it("crossed mid-turn, never queues a compaction after the turn", async () => {
    queueEndOfTurnCompaction.mockClear();
    queuePausedThenFinished();
    mockedCompactDirect.mockResolvedValueOnce(makeCompactionSuccess({ summary: checkpoint.summary }));

    await runEmbeddedPiAgent(baseParams);

    expect(queueEndOfTurnCompaction).not.toHaveBeenCalled();
  });
});

describe("a compaction asked of a running turn is never lost", () => {
  const askedRequest = (cause: "user_requested" | "agent_requested"): PlayerOneCompactionRequest => ({
    ...triggerRequest,
    cause,
  });

  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    mockedCompactDirect.mockReset();
    mockedContextEngine.info.ownsCompaction = false;
    queueEndOfTurnCompaction.mockClear();
  });

  it.each([
    ["the operator's", "user_requested", "user"],
    ["the agent's", "agent_requested", "agent"],
  ] as const)("queues %s after a turn that aborted before serving it, as theirs", async (_who, cause, askedBy) => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({ aborted: true, assistantTexts: [], playerOneCompactionRequest: askedRequest(cause) }),
    );

    await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).not.toHaveBeenCalled();
    expect(queueEndOfTurnCompaction).toHaveBeenCalledOnce();
    expect(queueEndOfTurnCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: baseParams.sessionKey,
        sessionId: baseParams.sessionId,
        askedBy,
        compactor: expect.objectContaining({ sessionFile: baseParams.sessionFile }),
      }),
    );
  });

  it("queues the operator's after a turn whose last reply failed", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: [],
        lastAssistant: { stopReason: "error", errorMessage: "upstream broke" } as never,
        playerOneCompactionRequest: askedRequest("user_requested"),
      }),
    );

    await runEmbeddedPiAgent(baseParams).catch(() => undefined);

    expect(queueEndOfTurnCompaction).toHaveBeenCalledWith(expect.objectContaining({ askedBy: "user" }));
  });

  it("serves it in the run when the turn ends normally, and queues nothing after", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: ["Done."],
        playerOneCompactionRequest: askedRequest("user_requested"),
        compactionCacheCallCheckpoint: checkpoint,
      }),
    );
    mockedCompactDirect.mockResolvedValueOnce(makeCompactionSuccess({ summary: checkpoint.summary }));

    await runEmbeddedPiAgent(baseParams);

    expect(mockedCompactDirect).toHaveBeenCalledOnce();
    expect(mockedCompactDirect).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeContext: expect.objectContaining({ requestSource: "user" }) }),
    );
    expect(queueEndOfTurnCompaction).not.toHaveBeenCalled();
  });
});

describe("a compaction in a turn is one episode, under one id", () => {
  // The chat names a compaction's card by the episode id its
  // chat.compaction.start carries, and the transcript's status entries by
  // their operationId. When the attempt's compaction call opened the episode
  // (run/compaction-call-signal.ts), the run's own edges and the compactor
  // under it write under the call's id, so the chat draws one card.
  const askedRequest = (cause: "user_requested" | "agent_requested"): PlayerOneCompactionRequest => ({
    ...triggerRequest,
    cause,
  });

  let callSignal: typeof import("./run/compaction-call-signal.js");
  let sessionActivity: typeof import("../../gateway/session-activity.js");
  let resetAnnounced: () => void;
  let subscribe: typeof import("../../infra/domain-events/bus.js").subscribeDomainEvents;
  let announced: DomainEvent[] = [];
  let stop: () => void = () => undefined;
  /** For each compaction the run made: the id it was handed, and the episode the session was compacting under. */
  let compactor: Array<{ operationId: unknown; latched: string | undefined }> = [];

  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    // The run's own copies, loaded after the harness reset the module registry.
    callSignal = await import("./run/compaction-call-signal.js");
    sessionActivity = await import("../../gateway/session-activity.js");
    resetAnnounced = (await import("../compaction-activity.js")).resetCompactionActivityForTest;
    subscribe = (await import("../../infra/domain-events/bus.js")).subscribeDomainEvents;
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    mockedCompactDirect.mockReset();
    mockedContextEngine.info.ownsCompaction = false;
    queueEndOfTurnCompaction.mockClear();
    sessionActivity.resetCompactingSessionsForTest();
    resetAnnounced();
    announced = [];
    compactor = [];
    stop = subscribe((event) => {
      if (event.type === "chat.compaction.start" || event.type === "chat.compaction.end") {
        announced.push(event);
      }
    });
    mockedCompactDirect.mockImplementation(async (params) => {
      compactor.push({
        operationId: (params as { runtimeContext?: { operationId?: unknown } }).runtimeContext?.operationId,
        latched: sessionActivity.readCompactingEpisodeId(baseParams.sessionKey),
      });
      return makeCompactionSuccess({ summary: checkpoint.summary });
    });
  });

  afterEach(() => stop());

  /** An attempt that makes the compaction call, as attempt.ts does, then returns. */
  function callingAttempt(result: Partial<EmbeddedRunAttemptResult>) {
    return async (params: unknown) => {
      const { sessionKey, runId } = params as { sessionKey?: string; runId: string };
      callSignal.openCompactionCallSignal({ sessionKey, runId });
      return makeAttemptResult(result);
    };
  }

  function episodeIds(type: "chat.compaction.start" | "chat.compaction.end"): unknown[] {
    return announced
      .filter((event) => event.type === type)
      .map((event) => (event.payload as { episodeId?: unknown }).episodeId);
  }

  /** One start and one end, under the id the compactor was handed and the session was compacting under. */
  function expectOneEpisode(): string {
    const [episodeId] = episodeIds("chat.compaction.start");
    expect(episodeIds("chat.compaction.start")).toEqual([episodeId]);
    expect(episodeIds("chat.compaction.end")).toEqual([episodeId]);
    expect(compactor).toEqual([{ operationId: episodeId, latched: episodeId }]);
    return String(episodeId);
  }

  it.each([
    [
      "the session's trigger, mid-turn",
      {
        assistantTexts: [],
        playerOneCompactionRequest: triggerRequest,
        playerOneCompactionPaused: true,
        compactionCacheCallCheckpoint: checkpoint,
      },
    ],
    [
      "a Compact now that joined the turn",
      { playerOneCompactionRequest: askedRequest("user_requested"), compactionCacheCallCheckpoint: checkpoint },
    ],
    [
      "the agent's request",
      { playerOneCompactionRequest: askedRequest("agent_requested"), compactionCacheCallCheckpoint: checkpoint },
    ],
    ["an overflow after the call", { promptError: makeOverflowError(), compactionCacheCallCheckpoint: checkpoint }],
  ] as const)("at its seam for %s, the call's id names the start and every entry", async (_path, result) => {
    mockedRunEmbeddedAttempt
      .mockImplementationOnce(callingAttempt(result as Partial<EmbeddedRunAttemptResult>))
      .mockResolvedValueOnce(makeAttemptResult({ assistantTexts: ["Carried on."] }));

    await runEmbeddedPiAgent(baseParams);

    expect(expectOneEpisode()).toMatch(/^run-1:cache-call-/);
  });

  it("with no call made, the run's own id names the start and every entry", async () => {
    queuePausedThenFinished();

    await runEmbeddedPiAgent(baseParams);

    expect(expectOneEpisode()).toMatch(/^run-1:/);
  });
});
