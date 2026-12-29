import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { resolveGlobalLane, resolveSessionLane, turnClassForRun } from "../agents/pi-embedded-runner/lanes.js";
import { STARTING_MESSAGES, type StartingMessage } from "../agents/pi-embedded-runner/operator-run.fixture.js";
import { isOperatorRun } from "../agents/pi-embedded-runner/operator-run.js";
import { TURN_LIMIT_MODES } from "../config/turn-limit-mode.js";
import { applyGatewayLaneConcurrency } from "../gateway/server-lanes.js";
import { enqueueCommandInLane, resetAllLanes, setCommandLaneConcurrency } from "./command-queue.js";
import { CommandLane } from "./lanes.js";
import {
  getTurnBudgetSnapshot,
  isTurnLimitOperatorFirst,
  resetTurnBudgetForTests,
  withTurnSlot,
} from "./turn-budget.js";

/**
 * The 24 Nov 2026 burst, in process: twenty manager chats busy at once, a
 * limit of twelve, and the operator writing to several chats.
 *
 * WHAT IS REAL: the command queue, the turn budget, the widths and budget the
 * gateway applies (`applyGatewayLaneConcurrency`) and the runner's own lane
 * and class resolution. `turn` does what `runEmbeddedPiAgent` does with a run
 * (pi-embedded-runner/run.ts, at "const result = await enqueueSession("): the
 * chat's own lane, then the global lane, then a turn slot of that lane's
 * class, with the operator flag on both the chat lane and the slot when the
 * one limit is on. Each turn body waits until the test ends it.
 *
 * Under "lanes" (the older behaviour, what mai ran that morning) the
 * operator's message waits behind the managers' turns in `main`, first in,
 * first out: that arm is the red case. Under the one limit the lanes no
 * longer bind and the limit's queue decides; a request marked operator goes
 * ahead of every waiting manager. The runner marks the operator's own
 * messages with `isOperatorRun` (#224b); the last cases mark them that way,
 * from the message that starts each run, and the others by hand.
 */

let started: string[];
let enders: Map<string, () => void>;
let done: Promise<unknown>[];

function turn(
  chat: string,
  id: string,
  opts: { operator?: boolean; lane?: string; message?: StartingMessage } = {},
): void {
  // Marked by hand, or as the runner marks it from the message that starts the run.
  const marked = opts.message ? isOperatorRun(opts.message.run, opts.message.turn) : opts.operator === true;
  const operator = marked && isTurnLimitOperatorFirst();
  const globalLane = resolveGlobalLane(opts.lane);
  const turnClass = turnClassForRun(opts.lane, globalLane);
  const body = () =>
    new Promise<void>((resolve) => {
      started.push(id);
      enders.set(id, resolve);
    });
  done.push(
    enqueueCommandInLane(
      resolveSessionLane(chat),
      () =>
        enqueueCommandInLane(
          globalLane,
          withTurnSlot(
            turnClass ? { class: turnClass, lane: globalLane, sessionKey: chat, runId: id, operator } : null,
            body,
          ),
        ),
      operator ? { operator: true } : undefined,
    ),
  );
}

const WAIT_MS = scaleTestTimeout(5_000);

/**
 * Flush microtasks, immediates and a zero-delay timer: once a lane's drain
 * spends >= PUMP_YIELD_BUDGET_MS (50 ms) under shard load, `repump` yields via
 * `setTimeout(..., 0)`, which `setImmediate` alone outruns.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function waitForStartedCount(expected: number): Promise<void> {
  await vi.waitFor(() => expect(started).toHaveLength(expected), { timeout: WAIT_MS, interval: 5 });
}

async function end(id: string, opts?: { expectStarted?: number }): Promise<void> {
  const ender = enders.get(id);
  if (!ender) {
    throw new Error(`${id} is not running`);
  }
  enders.delete(id);
  ender();
  if (opts?.expectStarted !== undefined) {
    await waitForStartedCount(opts.expectStarted);
  } else {
    await settle();
  }
}

const MANAGERS = 20;
const manager = (i: number) => `agent:manager-${i}:main`;

async function burst(expectedStarted: number): Promise<void> {
  for (let i = 0; i < MANAGERS; i += 1) {
    turn(manager(i), `m${i}`);
  }
  // A second turn queued in a busy manager's own chat.
  turn(manager(0), "m0-second");
  await waitForStartedCount(expectedStarted);
}

beforeEach(() => {
  resetAllLanes();
  resetTurnBudgetForTests();
  started = [];
  enders = new Map();
  done = [];
});

afterEach(async () => {
  // End everything still running, then whatever that lets start.
  for (let guard = 0; guard < 100 && enders.size > 0; guard += 1) {
    for (const id of enders.keys()) {
      await end(id);
    }
  }
  await Promise.all(done);
  resetTurnBudgetForTests();
  for (const lane of [CommandLane.Main, CommandLane.Subagent]) {
    setCommandLaneConcurrency(lane, 1);
  }
});

describe("20 managers at width 12, the operator writing to several chats", () => {
  it('RED under "lanes" (the older behaviour): the operator waits behind the managers, first in, first out', async () => {
    // mai that morning, at the width it was raised to: twelve wide, and a
    // budget far above it so the lane is the only bound, as on mai.
    applyGatewayLaneConcurrency({
      agents: { defaults: { turnLimitMode: "lanes", maxConcurrent: 12, maxConcurrentTurns: 64 } },
    });
    await burst(12);
    expect(started).toHaveLength(12);

    turn("agent:main:main", "op-main", { operator: true });
    await settle();
    expect(started, "the operator's turn waits: the lane is full").not.toContain("op-main");

    // A manager ends: the next MANAGER in line takes the slot, not the operator.
    await end("m5", { expectStarted: 13 });
    expect(started.at(-1)).toBe("m12");
    expect(started).not.toContain("op-main");
  });

  it("makes the limit the only gate under the one limit, and runs requests marked operator ahead of every waiting manager, in their own order", async () => {
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 12 } } });
    expect(getTurnBudgetSnapshot()).toMatchObject({ mode: "global", budget: 12, reservedOperator: 0 });
    await burst(12);
    // Twelve managers run, eight wait for a slot: the limit, not a lane, decides.
    expect(started).toHaveLength(12);
    await vi.waitFor(() => expect(getTurnBudgetSnapshot().waiting).toHaveLength(8), { timeout: WAIT_MS, interval: 5 });

    // Two requests marked operator: they wait first in line, in their own
    // order, ahead of the eight managers.
    turn("agent:main:main", "op-main", { operator: true });
    turn("agent:arc-manager:main", "op-arc", { operator: true });
    await vi.waitFor(
      () =>
        expect(
          getTurnBudgetSnapshot()
            .waiting.slice(0, 2)
            .map((w) => w.runId),
        ).toEqual(["op-main", "op-arc"]),
      { timeout: WAIT_MS, interval: 5 },
    );
    await end("m5", { expectStarted: 13 });
    expect(started.at(-1)).toBe("op-main");
    await end("m6", { expectStarted: 14 });
    expect(started.at(-1)).toBe("op-arc");
    expect(started).not.toContain("m12");

    // One into a busy manager chat with a manager's turn queued behind it:
    // the chat's own lane runs it before that queued turn.
    turn(manager(0), "op-m0", { operator: true });
    await settle();
    await end("m0", { expectStarted: 15 });
    // The freed slot goes to m12, the next waiting for a slot; then m0's lane
    // runs the operator's turn, not m0-second, and it waits first in line.
    expect(started.at(-1)).toBe("m12");
    expect(started).not.toContain("m0-second");
    await vi.waitFor(
      () => expect(getTurnBudgetSnapshot().waiting[0]).toMatchObject({ runId: "op-m0", operator: true }),
      { timeout: WAIT_MS, interval: 5 },
    );
    await end("m7", { expectStarted: 16 });
    expect(started.at(-1)).toBe("op-m0");
    await end("m8", { expectStarted: 17 });
    expect(started.at(-1)).toBe("m13");
  });

  it("runs the operator's messages in a busy chat first, in their own order, and everyone else's in theirs (#224b)", async () => {
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 12 } } });
    const { operator, teammate, contact } = STARTING_MESSAGES;
    const chat = "agent:main:main";
    turn(chat, "running");
    await waitForStartedCount(1);
    turn(chat, "agent-1", { message: teammate });
    turn(chat, "contact-1", { message: contact });
    turn(chat, "op-1", { message: operator });
    turn(chat, "agent-2", { message: teammate });
    turn(chat, "op-2", { message: operator });
    await settle();
    expect(started).toEqual(["running"]);
    for (const [index, id] of ["running", "op-1", "op-2", "agent-1", "contact-1"].entries()) {
      await end(id, { expectStarted: index + 2 });
    }
    expect(started).toEqual(["running", "op-1", "op-2", "agent-1", "contact-1", "agent-2"]);
  });

  it("puts the operator's message first in a full limit's queue, and never a contact's or a teammate's (#224b)", async () => {
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 12 } } });
    await burst(12);
    const { operator, teammate, contact } = STARTING_MESSAGES;
    turn("agent:arc-manager:main", "teammate-1", { message: teammate });
    turn("agent:main:whatsapp:direct:contact", "contact-1", { message: contact });
    turn("agent:main:main", "op-1", { message: operator });
    await vi.waitFor(() => expect(getTurnBudgetSnapshot().waiting).toHaveLength(11), { timeout: WAIT_MS, interval: 5 });
    const waiting = getTurnBudgetSnapshot().waiting.map((w) => w.runId);
    expect(waiting[0]).toBe("op-1");
    // The rest keep their order, behind the managers already waiting.
    expect(waiting.slice(-2)).toEqual(["teammate-1", "contact-1"]);
  });

  it("never deadlocks a parent waiting on its child at a FULL limit: the child's nested turn takes no slot", async () => {
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 4 } } });
    // Every slot is held.
    turn("agent:a:main", "a");
    turn("agent:b:main", "b");
    turn("agent:op1:main", "op1", { operator: true });
    turn("agent:op2:main", "op2", { operator: true });
    await waitForStartedCount(4);
    expect(getTurnBudgetSnapshot().executing.total).toBe(4);

    // A running turn calls another agent and waits for it (agents/tools/agent-step.ts:
    // the nested lane). Counting the child would wait forever on the parent's own slot.
    let childRan = false;
    const child = enqueueCommandInLane(
      resolveGlobalLane(CommandLane.Nested),
      withTurnSlot(
        (() => {
          const cls = turnClassForRun(CommandLane.Nested, CommandLane.Nested);
          return cls ? { class: cls } : null;
        })(),
        async () => {
          childRan = true;
        },
      ),
    );
    await vi.waitFor(() => expect(childRan).toBe(true), { timeout: WAIT_MS });
    await child;
  });

  it("applies a changed limit on a hot reload, without a restart", async () => {
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 6 } } });
    await burst(6);
    expect(started).toHaveLength(6);
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 12 } } });
    await waitForStartedCount(12);
    expect(started).toHaveLength(12);
    // And the off switch, by config alone: "lanes" puts the main lane's width back. A narrower lane
    // never evicts what already entered it, so the turns that were waiting for
    // a slot all start under the older, larger budget: switching off under
    // load lets the queue run (the undo plan says so).
    applyGatewayLaneConcurrency({
      agents: { defaults: { turnLimitMode: "lanes", maxConcurrent: 12, maxConcurrentTurns: 64 } },
    });
    await waitForStartedCount(MANAGERS);
    expect(getTurnBudgetSnapshot()).toMatchObject({ mode: "lanes", reservedOperator: 0 });
    expect(started).toHaveLength(MANAGERS);
    // A turn that comes after it waits in the main lane again, twelve wide.
    turn("agent:late:main", "late");
    await settle();
    expect(started).not.toContain("late");
  });
});

describe("the isolation lanes keep their widths under both modes", () => {
  it.each(TURN_LIMIT_MODES)(
    "under %s: cron 1, engram 8, a2a-open 4, nested 1, a chat's own lane 1",
    async (turnLimitMode) => {
      applyGatewayLaneConcurrency({ agents: { defaults: { turnLimitMode, maxConcurrentTurns: 64 } } });
      const widthOf = async (lane: string): Promise<number> => {
        let count = 0;
        let open!: () => void;
        const gate = new Promise<void>((resolve) => {
          open = resolve;
        });
        const tasks = Array.from({ length: 12 }, () =>
          enqueueCommandInLane(lane, async () => {
            count += 1;
            await gate;
          }),
        );
        const counted = count;
        open();
        await Promise.all(tasks);
        return counted;
      };
      expect(await widthOf(CommandLane.Cron)).toBe(1);
      expect(await widthOf(CommandLane.Engram)).toBe(8);
      expect(await widthOf(CommandLane.Open)).toBe(4);
      expect(await widthOf(CommandLane.Nested)).toBe(1);
      expect(await widthOf(resolveSessionLane("agent:main:main"))).toBe(1);
    },
  );
});
