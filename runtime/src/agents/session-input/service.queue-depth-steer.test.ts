import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { enqueueCommandInLane, getQueueSize } from "../../process/command-queue.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import {
  __testing,
  beginPendingSessionTurn,
  clearActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
  setActiveEmbeddedRun,
} from "../pi-embedded-runner/runs.js";
import { cancelArmedSteer, __testingArmedSteers } from "../steering-armed.js";
import {
  flushPendingMidTurnSteersForSession,
  notifyMidTurnSteerDrained,
  __testingPendingSteers,
} from "../steering-pending.js";
import { steerIntoActiveRun } from "../steering.js";
import { holdRunTurnOrigin } from "../turn-origin.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

/**
 * The half of the 2026-09-06 ruling the 0.3.197 shakedown found still open.
 *
 * `af7fb8b56` arms a steer when the receiver's turn lane is busy, and its own
 * suite passes because it puts the queued turns straight on the session lane.
 * Real turns arrive through THIS queue, one row at a time, and the queue used
 * to hold a session's ordering slot until the turn ENDED -- so the next row was
 * claimed at the exact instant the lane went quiet, the one state in which the
 * handler refuses to arm. Every teammate reply with an earlier delivery on the
 * same session therefore took the old path and became its own turn at the tail.
 *
 * Tenant evidence (shakedown-20260906-2050, receiver
 * `agent:general:subagent:a2a-bb3c6085-…`): each turn's `[commands/agent]
 * [turn-timing] prepare` starts AFTER the previous `run end`, never during it
 * (21:19:03.743 run end -> 21:19:05.407 prepare -> 21:19:07.630 run start, the
 * marker's own turn), and the reply landed as turn 4 of 4.
 *
 * These cases drive the real store, the real steering handler, the real armed
 * registry, the real run registry and the real session lane. `runTurn` is the
 * only double, and it reproduces what a real turn does: it marks the session as
 * holding a pending turn, PREPARES for a while with nothing on the lane and no
 * run registered, and only then enqueues and streams.
 */

const SESSION_KEY = "agent:general:subagent:queue-depth";
const SESSION_ID = "session-queue-depth";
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** What pi's steering queue was handed, in the order the model would read it. */
type Injected = { runLabel: string; content: string };

function createRun(
  runLabel: string,
  injected: Injected[],
  onStreaming: (value: boolean) => void,
  heldOrigin?: MessageOrigin,
) {
  let streaming = false;
  // A run holds its turn's origin under its own id, as a real run's handle does; the steer check reads it at push.
  const runId = heldOrigin ? `run-${runLabel}-${Math.random()}` : undefined;
  const releaseHeld =
    runId && heldOrigin ? holdRunTurnOrigin(runId, { origin: heldOrigin, passedOn: true }) : undefined;
  const handle: EmbeddedPiQueueHandle = {
    ...(runId ? { runId } : {}),
    queueMessage: async () => {},
    steerCustom: (message) => {
      const ref = { ...message };
      injected.push({ runLabel, content: message.content });
      // pi re-emits the queued object by reference at the drain seam; the run
      // here reaches that seam on the next tick.
      setTimeout(() => notifyMidTurnSteerDrained(ref), 0);
      return ref;
    },
    // The guided teammate steer is an ordered batch: the visible custom message
    // plus a hidden typed system entry. Drain identity is the LAST ref.
    steerMessage: (message) => {
      setTimeout(() => notifyMidTurnSteerDrained(message), 0);
      return message;
    },
    isStreaming: () => streaming,
    isCompacting: () => false,
    abort: () => {},
  };
  return {
    start: () => setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "general"),
    stream: () => {
      streaming = true;
      onStreaming(true);
    },
    end: () => {
      streaming = false;
      onStreaming(false);
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
      // Anything still on the queue when a run ends is lost with it.
      flushPendingMidTurnSteersForSession(SESSION_ID);
      releaseHeld?.();
    },
  };
}

type Harness = ReturnType<typeof createHarness>;

function createHarness(options: { holdPrepare?: boolean; holdRun?: boolean; heldOrigin?: MessageOrigin } = {}) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const injected: Injected[] = [];
  const dispatched: string[] = [];
  let turnNo = 0;
  const live = { streaming: false };
  const prepareGate = deferred();
  const runGate = deferred();

  const service = createSessionInputDeliveryService({
    store,
    hasPersisted: async () => false,
    // The gateway's own wiring, minus the parts that need a live config.
    trySteer: (item, callbacks) => {
      const input = item.payload.input;
      if (input.kind !== "user") {
        return false;
      }
      return steerIntoActiveRun(SESSION_ID, input.text, {
        source: input.inputProvenance?.kind === "inter_session" ? "inter_session" : "user",
        steerId: item.deliveryId,
        clientMessageId: item.idempotencyKey,
        displayText: input.text,
        ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
        ...(input.teamChat ? { teamChat: input.teamChat.record } : {}),
        ...(callbacks.onQueued ? { onQueued: callbacks.onQueued } : {}),
        onDrained: callbacks.onDrained,
        onLost: callbacks.onLost,
        ...(callbacks.onArmed
          ? {
              nextRun: {
                sessionKey: item.sessionKey,
                onArmed: callbacks.onArmed,
                ...(callbacks.onExpired ? { onExpired: callbacks.onExpired } : {}),
              },
            }
          : {}),
      });
    },
    releaseArmedSteer: (item: QueuedSessionInput) => {
      cancelArmedSteer(item.deliveryId);
    },
    // A real turn: dispatched, then prepared while it is on neither the lane
    // nor the run registry, then queued on the session lane, then streaming.
    runTurn: async (item, _signal, onDispatchStart) => {
      const release = beginPendingSessionTurn(item.sessionKey);
      onDispatchStart();
      dispatched.push(item.idempotencyKey);
      try {
        if (turnNo === 0 && options.holdPrepare) {
          await prepareGate.promise;
        }
        turnNo += 1;
        const label = `turn-${turnNo}`;
        await enqueueCommandInLane(resolveSessionLane(item.sessionKey), async () => {
          const run = createRun(
            label,
            injected,
            (value) => {
              live.streaming = value;
            },
            options.heldOrigin,
          );
          run.start();
          await sleep(20); // warming up: registered, not yet steerable
          run.stream();
          if (turnNo === 1 && options.holdRun) {
            await runGate.promise;
          }
          run.end();
        });
      } finally {
        release();
      }
    },
    appendFailureNotice: async () => {},
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    leaseMs: 30_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
  });
  service.start();
  return {
    db,
    store,
    service,
    injected,
    dispatched,
    releasePrepare: prepareGate.resolve,
    releaseRun: runGate.resolve,
    get streaming() {
      return live.streaming;
    },
  };
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    harness.releasePrepare();
    harness.releaseRun();
    await harness.service.waitForIdle();
    harness.db.close();
  }
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  const lane = resolveSessionLane(SESSION_KEY);
  while (getQueueSize(lane) > 0) {
    await sleep(5);
  }
});

function deliverWork(harness: Harness, n: number) {
  harness.service.deliver({
    sessionKey: SESSION_KEY,
    idempotencyKey: `work-${n}`,
    input: { kind: "user", text: `work item ${n}` },
  });
}

function deliverReply(harness: Harness, text = "verdict: 2.1 passed", idempotencyKey = "teammate-reply") {
  harness.service.deliver({
    sessionKey: SESSION_KEY,
    idempotencyKey,
    input: {
      kind: "user",
      text,
      // As a real teammate send stamps it: the sending turn's origin (`turnProvenanceStamp`).
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: incoming.fromSessionKey,
        sourceTool: "teammate",
        origin: "operator",
      },
      teamChat: { record: incoming },
    },
    steerMode: "interrupt",
  });
}

async function waitForProcessed(harness: Harness, ...idempotencyKeys: string[]) {
  await vi.waitFor(
    () => {
      for (const idempotencyKey of idempotencyKeys) {
        expect(harness.service.deliveryStatus({ sessionKey: SESSION_KEY, idempotencyKey }).status).toBe("processed");
      }
    },
    { timeout: 5_000 },
  );
}

describe("a teammate reply into a receiver with several queued turns", () => {
  it("reaches the receiver's live run instead of waiting out the queue", async () => {
    const harness = createHarness({ holdRun: true });
    harnesses.push(harness);

    deliverWork(harness, 1);
    deliverWork(harness, 2);
    deliverWork(harness, 3);
    await harness.service.drainNow();
    // Turn 1 is running and turns 2 and 3 are still queued behind it: the
    // finding's shape, and the state the receiver was in on the tenant.
    await vi.waitFor(() => expect(harness.streaming).toBe(true), { timeout: 5_000 });
    expect(harness.store.countQueued()).toBe(3);

    deliverReply(harness);
    await waitForProcessed(harness, "teammate-reply");
    harness.releaseRun();
    await harness.service.waitForIdle();

    const reply = harness.injected.filter((row) => row.content.includes("verdict: 2.1 passed"));
    // It rode a run, exactly once, carrying the team-chat marker.
    expect(reply).toHaveLength(1);
    expect(reply[0]?.runLabel).toBe("turn-1");
    expect(reply[0]?.content).toContain(MARKER);
    // It never became a turn of its own behind the queue -- the shape the
    // shakedown recorded as "landed as turn 4".
    expect(harness.dispatched).not.toContain("teammate-reply");
    // The turns the queue already held are untouched, and still in order.
    expect(harness.dispatched).toEqual(["work-1", "work-2", "work-3"]);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("enters the very next run when there is no steerable run yet", async () => {
    // Delivered during turn 1's PREPARE: dispatched, but on neither the lane
    // nor the run registry. Without `beginPendingSessionTurn` this reads as a
    // quiet lane, the handler refuses, and the reply falls back to a turn at
    // the tail of the queue.
    const harness = createHarness({ holdPrepare: true, holdRun: true });
    harnesses.push(harness);

    deliverWork(harness, 1);
    deliverWork(harness, 2);
    await harness.service.drainNow();
    await vi.waitFor(() => expect(harness.dispatched).toEqual(["work-1"]));
    expect(harness.streaming).toBe(false);

    deliverReply(harness);
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));
    harness.releasePrepare();
    await waitForProcessed(harness, "teammate-reply");
    harness.releaseRun();
    await harness.service.waitForIdle();

    const reply = harness.injected.filter((row) => row.content.includes("verdict: 2.1 passed"));
    expect(reply).toHaveLength(1);
    expect(reply[0]?.runLabel).toBe("turn-1");
    expect(harness.dispatched).toEqual(["work-1", "work-2"]);
  });

  it("keeps rowid order when two replies arrive a moment apart", async () => {
    const harness = createHarness({ holdRun: true });
    harnesses.push(harness);

    deliverWork(harness, 1);
    await harness.service.drainNow();
    await vi.waitFor(() => expect(harness.streaming).toBe(true), { timeout: 5_000 });

    deliverReply(harness, "first reply");
    deliverReply(harness, "second reply", "teammate-reply-2");
    await waitForProcessed(harness, "teammate-reply", "teammate-reply-2");
    harness.releaseRun();
    await harness.service.waitForIdle();

    expect(harness.injected.map((row) => row.content.match(/first reply|second reply/)?.[0])).toEqual([
      "first reply",
      "second reply",
    ]);
    expect(harness.dispatched).toEqual(["work-1"]);
  });

  it("still takes its own turn on an idle receiver, released back into FIFO order", async () => {
    const harness = createHarness();
    harnesses.push(harness);

    deliverReply(harness);
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.dispatched).toEqual(["teammate-reply"]);
    expect(harness.injected).toHaveLength(0);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("refuses steer-first for an ordinary person's input", async () => {
    const harness = createHarness();
    harnesses.push(harness);

    expect(() =>
      harness.service.deliver({
        sessionKey: SESSION_KEY,
        idempotencyKey: "operator-typing",
        input: { kind: "user", text: "typed in the browser" },
        steerMode: "interrupt",
      }),
    ).toThrow(/inter-session/);
  });
});

/**
 * The owner writes to their agent inside a chat ANOTHER INSTANCE opened, while
 * the turn the peer's message started is running.
 *
 * mai, 2026-09-22 (`agent:main:a2a:e843bb51d0c266f3`): the peer's row
 * (`a2a:return_input:…`) held the chat's head from 20:55:55 until its turn
 * ended at 20:56:18.801, the owner's row was first looked at 45 ms later, and
 * it ran as a turn of its own after four tool calls it should have joined. It
 * had been delivered `allow`, which only means something once a row reaches the
 * head.
 */
describe("the owner's message in a chat a peer's turn is running in", () => {
  const OWNER = { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } } as const;

  function deliverPeer(harness: Harness) {
    harness.service.deliver({
      sessionKey: SESSION_KEY,
      idempotencyKey: "a2a:return_input:peer-1",
      input: {
        kind: "user",
        text: "please check the maltese weather",
        inputProvenance: {
          kind: "remote_peer",
          remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-rae" },
        },
      },
      steerMode: "interrupt",
    });
  }

  function deliverOwner(harness: Harness) {
    harness.service.deliver({
      sessionKey: SESSION_KEY,
      idempotencyKey: "owner-1",
      input: { kind: "user", text: "tell me what they're asking about now", inputProvenance: OWNER },
      steerMode: "interrupt",
    });
  }

  it("joins the running turn instead of waiting behind the peer's row", async () => {
    // The turn a peer's message started in the chat its instance opened holds that side's origin (`remote`): the
    // owner's message, which carries no stamp, joins that outside turn (T-inside-rule).
    const harness = createHarness({ holdRun: true, heldOrigin: "remote" });
    harnesses.push(harness);

    deliverPeer(harness);
    await harness.service.drainNow();
    await vi.waitFor(() => expect(harness.streaming).toBe(true), { timeout: 5_000 });
    // The peer's row is still the head: its turn is what is running.
    expect(harness.store.countQueued()).toBe(1);

    deliverOwner(harness);
    await waitForProcessed(harness, "owner-1");
    harness.releaseRun();
    await harness.service.waitForIdle();

    const owner = harness.injected.filter((row) => row.content.includes("tell me what they're asking about now"));
    expect(owner).toHaveLength(1);
    expect(owner[0]?.runLabel).toBe("turn-1");
    expect(harness.dispatched).toEqual(["a2a:return_input:peer-1"]);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("starts its own turn when the chat is idle", async () => {
    const harness = createHarness();
    harnesses.push(harness);

    deliverOwner(harness);
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(harness.dispatched).toEqual(["owner-1"]);
    expect(harness.injected).toHaveLength(0);
  });
});
