import { afterEach, describe, expect, it, vi } from "vitest";
import { abortChatRunById, type ChatAbortOps } from "../../gateway/chat-abort.js";
import { acquireTurnSlot, configureTurnBudget, resetTurnBudgetForTests } from "../../process/turn-budget.js";
import { handOverSessionTurn, isSessionTurnPreparing } from "./handed-over-turns.js";
import { clearRunQueued, isSessionRunQueued, noteRunQueued, resetQueuedRunsForTest } from "./queued-runs.js";
import { isSessionTurnComing } from "./session-turn-coming.js";

/** A turn counts as on its way from its hand-over until it ends; one that was cut, only until it waits to end. */

const KEY = "agent:main:subagent:worker";
const coming = () => isSessionTurnComing({ sessionKey: KEY });

/** The gateway's own stop of one run. */
function stopRun(runId: string, controller: AbortController) {
  const entry = { controller, sessionId: "s", sessionKey: KEY, startedAtMs: 1, expiresAtMs: Number.MAX_SAFE_INTEGER };
  const ops: ChatAbortOps = {
    chatAbortControllers: new Map([[runId, entry]]),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatDeltaLastBroadcastLen: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: () => undefined,
    agentRunSeq: new Map(),
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
  };
  expect(abortChatRunById(ops, { runId, sessionKey: KEY, abortReason: "manager_stop" })).toEqual({ aborted: true });
}

afterEach(() => {
  resetQueuedRunsForTest();
  resetTurnBudgetForTests();
});

describe("a turn on its way", () => {
  it("counts from its hand-over to its end, and is being prepared until the gateway accepts it", () => {
    const turn = handOverSessionTurn({ sessionKey: KEY, runId: "r-1" });
    expect([coming(), isSessionTurnPreparing(KEY)]).toEqual([true, true]);
    turn.accepted();
    expect([coming(), isSessionTurnPreparing(KEY)]).toEqual([true, false]);
    turn.end();
    expect(coming()).toBe(false);
  });

  it("counts after it was cut while it is still being prepared, until its run waits for a place", async () => {
    configureTurnBudget({ budget: 1 });
    const releaseBusy = await acquireTurnSlot({ class: "interactive", sessionKey: "agent:main:main" });
    const controller = new AbortController();
    const turn = handOverSessionTurn({ sessionKey: KEY, runId: "r-1" });
    turn.accepted();
    stopRun("r-1", controller);
    expect(coming()).toBe(true);
    // Another run's wait says nothing of this one.
    const others = acquireTurnSlot({ class: "background", sessionKey: "agent:main:other", runId: "r-9" });
    expect(coming()).toBe(true);

    const waiting = acquireTurnSlot({
      class: "background",
      sessionKey: KEY,
      runId: "r-1",
      stopSignal: controller.signal,
    });
    expect(coming()).toBe(false);

    releaseBusy();
    (await others)();
    (await waiting)();
    // It has its place and is ending: it counts for that moment again.
    expect(coming()).toBe(true);
    turn.end();
    expect(coming()).toBe(false);
  });

  it("does not count once it was cut while it waits, in a lane or for a place", async () => {
    configureTurnBudget({ budget: 1 });
    const releaseBusy = await acquireTurnSlot({ class: "interactive", sessionKey: "agent:main:main" });
    const controller = new AbortController();
    const stopSignal = controller.signal;
    const turn = handOverSessionTurn({ sessionKey: KEY, runId: "r-1" });
    turn.accepted();
    const info = { queuedAhead: 1, activeCount: 1, current: () => undefined };
    noteRunQueued({ runId: "r-1", sessionKey: KEY, lane: "main", info, stopSignal });
    const waiting = acquireTurnSlot({ class: "background", sessionKey: KEY, runId: "r-1", stopSignal });
    expect(coming()).toBe(true);

    stopRun("r-1", controller);

    expect(coming()).toBe(false);
    expect(isSessionRunQueued({ sessionKey: KEY })).toBe(true);
    turn.end();
    releaseBusy();
    (await waiting)();
  });

  it("counts a second turn beside one that was stopped, and a second try under the same run id", () => {
    const first = handOverSessionTurn({ sessionKey: KEY, runId: "r-1" });
    first.accepted();
    const controller = new AbortController();
    const info = { queuedAhead: 1, activeCount: 1, current: () => undefined };
    noteRunQueued({ runId: "r-1", sessionKey: KEY, lane: "main", info, stopSignal: controller.signal });
    stopRun("r-1", controller);
    expect(coming()).toBe(false);
    const other = handOverSessionTurn({ sessionKey: KEY, runId: "r-2" });
    expect(coming()).toBe(true);
    other.end();
    first.end();
    clearRunQueued("r-1");
    const again = handOverSessionTurn({ sessionKey: KEY, runId: "r-1" });
    expect(coming()).toBe(true);
    again.end();
    expect(coming()).toBe(false);
  });
});
