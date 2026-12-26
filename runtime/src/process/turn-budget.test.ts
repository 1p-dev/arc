import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __testing as queueMetrics, readQueueWindows } from "../infra/queue-metrics.js";
import { CommandLaneWithdrawnError } from "./command-queue.js";
import {
  acquireTurnSlot,
  configureTurnBudget,
  getTurnBudgetSnapshot,
  getTurnHoldForSession,
  isSessionWaitingInTurnBudget,
  onTurnHoldCleared,
  onTurnHeld,
  resetTurnBudgetForTests,
  resetTurnBudgetRuntime,
  setTurnBackgroundHold,
  TURN_SLOT_INTERACTIVE_SERIES,
  withTurnSlot,
  type TurnHoldClearedEvent,
  type TurnHeldEvent,
  type TurnSlotRequest,
} from "./turn-budget.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("turn budget", () => {
  beforeEach(() => {
    resetTurnBudgetForTests();
  });
  afterEach(() => {
    resetTurnBudgetForTests();
  });

  it("null budget admits everything immediately", async () => {
    configureTurnBudget({ budget: null });
    const releases = await Promise.all(Array.from({ length: 40 }, () => acquireTurnSlot({ class: "background" })));
    expect(getTurnBudgetSnapshot().executing.total).toBe(40);
    for (const release of releases) {
      release();
    }
    expect(getTurnBudgetSnapshot().executing.total).toBe(0);
  });

  it("caps executing turns at the budget; queued work runs FIFO as slots free (CAP+20)", async () => {
    const CAP = 4;
    configureTurnBudget({ budget: CAP, reservedInteractive: 0 });
    let executing = 0;
    let peak = 0;
    const completedOrder: number[] = [];
    const runs = Array.from({ length: CAP + 20 }, (_, index) =>
      acquireTurnSlot({ class: "background", runId: `run-${index}` }).then(async (release) => {
        executing += 1;
        peak = Math.max(peak, executing);
        await tick();
        executing -= 1;
        completedOrder.push(index);
        release();
      }),
    );
    await Promise.all(runs);
    expect(peak).toBe(CAP);
    // FIFO within the class: dispatch order is submission order.
    expect(completedOrder).toEqual(Array.from({ length: CAP + 20 }, (_, index) => index));
    expect(getTurnBudgetSnapshot().executing.total).toBe(0);
    expect(getTurnBudgetSnapshot().waiting).toHaveLength(0);
  });

  it("reserves interactive slots: background stops short, interactive fills the budget", async () => {
    configureTurnBudget({ budget: 4, reservedInteractive: 2 });
    const bg1 = await acquireTurnSlot({ class: "background" });
    const bg2 = await acquireTurnSlot({ class: "background" });
    let bg3Started = false;
    const bg3 = acquireTurnSlot({ class: "background" }).then((release) => {
      bg3Started = true;
      return release;
    });
    await tick();
    // Background cap = 4 - 2 = 2, so the third background turn waits...
    expect(bg3Started).toBe(false);
    expect(getTurnBudgetSnapshot().executing.background).toBe(2);
    // ...while interactive turns still use the whole budget.
    const int1 = await acquireTurnSlot({ class: "interactive" });
    const int2 = await acquireTurnSlot({ class: "interactive" });
    expect(getTurnBudgetSnapshot().executing.total).toBe(4);
    bg1();
    await tick();
    // A freed background slot goes to the queued background turn.
    expect(bg3Started).toBe(true);
    bg2();
    int1();
    int2();
    (await bg3)();
  });

  it("interactive dispatches ahead of queued background work", async () => {
    configureTurnBudget({ budget: 2, reservedInteractive: 0 });
    const first = await acquireTurnSlot({ class: "background" });
    const second = await acquireTurnSlot({ class: "background" });
    const order: string[] = [];
    const queuedBackground = acquireTurnSlot({ class: "background" }).then((release) => {
      order.push("background");
      return release;
    });
    const queuedInteractive = acquireTurnSlot({ class: "interactive" }).then((release) => {
      order.push("interactive");
      return release;
    });
    await tick();
    expect(order).toEqual([]);
    first();
    second();
    await tick();
    expect(order).toEqual(["interactive", "background"]);
    (await queuedBackground)();
    (await queuedInteractive)();
  });

  it("holds pause background but not interactive; clearing resumes the queue", async () => {
    configureTurnBudget({ budget: 4, reservedInteractive: 1 });
    setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
    let backgroundStarted = false;
    const background = acquireTurnSlot({ class: "background" }).then((release) => {
      backgroundStarted = true;
      return release;
    });
    await tick();
    expect(backgroundStarted).toBe(false);
    const snapshot = getTurnBudgetSnapshot();
    expect(snapshot.backgroundHeld).toBe(true);
    expect(snapshot.holds[0]?.reason).toContain("disk critical");
    // Interactive is never held.
    const interactive = await acquireTurnSlot({ class: "interactive" });
    interactive();
    setTurnBackgroundHold("disk-critical", null);
    await tick();
    expect(backgroundStarted).toBe(true);
    (await background)();
    expect(getTurnBudgetSnapshot().backgroundHeld).toBe(false);
  });

  it("holds pause background even with a null budget", async () => {
    configureTurnBudget({ budget: null });
    setTurnBackgroundHold("operator", "paused by the operator");
    let started = false;
    const pending = acquireTurnSlot({ class: "background" }).then((release) => {
      started = true;
      return release;
    });
    await tick();
    expect(started).toBe(false);
    setTurnBackgroundHold("operator", null);
    await tick();
    expect(started).toBe(true);
    (await pending)();
  });

  it("priority background jumps the queue and ignores holds, but never the caps", async () => {
    configureTurnBudget({ budget: 3, reservedInteractive: 1 });
    setTurnBackgroundHold("operator", "paused by the operator");
    const order: string[] = [];
    const normal = acquireTurnSlot({ class: "background", runId: "normal" }).then((release) => {
      order.push("normal");
      return release;
    });
    await tick();
    // Held: normal background waits, priority sails through.
    expect(order).toEqual([]);
    const urgent = await acquireTurnSlot({ class: "background", priority: true });
    expect(getTurnBudgetSnapshot().executing.background).toBe(1);
    // Background cap = 3 - 1 = 2: a second priority run takes the last
    // background slot, a third queues even though it is priority.
    const urgent2 = await acquireTurnSlot({ class: "background", priority: true });
    let urgent3Started = false;
    const urgent3 = acquireTurnSlot({ class: "background", priority: true }).then((release) => {
      urgent3Started = true;
      order.push("urgent3");
      return release;
    });
    await tick();
    expect(urgent3Started).toBe(false);
    urgent();
    await tick();
    // The freed slot goes to the queued PRIORITY waiter, not the older normal one.
    expect(urgent3Started).toBe(true);
    setTurnBackgroundHold("operator", null);
    urgent2();
    (await urgent3)();
    await tick();
    expect(order).toEqual(["urgent3", "normal"]);
    (await normal)();
  });

  it("widening the budget wakes queued turns", async () => {
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    const first = await acquireTurnSlot({ class: "background" });
    let secondStarted = false;
    const second = acquireTurnSlot({ class: "background" }).then((release) => {
      secondStarted = true;
      return release;
    });
    await tick();
    expect(secondStarted).toBe(false);
    configureTurnBudget({ budget: 2, reservedInteractive: 0 });
    await tick();
    expect(secondStarted).toBe(true);
    first();
    (await second)();
  });

  it("narrowing never evicts executing turns; the count converges on release", async () => {
    configureTurnBudget({ budget: 3, reservedInteractive: 0 });
    const releases = await Promise.all(Array.from({ length: 3 }, () => acquireTurnSlot({ class: "background" })));
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    expect(getTurnBudgetSnapshot().executing.total).toBe(3);
    let nextStarted = false;
    const next = acquireTurnSlot({ class: "background" }).then((release) => {
      nextStarted = true;
      return release;
    });
    releases[0]();
    releases[1]();
    await tick();
    // 1 still executing at budget 1: the queued turn keeps waiting.
    expect(nextStarted).toBe(false);
    releases[2]();
    await tick();
    expect(nextStarted).toBe(true);
    (await next)();
  });

  it("snapshot reports positions in dispatch order (interactive first)", async () => {
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    const holder = await acquireTurnSlot({ class: "interactive" });
    const bg = acquireTurnSlot({ class: "background", sessionKey: "agent:main:subagent:x" });
    const int = acquireTurnSlot({ class: "interactive", sessionKey: "agent:main:main" });
    await tick();
    const snapshot = getTurnBudgetSnapshot();
    expect(snapshot.waiting.map((w) => [w.class, w.position])).toEqual([
      ["interactive", 1],
      ["background", 2],
    ]);
    holder();
    (await int)();
    (await bg)();
  });

  it("release is idempotent", async () => {
    configureTurnBudget({ budget: 2, reservedInteractive: 0 });
    const release = await acquireTurnSlot({ class: "background" });
    release();
    release();
    expect(getTurnBudgetSnapshot().executing.total).toBe(0);
  });

  it("withTurnSlot releases on throw and passes through for exempt lanes", async () => {
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    const failing = withTurnSlot({ class: "background" }, async () => {
      throw new Error("boom");
    });
    await expect(failing()).rejects.toThrow("boom");
    expect(getTurnBudgetSnapshot().executing.total).toBe(0);
    const passthrough = async () => "ok";
    expect(withTurnSlot(null, passthrough)).toBe(passthrough);
  });
});

describe("a turn withdrawn while it waits for a slot", () => {
  const SESSION = "agent:test:waiting-chat";
  const operatorFirst = { budget: 1, reservedInteractive: 0, mode: "global", operatorFirst: true } as const;

  beforeEach(() => {
    resetTurnBudgetForTests();
  });
  afterEach(() => {
    resetTurnBudgetForTests();
  });

  it.each<[string, TurnSlotRequest]>([
    ["an operator's", { class: "interactive", operator: true }],
    ["an interactive", { class: "interactive" }],
    ["a priority background", { class: "background", priority: true }],
    ["a background", { class: "background" }],
  ])("%s waiter leaves nothing behind, and the next one gets the slot", async (_name, request) => {
    configureTurnBudget(operatorFirst);
    const release = await acquireTurnSlot({ class: "interactive" });
    const stop = new AbortController();
    const withdrawn = acquireTurnSlot({ ...request, sessionKey: SESSION }, stop.signal);
    // The same session's other waiter keeps its place and its count.
    const next = acquireTurnSlot({ ...request, sessionKey: SESSION, runId: "next" });

    stop.abort();
    expect(getTurnBudgetSnapshot().waiting.map((waiter) => waiter.runId)).toEqual(["next"]);
    expect(isSessionWaitingInTurnBudget(SESSION)).toBe(true);
    await expect(withdrawn).rejects.toBeInstanceOf(CommandLaneWithdrawnError);

    release();
    const releaseNext = await next;
    expect(isSessionWaitingInTurnBudget(SESSION)).toBe(false);
    setTurnBackgroundHold("operator", "paused by the operator");
    expect(getTurnHoldForSession(SESSION)).toBeUndefined();
    expect(getTurnBudgetSnapshot().executing.total).toBe(1);
    releaseNext();
    expect(getTurnBudgetSnapshot().executing.total).toBe(0);
  });

  it("is found where a limit change moved it, and after a runtime reset dropped it", async () => {
    configureTurnBudget(operatorFirst);
    await acquireTurnSlot({ class: "interactive" });
    const moved = new AbortController();
    const first = acquireTurnSlot({ class: "interactive", operator: true, sessionKey: SESSION }, moved.signal);
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    moved.abort();
    await expect(first).rejects.toBeInstanceOf(CommandLaneWithdrawnError);
    expect(getTurnBudgetSnapshot().waiting).toEqual([]);

    const dropped = new AbortController();
    const second = acquireTurnSlot({ class: "interactive", sessionKey: SESSION }, dropped.signal);
    resetTurnBudgetRuntime();
    await acquireTurnSlot({ class: "interactive" });
    const fresh = acquireTurnSlot({ class: "interactive", sessionKey: SESSION });
    dropped.abort();
    await expect(second).rejects.toBeInstanceOf(CommandLaneWithdrawnError);
    // The waiter that joined after the reset is still counted.
    expect(isSessionWaitingInTurnBudget(SESSION)).toBe(true);
    void fresh;
  });

  it("keeps a slot granted at the moment of the stop, for the caller to give back", async () => {
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    const release = await acquireTurnSlot({ class: "interactive" });
    const stop = new AbortController();
    const granted = acquireTurnSlot({ class: "interactive", sessionKey: SESSION }, stop.signal);
    release();
    stop.abort();

    const releaseGranted = await granted;
    expect(getTurnBudgetSnapshot().executing.total).toBe(1);
    releaseGranted();
    expect(getTurnBudgetSnapshot().executing.total).toBe(0);
  });

  it("never takes a slot once its signal has aborted", async () => {
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    await expect(acquireTurnSlot({ class: "interactive" }, AbortSignal.abort())).rejects.toBeInstanceOf(
      CommandLaneWithdrawnError,
    );
    expect(getTurnBudgetSnapshot().executing.total).toBe(0);
  });

  it("counts as dropped from the queue, never as started", async () => {
    queueMetrics.reset();
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    const release = await acquireTurnSlot({ class: "interactive" });
    const stop = new AbortController();
    let ran = false;
    const task = withTurnSlot(
      { class: "interactive", sessionKey: SESSION },
      async () => {
        ran = true;
      },
      () => stop.signal,
    )();
    stop.abort();
    await expect(task).rejects.toBeInstanceOf(CommandLaneWithdrawnError);
    release();
    await tick();

    expect(ran).toBe(false);
    expect(readQueueWindows()).toEqual([
      expect.objectContaining({ name: TURN_SLOT_INTERACTIVE_SERIES, depth: 0, enqueued: 1, started: 0, dropped: 1 }),
    ]);
  });
});

describe("resetTurnBudgetRuntime (#223 in-process restart)", () => {
  beforeEach(() => {
    resetTurnBudgetForTests();
  });

  it("clears phantom slots and waiters but keeps the budget and holds", async () => {
    configureTurnBudget({ budget: 2, reservedInteractive: 1 });
    setTurnBackgroundHold("operator", "paused by the operator");
    // Two interrupted turns whose finally never ran, plus one stale waiter.
    await acquireTurnSlot({ class: "interactive" });
    await acquireTurnSlot({ class: "interactive" });
    void acquireTurnSlot({ class: "interactive" });
    expect(getTurnBudgetSnapshot().executing.total).toBe(2);
    expect(getTurnBudgetSnapshot().waiting).toHaveLength(1);

    resetTurnBudgetRuntime();

    const snapshot = getTurnBudgetSnapshot();
    expect(snapshot.executing.total).toBe(0);
    expect(snapshot.waiting).toHaveLength(0);
    expect(snapshot.budget).toBe(2);
    expect(snapshot.holds.map((hold) => hold.key)).toEqual(["operator"]);

    // The recovered process schedules fresh turns at full capacity.
    const first = await acquireTurnSlot({ class: "interactive" });
    const second = await acquireTurnSlot({ class: "interactive" });
    expect(getTurnBudgetSnapshot().executing.total).toBe(2);
    first();
    second();
  });
});

describe("the one turn limit: the operator first", () => {
  beforeEach(() => {
    resetTurnBudgetForTests();
  });
  afterEach(() => {
    resetTurnBudgetForTests();
  });

  it("keeps two slots for operator messages and queues them ahead of every other waiter, in their own order", async () => {
    configureTurnBudget({
      budget: 4,
      reservedInteractive: 2,
      reservedOperator: 2,
      mode: "global",
      operatorFirst: true,
    });
    const agents = await Promise.all([
      acquireTurnSlot({ class: "interactive" }),
      acquireTurnSlot({ class: "interactive" }),
    ]);
    // The third agent turn waits: the last two slots are the operator's.
    let thirdStarted = false;
    const third = acquireTurnSlot({ class: "interactive", runId: "agent-3" }).then((release) => {
      thirdStarted = true;
      return release;
    });
    await tick();
    expect(thirdStarted).toBe(false);
    const ops = await Promise.all([
      acquireTurnSlot({ class: "interactive", operator: true }),
      acquireTurnSlot({ class: "interactive", operator: true }),
    ]);
    expect(getTurnBudgetSnapshot().executing.total).toBe(4);
    // Full: two more operator messages wait, in order, ahead of agent-3.
    const order: string[] = [];
    const op3 = acquireTurnSlot({ class: "interactive", operator: true, runId: "op-3" }).then((r) => {
      order.push("op-3");
      return r;
    });
    const op4 = acquireTurnSlot({ class: "background", operator: true, runId: "op-4" }).then((r) => {
      order.push("op-4");
      return r;
    });
    expect(getTurnBudgetSnapshot().waiting.map((w) => w.runId)).toEqual(["op-3", "op-4", "agent-3"]);
    agents[0]();
    await tick();
    agents[1]();
    await tick();
    expect(order).toEqual(["op-3", "op-4"]);
    expect(thirdStarted).toBe(false);
    for (const release of [...ops, await op3, await op4]) {
      release();
    }
    (await third)();
  });

  it('ignores the operator flag under "lanes": no reservation, no jump', async () => {
    configureTurnBudget({ budget: 2, reservedOperator: 2, mode: "lanes", operatorFirst: false });
    expect(getTurnBudgetSnapshot().reservedOperator).toBe(0);
    const held = await Promise.all([
      acquireTurnSlot({ class: "interactive" }),
      acquireTurnSlot({ class: "interactive" }),
    ]);
    void acquireTurnSlot({ class: "interactive", runId: "agent" });
    void acquireTurnSlot({ class: "interactive", operator: true, runId: "op" });
    expect(getTurnBudgetSnapshot().waiting.map((w) => w.runId)).toEqual(["agent", "op"]);
    for (const release of held) {
      release();
    }
  });

  it("reports per-session hold and waiting state in O(1) while a background turn is held for disk", async () => {
    configureTurnBudget({ budget: 4, reservedInteractive: 1 });
    const sessionKey = "agent:daedalus:subagent:a2a-roller";
    expect(getTurnHoldForSession(sessionKey)).toBeUndefined();
    expect(isSessionWaitingInTurnBudget(sessionKey)).toBe(false);

    setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
    // No turn waiting yet for this session -> not held.
    expect(getTurnHoldForSession(sessionKey)).toBeUndefined();

    const pending = acquireTurnSlot({ class: "background", sessionKey, lane: "subagent", runId: "run-held" });
    expect(isSessionWaitingInTurnBudget(sessionKey)).toBe(true);
    expect(getTurnHoldForSession(sessionKey)).toMatchObject({
      key: "disk-critical",
      pauseReason: "disk",
    });

    // Priority/interactive turns are never reported as held.
    const otherKey = "agent:main:main";
    const interactive = await acquireTurnSlot({ class: "interactive", sessionKey: otherKey });
    expect(getTurnHoldForSession(otherKey)).toBeUndefined();
    interactive();

    // Clearing the hold releases the waiter and clears both lookups.
    setTurnBackgroundHold("disk-critical", null);
    expect(getTurnHoldForSession(sessionKey)).toBeUndefined();
    expect(isSessionWaitingInTurnBudget(sessionKey)).toBe(false);
    (await pending)();
  });

  it("assigns monotonic episodeId per hold activation and emits onTurnHeld / onTurnHoldCleared", async () => {
    configureTurnBudget({ budget: 1, reservedInteractive: 0 });
    const heldEvents: TurnHeldEvent[] = [];
    const clearedEvents: TurnHoldClearedEvent[] = [];
    const unsubHeld = onTurnHeld((event) => heldEvents.push(event));
    const unsubCleared = onTurnHoldCleared((event) => clearedEvents.push(event));

    try {
      // Hold activates over an already-waiting background turn.
      const busy = await acquireTurnSlot({ class: "background", sessionKey: "agent:a:subagent:busy" });
      const waitingAlready = acquireTurnSlot({
        class: "background",
        sessionKey: "agent:daedalus:subagent:a2a-1",
        senderSessionKey: "agent:ops-manager:subagent:a2a-lead",
        lane: "subagent",
        runId: "run-pre",
      });
      setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
      expect(heldEvents).toHaveLength(1);
      expect(heldEvents[0]).toMatchObject({
        hold: { key: "disk-critical", episodeId: 1 },
        sessionKey: "agent:daedalus:subagent:a2a-1",
        senderSessionKey: "agent:ops-manager:subagent:a2a-lead",
        runId: "run-pre",
      });

      // Another turn arriving while held also emits onTurnHeld with the same episodeId.
      const arriving = acquireTurnSlot({
        class: "background",
        sessionKey: "agent:daedalus:subagent:a2a-2",
        senderSessionKey: "agent:arc-manager:subagent:a2a-lead",
        lane: "subagent",
        runId: "run-post",
      });
      expect(heldEvents).toHaveLength(2);
      expect(heldEvents[1]).toMatchObject({
        hold: { key: "disk-critical", episodeId: 1 },
        sessionKey: "agent:daedalus:subagent:a2a-2",
        senderSessionKey: "agent:arc-manager:subagent:a2a-lead",
        runId: "run-post",
      });

      // Clearing emits onTurnHoldCleared and lets turns run once slots free.
      setTurnBackgroundHold("disk-critical", null);
      expect(clearedEvents).toHaveLength(1);
      expect(clearedEvents[0]?.hold).toMatchObject({ key: "disk-critical", episodeId: 1 });
      busy();
      (await waitingAlready)();
      (await arriving)();

      // Re-entering starts episodeId 2.
      setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
      const secondEp = acquireTurnSlot({
        class: "background",
        sessionKey: "agent:daedalus:subagent:a2a-3",
        runId: "run-ep2",
      });
      expect(heldEvents[2]?.hold.episodeId).toBe(2);
      setTurnBackgroundHold("disk-critical", null);
      (await secondEp)();
    } finally {
      unsubHeld();
      unsubCleared();
    }
  });
});
