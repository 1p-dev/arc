import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmbeddedRunQueueHandle } from "../../agents/pi-embedded-runner/run/queue-handle.js";
import { __testing as runRegistry, setActiveEmbeddedRun } from "../../agents/pi-embedded-runner/runs.js";
import { __testingPendingSteers, notifyMidTurnSteerDrained } from "../../agents/steering-pending.js";
import { steerIntoActiveRun } from "../../agents/steering.js";
import {
  clearFollowupQueue,
  enqueueFollowupRun,
  isQueuedFollowupCancelledError,
  type FollowupRun,
} from "../../auto-reply/reply/queue.js";
import { withdrawChatSendMessage } from "./chat-withdraw.js";
import { createActiveRun, createChatAbortContext } from "./chat.abort.test-helpers.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * The person's Remove on a webchat message `chat.send` handed to the running
 * turn (#20), through the gateway's withdrawal: whichever queue holds the
 * message, it comes out under that queue's own claim, or the answer says why
 * it cannot.
 */

const SESSION_ID = "session-main";
const QUEUE_KEY = "agent:main:main";
const OWNER = { connId: "conn-owner", deviceId: "dev-owner", isAdmin: false };

/** A running turn as the attempt registers it, over a stand-in for pi's agent and its steering queue. */
function startRun() {
  const queue = { messages: [] as unknown[] };
  const session = {
    isStreaming: true,
    agent: {
      steeringQueue: queue,
      steer: (message: unknown) => {
        queue.messages.push(message);
      },
      state: { isStreaming: true, messages: [] as unknown[] },
    },
  };
  const handle = createEmbeddedRunQueueHandle({
    session: session as unknown as AgentSession,
    isCompacting: () => false,
    abort: () => {},
    origin: { provider: "webchat" },
    runAbortSignal: new AbortController().signal,
  });
  setActiveEmbeddedRun(SESSION_ID, handle, QUEUE_KEY, "main");
  return {
    queue,
    /** pi's drain at the seam: it takes every queued message, then hands each to the run. */
    drain: () => {
      const drained = queue.messages.splice(0);
      session.agent.state.messages.push(...drained);
      return drained;
    },
  };
}

function steerMessage(runId: string, settled: string[]) {
  return steerIntoActiveRun(SESSION_ID, runId, {
    source: "user",
    steerId: runId,
    displayText: runId,
    origin: { provider: "webchat" },
    sessionKey: QUEUE_KEY,
    // The operator's own webchat message, as agent-runner stamps it through the owner check (`steer-origin.ts`).
    inputProvenance: { kind: "external_user", origin: "operator" },
    onDrained: () => {
      settled.push("drained");
    },
    onLost: (reason) => {
      settled.push(`lost:${reason}`);
    },
    onWithdrawn: () => {
      settled.push("withdrawn");
    },
  });
}

function contextWithRuns(...runIds: string[]) {
  return createChatAbortContext({
    chatAbortControllers: new Map(
      runIds.map((runId) => [runId, createActiveRun("main", { sessionId: SESSION_ID, owner: OWNER })]),
    ),
  });
}

function withdraw(context: ReturnType<typeof createChatAbortContext>, runId: string, requester = OWNER) {
  return withdrawChatSendMessage({
    context: context as unknown as GatewayRequestContext,
    sessionKey: "main",
    runId,
    requester,
  });
}

afterEach(() => {
  __testingPendingSteers.reset();
  runRegistry.resetActiveEmbeddedRuns();
  clearFollowupQueue(QUEUE_KEY);
});

describe("withdrawChatSendMessage", () => {
  it("takes one message off the running turn's queue and leaves the turn and the other messages alone", () => {
    const run = startRun();
    const first: string[] = [];
    const second: string[] = [];
    expect(steerMessage("msg-first", first)).toBe(true);
    expect(steerMessage("msg-second", second)).toBe(true);
    const context = contextWithRuns("msg-first", "msg-second");

    expect(withdraw(context, "msg-first")).toEqual({ cancelled: true });

    expect(first).toEqual(["withdrawn"]);
    expect(run.queue.messages).toHaveLength(1);
    expect(JSON.stringify(run.queue.messages)).toContain("msg-second");
    expect(context.chatAbortControllers.get("msg-first")?.controller.signal.aborted).toBe(false);
    expect(context.chatAbortControllers.get("msg-second")?.controller.signal.aborted).toBe(false);
    // The other message still reaches the turn at the seam.
    const drained = run.drain();
    for (const message of drained) {
      notifyMidTurnSteerDrained(message);
    }
    expect(second).toEqual(["drained"]);
    expect(first).toEqual(["withdrawn"]);
  });

  it("says the agent has read it once pi has drained it, and takes nothing", () => {
    const run = startRun();
    const settled: string[] = [];
    expect(steerMessage("msg-read", settled)).toBe(true);
    const context = contextWithRuns("msg-read");
    run.drain();

    expect(withdraw(context, "msg-read")).toEqual({ cancelled: false, reason: "read" });
    expect(settled).toEqual([]);
  });

  it("still says read after the drained message's run has settled", () => {
    const run = startRun();
    const settled: string[] = [];
    expect(steerMessage("msg-settled", settled)).toBe(true);
    for (const message of run.drain()) {
      notifyMidTurnSteerDrained(message);
    }

    expect(withdraw(createChatAbortContext(), "msg-settled")).toEqual({ cancelled: false, reason: "read" });
  });

  it("refuses a device that did not send it, and leaves it queued", () => {
    const run = startRun();
    const settled: string[] = [];
    expect(steerMessage("msg-owned", settled)).toBe(true);
    const context = contextWithRuns("msg-owned");

    expect(withdraw(context, "msg-owned", { connId: "conn-other", deviceId: "dev-other", isAdmin: false })).toBe(
      "unauthorized",
    );
    expect(run.queue.messages).toHaveLength(1);
    expect(settled).toEqual([]);
  });

  it("cancels a message the run refused and queued for the next turn, under the follow-up queue's claim", () => {
    startRun();
    const settle = vi.fn();
    enqueueFollowupRun(
      QUEUE_KEY,
      {
        prompt: "queued browser message",
        enqueuedAt: Date.now(),
        deferredDispatch: { runId: "msg-next-turn", settle },
        run: {
          agentId: "main",
          agentDir: "/tmp",
          sessionId: SESSION_ID,
          sessionKey: "main",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          config: {},
          provider: "anthropic",
          model: "test",
          timeoutMs: 1_000,
          blockReplyBreak: "message_end",
        },
      } as FollowupRun,
      { mode: "steer", debounceMs: 0 },
    );
    const context = contextWithRuns("msg-next-turn");

    expect(withdraw(context, "msg-next-turn")).toEqual({ cancelled: true });
    expect(isQueuedFollowupCancelledError(settle.mock.calls[0]?.[0])).toBe(true);
    expect(settle.mock.calls[0]?.[0]).toMatchObject({ disposition: "cancelled" });
  });

  it("says started when the message is on neither queue", () => {
    startRun();
    expect(withdraw(contextWithRuns("msg-own-turn"), "msg-own-turn")).toEqual({
      cancelled: false,
      reason: "started",
    });
  });

  it("finds nothing for a message of another chat", () => {
    const run = startRun();
    const settled: string[] = [];
    expect(steerMessage("msg-elsewhere", settled)).toBe(true);
    const context = createChatAbortContext({
      chatAbortControllers: new Map([["msg-elsewhere", createActiveRun("agent:main:other", { owner: OWNER })]]),
    });

    expect(withdraw(context, "msg-elsewhere")).toEqual({ cancelled: false, reason: "missing" });
    expect(run.queue.messages).toHaveLength(1);
  });
});
