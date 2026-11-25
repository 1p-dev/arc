import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueCommandInLane, getQueueSize } from "../process/command-queue.js";
import type { TeamChatRecord } from "../sessions/team-chat.js";
import { resolveSessionLane } from "./pi-embedded-runner/lanes.js";
import {
  __testing,
  clearActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
  setActiveEmbeddedRun,
} from "./pi-embedded-runner/runs.js";
import { __testingArmedSteers } from "./steering-armed.js";
import { __testingPendingSteers } from "./steering-pending.js";
import { MID_TURN_CUSTOM_TYPE, steerIntoActiveRun } from "./steering.js";

/**
 * OPERATOR RULING 2026-09-06: a teammate's reply reaches a busy receiver on its
 * CURRENT turn, not after it goes idle.
 *
 * The 0.3.196 shakedown's six late arrivals all have the same shape in
 * `runfull.log`: a reply becomes a `prepare` within a second of the previous
 * `run end` and then waits out the session lane. `steerIntoActiveRun` refuses
 * between two back-to-back turns, and `runEmbeddedPiAgent` puts the fallback
 * turn on `session:<sessionKey>` (concurrency 1) behind everything queued
 * there.
 *
 * These cases drive the real run registry and the real session lane. The three
 * behaviours that must NOT change are pinned alongside the new one: a streaming
 * run still takes the steer immediately, an idle session is still refused so
 * its caller starts a turn at once, and an origin mismatch is still a refusal.
 */

const SESSION_ID = "session-next-run";
const SESSION_KEY = "agent:general:subagent:next-run";
const MARKER = '[Team chat: message from agent "main", not the operator]';

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:dashboard:parent",
  toAgentId: "general",
  toSessionKey: SESSION_KEY,
  deliveryMode: "wake",
  direction: "incoming",
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Collected = { turn: string; content: string };

/** A run handle that records what pi's steering queue was given. */
function createRun(turn: string, collected: Collected[]) {
  let streaming = false;
  const handle: EmbeddedPiQueueHandle = {
    queueMessage: async () => {},
    steerCustom: (message) => {
      collected.push({ turn, content: message.content });
      return { ...message };
    },
    steerMessage: (message) => message,
    isStreaming: () => streaming,
    isCompacting: () => false,
    abort: () => {},
  };
  return {
    handle,
    start(): void {
      setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "general");
    },
    stream(): void {
      streaming = true;
    },
    end(): void {
      streaming = false;
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    },
  };
}

function steerReply(text: string, hooks: { onArmed?: () => void; onExpired?: () => void } = {}): boolean {
  return steerIntoActiveRun(SESSION_ID, text, {
    source: "inter_session",
    steerId: `steer-${text}`,
    // The reply of an inside agent, stamped with its turn's origin as the team chat stamps it (`team-chat/runtime.ts`).
    inputProvenance: { kind: "inter_session", sourceSessionKey: incoming.fromSessionKey, origin: "operator" },
    teamChat: incoming,
    displayText: text,
    nextRun: {
      sessionKey: SESSION_KEY,
      ...(hooks.onArmed ? { onArmed: hooks.onArmed } : {}),
      ...(hooks.onExpired ? { onExpired: hooks.onExpired } : {}),
    },
  });
}

afterEach(async () => {
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  // The lane is a process singleton; let anything still queued finish.
  const lane = resolveSessionLane(SESSION_KEY);
  while (getQueueSize(lane) > 0) {
    await sleep(5);
  }
});

describe("teammate reply delivery into a busy receiver", () => {
  it("still steers straight into a streaming run and arms nothing", () => {
    const collected: Collected[] = [];
    const run = createRun("streaming", collected);
    run.start();
    run.stream();

    const onArmed = vi.fn();
    expect(steerReply("hello", { onArmed })).toBe(true);
    expect(onArmed).not.toHaveBeenCalled();
    expect(__testingArmedSteers.size()).toBe(0);
    expect(collected).toHaveLength(1);
    expect(collected[0]?.content).toContain(MARKER);
    run.end();
  });

  it("still refuses on an idle session, so the caller starts its own turn at once", () => {
    const onArmed = vi.fn();
    const onExpired = vi.fn();
    // No run, and nothing on the lane: there is no next turn to ride.
    expect(steerReply("hello", { onArmed, onExpired })).toBe(false);
    expect(onArmed).not.toHaveBeenCalled();
    expect(onExpired).not.toHaveBeenCalled();
    expect(__testingArmedSteers.size()).toBe(0);
  });

  it("arms between two back-to-back turns and enters the very next run", async () => {
    const collected: Collected[] = [];
    const onArmed = vi.fn();
    const armedDuringTurnOne = { value: false };

    const lane = resolveSessionLane(SESSION_KEY);
    const turnOne = enqueueCommandInLane(lane, async () => {
      const run = createRun("turn-1", collected);
      run.start();
      run.stream();
      await sleep(30);
      run.end();
      // Between the turns: no run, but turn two is queued behind this task.
      armedDuringTurnOne.value = steerReply("verdict", { onArmed });
    });
    const turnTwo = enqueueCommandInLane(lane, async () => {
      const run = createRun("turn-2", collected);
      run.start();
      await sleep(30); // warming up: still not steerable
      run.stream();
      await sleep(200); // the sweep window
      run.end();
    });
    const turnThree = enqueueCommandInLane(lane, async () => {
      const run = createRun("turn-3", collected);
      run.start();
      run.stream();
      await sleep(30);
      run.end();
    });

    await Promise.all([turnOne, turnTwo, turnThree]);

    expect(armedDuringTurnOne.value).toBe(true);
    expect(onArmed).toHaveBeenCalledTimes(1);
    // The reply rides turn TWO, not a fourth turn queued behind turn three.
    expect(collected).toEqual([{ turn: "turn-2", content: expect.stringContaining("verdict") }]);
    expect(collected[0]?.content).toContain(MARKER);
    expect(__testingArmedSteers.size()).toBe(0);
  });

  it("delivers an armed steer exactly once even though the sweeper re-offers it", async () => {
    const collected: Collected[] = [];
    const lane = resolveSessionLane(SESSION_KEY);
    const turnOne = enqueueCommandInLane(lane, async () => {
      // Busy lane, no run at all: the arming window.
      expect(steerReply("once")).toBe(true);
      await sleep(150);
    });
    const turnTwo = enqueueCommandInLane(lane, async () => {
      const run = createRun("turn-2", collected);
      run.start();
      run.stream();
      await sleep(200);
      run.end();
    });
    await Promise.all([turnOne, turnTwo]);

    expect(collected.filter((row) => row.content.includes("once"))).toHaveLength(1);
  });

  it("expires when the lane empties without a run, and the caller falls back to a turn", async () => {
    const onExpired = vi.fn();
    const lane = resolveSessionLane(SESSION_KEY);
    // A lane task that is not a turn: nothing will ever be steerable.
    const task = enqueueCommandInLane(lane, async () => {
      expect(steerReply("stranded", { onExpired })).toBe(true);
      await sleep(20);
    });
    await task;
    // Sweeps until the lane is seen quiet.
    for (let i = 0; i < 40 && onExpired.mock.calls.length === 0; i += 1) {
      await sleep(10);
    }
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(__testingArmedSteers.size()).toBe(0);
  });

  it("does not arm an origin mismatch, which is an authority refusal and not a timing one", async () => {
    const collected: Collected[] = [];
    const run = createRun("other-origin", collected);
    run.start();
    run.stream();
    const lane = resolveSessionLane(SESSION_KEY);
    const task = enqueueCommandInLane(lane, async () => {
      const onArmed = vi.fn();
      const accepted = steerIntoActiveRun(SESSION_ID, "not yours", {
        source: "inter_session",
        steerId: "steer-mismatch",
        teamChat: incoming,
        origin: { provider: "telegram", accountId: "acct", to: "chat", threadId: "1" },
        nextRun: { sessionKey: SESSION_KEY, onArmed },
      });
      expect(accepted).toBe(false);
      expect(onArmed).not.toHaveBeenCalled();
      expect(__testingArmedSteers.size()).toBe(0);
      await sleep(5);
    });
    await task;
    run.end();
    expect(collected).toHaveLength(0);
  });

  it("keeps the mid-turn record shape when it arrives through the armed path", async () => {
    const records: Array<{ customType: string; content: string; details?: Record<string, unknown> }> = [];
    const lane = resolveSessionLane(SESSION_KEY);
    const turnOne = enqueueCommandInLane(lane, async () => {
      expect(steerReply("shaped")).toBe(true);
      await sleep(120);
    });
    const turnTwo = enqueueCommandInLane(lane, async () => {
      let streaming = false;
      const handle: EmbeddedPiQueueHandle = {
        queueMessage: async () => {},
        steerCustom: (message) => {
          records.push(message);
          return { ...message };
        },
        steerMessage: (message) => message,
        isStreaming: () => streaming,
        isCompacting: () => false,
        abort: () => {},
      };
      setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "general");
      streaming = true;
      await sleep(200);
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    });
    await Promise.all([turnOne, turnTwo]);

    expect(records).toHaveLength(1);
    expect(records[0]?.customType).toBe(MID_TURN_CUSTOM_TYPE);
    expect(records[0]?.content).toContain(MARKER);
    expect(records[0]?.details).toMatchObject({ source: "inter_session", displayText: "shaped" });
  });
});
