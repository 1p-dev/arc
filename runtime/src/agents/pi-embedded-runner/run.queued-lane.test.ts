import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import type { LaneQueuedInfo } from "../../process/command-queue.js";
import { readHeldRunTurnOrigin, reportTurnFor, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { isSessionRunQueued, readQueuedRun, resetQueuedRunsForTest } from "./queued-runs.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedEnqueueCommandInLane,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

type EnqueueOptions = { onQueued?: (info: LaneQueuedInfo) => void };
type AttemptParams = { onAgentEvent?: (event: { stream: string; data: Record<string, unknown> }) => void };

const { runId, sessionKey } = overflowBaseRunParams;

/**
 * Protocol test 3 (mai, 2026-11-16): an accepted message to a finished
 * manager waited 91 s before its run started, 82 s of it on `main` behind four
 * writer runs. The session read `done` and `agent.wait` expired with no reason,
 * because nothing recorded a turn that waits in a lane. A run that cannot start
 * at once says so, and stops saying so when it starts.
 */
describe("runEmbeddedPiAgent queued in a lane", () => {
  const events: AgentEventPayload[] = [];
  let unsubscribe: (() => void) | undefined;

  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
    resetQueuedRunsForTest();
    events.length = 0;
    unsubscribe = onAgentEvent((event) => {
      if (event.runId === runId && event.stream === "lifecycle") {
        events.push(event);
      }
    });
  });

  afterEach(() => {
    unsubscribe?.();
  });

  const queuedEvents = () => events.filter((event) => event.data.phase === "queued");

  it("says it is queued on the global lane, and behind how many, until it starts", async () => {
    let inTheLane: ReturnType<typeof readQueuedRun>;
    let preparing: ReturnType<typeof readQueuedRun>;
    let started: { queued: ReturnType<typeof readQueuedRun>; sessionQueued: boolean } | undefined;
    // The harness names the lanes "session-lane" and "global-lane". The global
    // lane is busy: three ahead of this run and four running, then one ahead.
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown, opts?: EnqueueOptions) => {
      if (lane === "global-lane") {
        opts?.onQueued?.({ queuedAhead: 3, activeCount: 4, current: () => ({ queuedAhead: 1, activeCount: 4 }) });
        inTheLane = readQueuedRun(runId);
      }
      return task();
    });
    mockedRunEmbeddedAttempt.mockImplementation(async (params) => {
      // Out of the lane but not yet started: still queued, not done.
      preparing = readQueuedRun(runId);
      (params as AttemptParams).onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
      started = { queued: readQueuedRun(runId), sessionQueued: isSessionRunQueued({ sessionKey }) };
      return makeAttemptResult();
    });

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(inTheLane).toEqual({ lane: "global-lane", queuedAhead: 1, activeCount: 4, queuedAt: expect.any(Number) });
    expect(preparing?.lane).toBe("global-lane");
    expect(started).toEqual({ queued: undefined, sessionQueued: false });
    expect(queuedEvents()).toHaveLength(1);
    expect(queuedEvents()[0]).toMatchObject({
      sessionKey,
      data: { phase: "queued", lane: "global-lane", queuedAhead: 3, activeCount: 4 },
    });
  });

  it("keeps a session-lane wait until it starts, with nothing ahead once it has left the lane", async () => {
    let onAFreeGlobalLane: ReturnType<typeof readQueuedRun>;
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown, opts?: EnqueueOptions) => {
      if (lane === "session-lane") {
        // Behind the session's own running turn; it has left that queue by the
        // time the global lane takes it.
        opts?.onQueued?.({ queuedAhead: 0, activeCount: 1, current: () => undefined });
      } else {
        onAFreeGlobalLane = readQueuedRun(runId);
      }
      return task();
    });
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(onAFreeGlobalLane).toEqual({
      lane: "session-lane",
      queuedAhead: 0,
      activeCount: 1,
      queuedAt: expect.any(Number),
    });
    expect(queuedEvents().map((event) => event.data.lane)).toEqual(["session-lane"]);
    // Ended: nothing says it is still waiting.
    expect(readQueuedRun(runId)).toBeUndefined();
    expect(isSessionRunQueued({ sessionKey })).toBe(false);
  });

  it("is not left queued when the lane refuses it before it starts", async () => {
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown, opts?: EnqueueOptions) => {
      if (lane === "global-lane") {
        opts?.onQueued?.({ queuedAhead: 2, activeCount: 4, current: () => undefined });
        return Promise.reject(new Error("lane cleared"));
      }
      return task();
    });

    await expect(runEmbeddedPiAgent(overflowBaseRunParams)).rejects.toThrow("lane cleared");
    expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
    expect(readQueuedRun(runId)).toBeUndefined();
  });

  // Every way a queued run can end without ever starting leaves nothing saying
  // it still waits: a queued record that stayed would keep its session reading
  // `queued` (the tree, a wait, a take-over by label) for as long as the gateway
  // ran. The one place that clears it is where the run's lane promise settles.
  describe("is not left queued when it ends without starting", () => {
    const queueOnGlobalLane = () =>
      mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown, opts?: EnqueueOptions) => {
        if (lane === "global-lane") {
          opts?.onQueued?.({ queuedAhead: 1, activeCount: 4, current: () => ({ queuedAhead: 1, activeCount: 4 }) });
        }
        return task();
      });

    const expectNothingWaiting = () => {
      expect(queuedEvents()).toHaveLength(1);
      expect(readQueuedRun(runId)).toBeUndefined();
      expect(isSessionRunQueued({ sessionKey })).toBe(false);
    };

    it("when the session lane refuses it while it waits there", async () => {
      mockedEnqueueCommandInLane.mockImplementation((lane: string, _task: () => unknown, opts?: EnqueueOptions) => {
        if (lane === "session-lane") {
          opts?.onQueued?.({ queuedAhead: 0, activeCount: 1, current: () => ({ queuedAhead: 0, activeCount: 1 }) });
          return Promise.reject(new Error("lane cleared"));
        }
        return Promise.reject(new Error("the global lane was never reached"));
      });

      await expect(runEmbeddedPiAgent(overflowBaseRunParams)).rejects.toThrow("lane cleared");

      expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
      expectNothingWaiting();
    });

    it("when it is withdrawn while it waits on the global lane", async () => {
      const withdraw = new AbortController();
      mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown, opts?: EnqueueOptions) => {
        if (lane === "global-lane") {
          opts?.onQueued?.({ queuedAhead: 1, activeCount: 4, current: () => ({ queuedAhead: 1, activeCount: 4 }) });
          withdraw.abort();
        }
        return task();
      });

      await expect(
        runEmbeddedPiAgent({ ...overflowBaseRunParams, withdrawSignal: withdraw.signal }),
      ).rejects.toMatchObject({ name: "CommandLaneWithdrawnError" });

      expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
      expectNothingWaiting();
    });

    it("when the attempt fails before it emits a start", async () => {
      queueOnGlobalLane();
      mockedRunEmbeddedAttempt.mockRejectedValue(new Error("no model"));

      await runEmbeddedPiAgent(overflowBaseRunParams).catch(() => undefined);

      expect(mockedRunEmbeddedAttempt).toHaveBeenCalled();
      expectNothingWaiting();
    });

    it("when it is aborted while it waits", async () => {
      queueOnGlobalLane();
      mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult({ aborted: true }));

      await runEmbeddedPiAgent({ ...overflowBaseRunParams, abortSignal: AbortSignal.abort() }).catch(() => undefined);

      expect(mockedRunEmbeddedAttempt).toHaveBeenCalled();
      expectNothingWaiting();
    });
  });

  it("records no queued wait for a compaction-only run, which is not a turn and never emits a start", async () => {
    let recordedWhileWaiting: ReturnType<typeof readQueuedRun> | "unset" = "unset";
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown, opts?: EnqueueOptions) => {
      if (lane === "global-lane") {
        opts?.onQueued?.({ queuedAhead: 1, activeCount: 4, current: () => ({ queuedAhead: 1, activeCount: 4 }) });
        recordedWhileWaiting = readQueuedRun(runId);
      }
      return task();
    });
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    // Whatever the compaction path then does in this harness, the wait is what is pinned.
    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      compactOnly: { operationId: "compact-op-1", requestSource: "user" },
    }).catch(() => undefined);

    expect(recordedWhileWaiting).toBeUndefined();
    expect(queuedEvents()).toEqual([]);
  });

  it("says nothing when it starts at once", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValue(makeAttemptResult());

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(queuedEvents()).toEqual([]);
  });

  it("holds turn origin under the session lane so a queued turn cannot overwrite an active turn's origin", async () => {
    resetRunTurnOriginsForTest();
    const sharedSessionKey = "agent:main:shared-origin-test";
    let sessionChain = Promise.resolve();
    let sessionLaneCalls = 0;
    let resolveSecondQueued!: () => void;
    const secondRunEnqueuedOnSessionLane = new Promise<void>((resolve) => {
      resolveSecondQueued = resolve;
    });
    mockedEnqueueCommandInLane.mockImplementation((lane: string, task: () => unknown) => {
      if (lane === "session-lane") {
        sessionLaneCalls += 1;
        if (sessionLaneCalls === 2) {
          resolveSecondQueued();
        }
        const next = sessionChain.then(() => task());
        sessionChain = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      }
      return task();
    });

    let releaseFirstAttempt!: () => void;
    const firstAttemptEntered = new Promise<void>((resolve) => {
      mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirstAttempt = done;
        });
        return makeAttemptResult();
      });
    });

    let secondOriginWhileRunning: string | undefined;
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      secondOriginWhileRunning = reportTurnFor({ sessionKey: sharedSessionKey }).origin;
      return makeAttemptResult();
    });

    const firstRun = runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      runId: "run-outside-active",
      sessionKey: sharedSessionKey,
      messageChannel: "telegram",
      inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
      senderIsOwner: false,
      ownerAuthoritySource: "none",
    });
    await firstAttemptEntered;
    expect(readHeldRunTurnOrigin("run-outside-active")?.origin).toBe("contact");
    expect(reportTurnFor({ sessionKey: sharedSessionKey }).origin).toBe("contact");

    // Enqueue an operator turn behind the active outside turn on the same session lane.
    const secondRun = runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      runId: "run-operator-queued",
      sessionKey: sharedSessionKey,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    });
    await secondRunEnqueuedOnSessionLane;

    // While the outside turn still holds the session lane, the queued operator turn
    // has not held its origin or overwritten latestRunOfSession.
    expect(readHeldRunTurnOrigin("run-operator-queued")).toBeUndefined();
    expect(reportTurnFor({ sessionKey: sharedSessionKey }).origin).toBe("contact");

    releaseFirstAttempt();
    await Promise.all([firstRun, secondRun]);
    expect(secondOriginWhileRunning).toBe("operator");
    resetRunTurnOriginsForTest();
  });
});
