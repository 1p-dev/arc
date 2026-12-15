import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import {
  __testingPendingSteers,
  notifyMidTurnSteerDrained,
  registerPendingMidTurnSteer,
} from "../../steering-pending.js";
import { installStaleLockGrantDrainGuard } from "./drop-stale-lock-grants.js";
import { installAgentReplyTimeContext } from "./reply-time-context.js";

function makeLockGrantMessage(claimId: string, text = 'You now hold the exclusive lock "test-runner".'): AgentMessage {
  return buildSystemEntryMessage({
    type: "lock",
    text,
    idempotencyKey: `lock:${claimId}:granted`,
    data: {
      source: "lock",
      event: "granted",
      resource: "test-runner",
      claimId,
      kind: "exclusive",
    },
  });
}

function makeFakeAgent() {
  const queue: AgentMessage[] = [];
  const listeners = new Set<(event: { type: string; toolResults?: unknown[] }) => void>();
  const steeringQueue = {
    messages: queue,
    drain: () => queue.splice(0, queue.length),
  };
  const followUpQueue = {
    drain: () => [] as AgentMessage[],
  };
  const agent = {
    state: { messages: [] as AgentMessage[] },
    steeringQueue,
    followUpQueue,
    subscribe: (listener: (event: { type: string; toolResults?: unknown[] }) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { agent, queue, steeringQueue };
}

beforeEach(() => {
  __testingPendingSteers.reset();
});

afterEach(() => {
  __testingPendingSteers.reset();
});

describe("installStaleLockGrantDrainGuard", () => {
  it("drops a stale grant between two other steers, settles its pending steer, and keeps order", () => {
    const { agent, queue, steeringQueue } = makeFakeAgent();
    const remove = installStaleLockGrantDrainGuard(agent, {
      isLockClaimHeld: (claimId) => claimId !== "claim-stale",
      now: () => 10_000,
    });

    const steerA = { role: "user", content: "first steer", timestamp: 1 } as unknown as AgentMessage;
    const staleGrant = makeLockGrantMessage("claim-stale");
    const steerB = { role: "user", content: "second steer", timestamp: 3 } as unknown as AgentMessage;

    const aDrained = vi.fn();
    const staleDropped = vi.fn();
    const staleDrained = vi.fn();
    const bDrained = vi.fn();

    registerPendingMidTurnSteer({ steerId: "s-a", sessionId: "sess-1", ref: steerA, onDrained: aDrained });
    registerPendingMidTurnSteer({
      steerId: "s-stale",
      sessionId: "sess-1",
      ref: staleGrant,
      onDrained: staleDrained,
      onDropped: staleDropped,
    });
    registerPendingMidTurnSteer({ steerId: "s-b", sessionId: "sess-1", ref: steerB, onDrained: bDrained });

    queue.push(steerA, staleGrant, steerB);
    const drained = steeringQueue.drain();

    // Order preserved, surrounding steers untouched, stale grant stripped.
    expect(drained).toEqual([steerA, steerB]);
    expect(staleDropped).toHaveBeenCalledTimes(1);
    expect(staleDrained).not.toHaveBeenCalled();
    expect(__testingPendingSteers.size()).toBe(2);

    // Surrounding steers still settle normally when pi emits their message_start.
    expect(notifyMidTurnSteerDrained(steerA)).toBe(true);
    expect(notifyMidTurnSteerDrained(steerB)).toBe(true);
    expect(aDrained).toHaveBeenCalledTimes(1);
    expect(bDrained).toHaveBeenCalledTimes(1);
    expect(__testingPendingSteers.size()).toBe(0);

    remove();
  });

  it("keeps live lock grants in place alongside other steers", () => {
    const { agent, queue, steeringQueue } = makeFakeAgent();
    const remove = installStaleLockGrantDrainGuard(agent, {
      isLockClaimHeld: () => true,
      now: () => 10_000,
    });

    const steerA = { role: "user", content: "first", timestamp: 1 } as unknown as AgentMessage;
    const liveGrant = makeLockGrantMessage("claim-live");
    const steerB = { role: "user", content: "second", timestamp: 3 } as unknown as AgentMessage;

    queue.push(steerA, liveGrant, steerB);
    expect(steeringQueue.drain()).toEqual([steerA, liveGrant, steerB]);

    remove();
  });

  it("when composed before reply-time-context, dropping the sole stale grant yields an empty drain", () => {
    const { agent, queue, steeringQueue } = makeFakeAgent();
    const originalDrain = steeringQueue.drain;
    const removeGuard = installStaleLockGrantDrainGuard(agent, {
      isLockClaimHeld: () => false,
      now: () => 10_000,
    });
    const removeReplyTime = installAgentReplyTimeContext({
      agent: agent as unknown as Parameters<typeof installAgentReplyTimeContext>[0]["agent"],
      now: () => 10_000,
    });

    const staleGrant = makeLockGrantMessage("claim-expired");
    const onDropped = vi.fn();
    registerPendingMidTurnSteer({ steerId: "s-only", sessionId: "sess-1", ref: staleGrant, onDropped });
    queue.push(staleGrant);

    // steeringPollPrecedesReply is false and the sole steer was dropped -> empty drain,
    // so reply-time-context appends no spurious timestamp message.
    expect(steeringQueue.drain()).toEqual([]);
    expect(onDropped).toHaveBeenCalledTimes(1);

    // LIFO cleanup restores the exact original drain function.
    removeReplyTime();
    removeGuard();
    expect(steeringQueue.drain).toBe(originalDrain);
  });

  it("fails closed and settles via onLost without stalling surrounding steers if the claim check throws", () => {
    const { agent, queue, steeringQueue } = makeFakeAgent();
    const remove = installStaleLockGrantDrainGuard(agent, {
      isLockClaimHeld: () => {
        throw new Error("sqlite busy");
      },
      now: () => 10_000,
    });

    const steerA = { role: "user", content: "before", timestamp: 1 } as unknown as AgentMessage;
    const grant = makeLockGrantMessage("claim-err");
    const steerB = { role: "user", content: "after", timestamp: 3 } as unknown as AgentMessage;
    const onDropped = vi.fn();
    const onLost = vi.fn();
    registerPendingMidTurnSteer({
      steerId: "s-err",
      sessionId: "sess-1",
      ref: grant,
      onDropped,
      onLost,
    });

    queue.push(steerA, grant, steerB);
    expect(steeringQueue.drain()).toEqual([steerA, steerB]);
    expect(onDropped).not.toHaveBeenCalled();
    expect(onLost).toHaveBeenCalledWith("ended");
    expect(__testingPendingSteers.size()).toBe(0);

    remove();
  });
});
