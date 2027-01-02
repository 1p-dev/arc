import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueCommandInLane, getQueueSize, isLaneHeld, resetAllLanes } from "./command-queue.js";
import { holdLaneForTurn, LANE_HOLD_IDLE_MS } from "./lane-hold.js";

const LANE = "session:agent:main:aa:chat";

/** Where another sender's message comes from: not from inside the turn that holds the lane. */
const outsideTheTurn = AsyncLocalStorage.snapshot();

let ran: string[] = [];
const task = (name: string, claimsLane = false) =>
  enqueueCommandInLane(
    LANE,
    async () => {
      ran.push(name);
    },
    { claimsLane },
  );

beforeEach(() => {
  resetAllLanes();
  ran = [];
});

afterEach(() => {
  vi.useRealTimers();
  resetAllLanes();
});

/** A turn's first attempt, with another message sent while it runs. Returns that message's own end. */
async function firstAttemptWithMessageBehind(): Promise<{ message: Promise<void> }> {
  let finish = () => {};
  const attempt = enqueueCommandInLane(
    LANE,
    async () => {
      ran.push("turn: first model");
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    { claimsLane: true },
  );
  const message = outsideTheTurn(() => task("message"));
  finish();
  await attempt;
  return { message };
}

describe("a session lane kept for one turn", () => {
  it("runs the turn's next attempt before a message that was already waiting", async () => {
    const sent: Promise<void>[] = [];
    await holdLaneForTurn(async () => {
      sent.push((await firstAttemptWithMessageBehind()).message);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ran).toEqual(["turn: first model"]);
      // What the turn does between two attempts runs too.
      await task("turn: compaction");
      await task("turn: next model", true);
    });
    await Promise.all(sent);
    expect(ran).toEqual(["turn: first model", "turn: compaction", "turn: next model", "message"]);
  });

  it("lets waiting messages go on when the turn fails", async () => {
    const sent: Promise<void>[] = [];
    await expect(
      holdLaneForTurn(async () => {
        sent.push((await firstAttemptWithMessageBehind()).message);
        throw new Error("no model could serve");
      }),
    ).rejects.toThrow("no model could serve");
    await Promise.all(sent);
    expect(ran).toEqual(["turn: first model", "message"]);
  });

  it("goes on without a turn that never comes back", async () => {
    vi.useFakeTimers();
    let release = () => {};
    const turn = holdLaneForTurn(async () => {
      await task("turn: first model", true);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await vi.advanceTimersByTimeAsync(1);
    const message = task("message");
    await vi.advanceTimersByTimeAsync(LANE_HOLD_IDLE_MS - 100);
    expect(ran).toEqual(["turn: first model"]);
    await vi.advanceTimersByTimeAsync(200);
    await message;
    expect(ran).toEqual(["turn: first model", "message"]);
    release();
    await turn;
  });

  it("control: without a hold, a waiting message runs between two attempts", async () => {
    const { message } = await firstAttemptWithMessageBehind();
    await task("turn: next model", true);
    await message;
    expect(ran).toEqual(["turn: first model", "message", "turn: next model"]);
  });

  it("reports isLaneHeld true between two attempts while getQueueSize is zero, and false once the hold ends", async () => {
    expect(isLaneHeld(LANE)).toBe(false);
    await holdLaneForTurn(async () => {
      await task("turn: first model", true);
      expect(getQueueSize(LANE)).toBe(0);
      expect(isLaneHeld(LANE)).toBe(true);
    });
    expect(isLaneHeld(LANE)).toBe(false);
  });
});
