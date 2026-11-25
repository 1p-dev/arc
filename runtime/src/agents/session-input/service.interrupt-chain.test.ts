import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { enqueueCommandInLane, getQueueSize } from "../../process/command-queue.js";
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
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

/**
 * The 0.3.198 shakedown's A3, in the shape the tenant actually had.
 *
 * `759067168` made a teammate reply steer-eligible and chained the interrupt
 * workers for one session so two replies could not reach the model out of rowid
 * order. On tenant-1a2b3c4e the case under test was FOUR teammate messages into one
 * receiver -- three tasks, then the marker -- and the receiver reported that ALL
 * of them arrived as mid-turn injections, "turn 4 by reply count, one run by
 * execution". So the marker was never behind a queue of TURNS: it was behind
 * three earlier STEERS, and it waited 3m20s and three ~600-word generations for
 * them.
 *
 * The mechanism is the chain. A worker held its link from the push until its own
 * `onDrained`, and pi drains a steered batch only at the next tool-call seam --
 * one per reply the model produces. Three messages ahead therefore cost three
 * whole reply cycles before the marker's row could even be claimed, which is
 * exactly the tenant's "delivered 5 ms after reply 3 was recorded".
 *
 * These cases drive the real store, the real steering handler, the real armed
 * registry, the real run registry and the real session lane. The run is the only
 * double, and it reproduces the part that matters: a steered batch sits on pi's
 * queue until the test opens a seam, the way a real run does not read one until
 * it finishes the reply it is writing.
 */

const SESSION_KEY = "agent:researcher:subagent:a2a-interrupt-chain-rx3";
const SESSION_ID = "session-interrupt-chain-rx3";

const TASK_ONE = "QUEUE TASK ONE OF THREE (standard time zones)";
const TASK_TWO = "QUEUE TASK TWO OF THREE (shipping container)";
const TASK_THREE = "QUEUE TASK THREE OF THREE (Dewey Decimal)";
const MARKER = "MARKER-A3-interrupt-chain-yankee";

const incoming: TeamChatRecord = {
  threadId: "thread-a3",
  fromAgentId: "main",
  fromSessionKey: "agent:main:dashboard:driver",
  toAgentId: "researcher",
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

/** Which message a queued or read batch carries, for readable assertions. */
function label(content: string): string {
  if (content.includes(MARKER)) {
    return "marker";
  }
  if (content.includes(TASK_THREE)) {
    return "task-3";
  }
  if (content.includes(TASK_TWO)) {
    return "task-2";
  }
  return content.includes(TASK_ONE) ? "task-1" : "unknown";
}

type Harness = ReturnType<typeof createHarness>;

function createHarness(options: { prepareMs?: number } = {}) {
  const prepareMs = options.prepareMs ?? 0;
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  /** Visible batches in the order they reached pi's steering queue. */
  const pushed: string[] = [];
  /** Visible batches in the order the model read them at a seam. */
  const read: string[] = [];
  const dispatched: string[] = [];
  const runGate = deferred();
  const live = { streaming: false };
  let seam: () => void = () => {};

  const createRun = () => {
    let streaming = false;
    // pi's steering queue: refs wait here until the run reaches a tool-call
    // seam, which is what `seam()` opens.
    const queue: { ref: object; content?: string }[] = [];
    const handle: EmbeddedPiQueueHandle = {
      queueMessage: async () => {},
      steerCustom: (message) => {
        const ref = { ...message };
        pushed.push(label(message.content));
        queue.push({ ref, content: message.content });
        return ref;
      },
      // The guided teammate steer is an ordered batch: the visible custom
      // message plus a hidden typed system entry. Drain identity is the LAST
      // ref, so both go on the queue and both are re-emitted at the seam.
      steerMessage: (message) => {
        queue.push({ ref: message });
        return message;
      },
      isStreaming: () => streaming,
      isCompacting: () => false,
      abort: () => {},
    };
    seam = () => {
      for (const entry of queue.splice(0)) {
        if (entry.content !== undefined) {
          read.push(label(entry.content));
        }
        notifyMidTurnSteerDrained(entry.ref);
      }
    };
    return {
      start: () => setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY, "researcher"),
      stream: () => {
        streaming = true;
        live.streaming = true;
      },
      end: () => {
        streaming = false;
        live.streaming = false;
        seam = () => {};
        clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
        // Anything still on the queue when a run ends is lost with it.
        flushPendingMidTurnSteersForSession(SESSION_ID);
      },
    };
  };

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
        source: "inter_session",
        steerId: item.deliveryId,
        clientMessageId: item.idempotencyKey,
        displayText: input.text,
        // The row's own stamp, as the gateway's wiring passes it (`session-input/gateway.ts`).
        ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
        teamChat: incoming,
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
    // nor the run registry, then a run that streams until the test ends it.
    runTurn: async (item, _signal, onDispatchStart) => {
      const release = beginPendingSessionTurn(item.sessionKey);
      onDispatchStart();
      dispatched.push(item.idempotencyKey);
      try {
        if (prepareMs > 0) {
          await sleep(prepareMs);
        }
        await enqueueCommandInLane(resolveSessionLane(item.sessionKey), async () => {
          const run = createRun();
          run.start();
          run.stream();
          await runGate.promise;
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
    pushed,
    read,
    dispatched,
    openSeam: () => seam(),
    endRun: runGate.resolve,
    get streaming() {
      return live.streaming;
    },
  };
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    harness.endRun();
    harness.service.stop();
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

function deliverTeammate(harness: Harness, idempotencyKey: string, text: string) {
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

describe("several teammate messages into one busy receiver", () => {
  it("reaches the live run without waiting for each earlier message to be read", async () => {
    const harness = createHarness();
    harnesses.push(harness);

    // The tenant's A3: task one lands on an idle receiver and takes its own
    // turn; tasks two and three and then the marker arrive while it runs.
    deliverTeammate(harness, "task-1", TASK_ONE);
    await vi.waitFor(() => expect(harness.streaming).toBe(true));
    expect(harness.dispatched).toEqual(["task-1"]);

    deliverTeammate(harness, "task-2", TASK_TWO);
    deliverTeammate(harness, "task-3", TASK_THREE);
    deliverTeammate(harness, "marker", MARKER);

    // All three are on the run's steering queue before the model reaches a
    // single seam. On 0.3.198 only task two was: each worker held the session's
    // interrupt chain until its own batch had been READ, so the marker waited
    // three reply cycles and arrived at turnNo 4, 3m20s after it was sent.
    await vi.waitFor(() => expect(harness.pushed).toEqual(["task-2", "task-3", "marker"]));
    expect(harness.read).toEqual([]);

    // The model reads them in the order they were sent, in this one run.
    harness.openSeam();
    expect(harness.read).toEqual(["task-2", "task-3", "marker"]);

    harness.endRun();
    await harness.service.waitForIdle();
    // None of the three became a turn of its own behind the queue.
    expect(harness.dispatched).toEqual(["task-1"]);
    expect(harness.store.countQueued()).toBe(0);
  });

  it("holds a later message behind an ARMED one, which is on no queue yet", async () => {
    // Task one is dispatched and PREPARING: its lane is busy but nothing is
    // steerable, so task two arms. Task three must not overtake it -- an armed
    // batch is held by the handler, not by pi, so releasing the chain on it
    // would let a later push reach the model first.
    const harness = createHarness({ prepareMs: 150 });
    harnesses.push(harness);

    deliverTeammate(harness, "task-1", TASK_ONE);
    await vi.waitFor(() => expect(harness.dispatched).toEqual(["task-1"]));
    expect(harness.streaming).toBe(false);

    deliverTeammate(harness, "task-2", TASK_TWO);
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));
    deliverTeammate(harness, "task-3", TASK_THREE);

    // The run arrives: the armed batch enters it first, then task three.
    await vi.waitFor(() => expect(harness.pushed).toEqual(["task-2", "task-3"]));
    harness.openSeam();
    expect(harness.read).toEqual(["task-2", "task-3"]);

    harness.endRun();
    await harness.service.waitForIdle();
    expect(harness.dispatched).toEqual(["task-1"]);
  });
});
