import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import {
  __testing,
  clearActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
  setActiveEmbeddedRun,
} from "../pi-embedded-runner/runs.js";
import { __testingArmedSteers } from "../steering-armed.js";
import { __testingPendingSteers, notifyMidTurnSteerDrained } from "../steering-pending.js";
import { steerIntoActiveRun } from "../steering.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

/**
 * A follower of a batch whose turn ends before it could take the message. The delivery service, the steering code, the
 * run registry and the session lane are the real ones; the runs alone stand in for pi.
 */

const CHAT = "agent:main:subagent:desk";
const SESSION_ID = "session-desk";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A run on the session, for as long as `body` takes. What it was given by then is read as it ends. */
async function run(name: string, read: string[], body: (stream: () => void) => Promise<void>): Promise<void> {
  let streaming = false;
  const taken: Array<{ content: string }> = [];
  const handle: EmbeddedPiQueueHandle = {
    queueMessage: async () => {},
    steerCustom: (message) => {
      const ref = { ...message };
      taken.push(ref);
      return ref;
    },
    steerMessage: (message) => message,
    isStreaming: () => streaming,
    isCompacting: () => false,
    abort: () => {},
  };
  setActiveEmbeddedRun(SESSION_ID, handle, CHAT, "main");
  await body(() => {
    streaming = true;
  });
  for (const ref of taken) {
    read.push(`${name}: ${ref.content.includes("Message a2") ? "a2" : ref.content}`);
    notifyMidTurnSteerDrained(ref);
  }
  streaming = false;
  clearActiveEmbeddedRun(SESSION_ID, handle, CHAT);
}

const row = (key: string) => ({
  sessionKey: CHAT,
  idempotencyKey: key,
  steerMode: "interrupt" as const,
  input: {
    kind: "user" as const,
    text: `Message ${key}`,
    inputProvenance: {
      kind: "inter_session" as const,
      sourceSessionKey: `agent:main:subagent:${key}-sender`,
      sourceTool: "teammate",
      origin: "operator" as const,
    },
  },
});

let close: (() => void) | undefined;

afterEach(() => {
  close?.();
  close = undefined;
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
});

describe("a batch follower whose turn ended before taking it", () => {
  it("joins the next run on the session, once, and starts no turn of its own", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const lane = resolveSessionLane(CHAT);
    const read: string[] = [];
    const turns: string[] = [];
    const armed: string[] = [];
    let nextRun: Promise<void> | undefined;
    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: () => false,
      acceptsTurnFollowers: () => true,
      appendFailureNotice: async () => {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      leaseMs: 60_000,
      pollMs: 60_000,
      retryDelayMs: () => 1,
      trySteer: (item, callbacks) => {
        const { input } = item.payload;
        if (input.kind !== "user") {
          return false;
        }
        return steerIntoActiveRun(SESSION_ID, input.text, {
          source: "inter_session",
          sessionKey: CHAT,
          steerId: item.deliveryId,
          clientMessageId: item.idempotencyKey,
          ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
          ...(callbacks.onQueued ? { onQueued: callbacks.onQueued } : {}),
          ...(callbacks.onRefused ? { onRejected: callbacks.onRefused } : {}),
          onDrained: callbacks.onDrained,
          onLost: callbacks.onLost,
          nextRun: {
            sessionKey: CHAT,
            onArmed: () => {
              armed.push(item.idempotencyKey);
              callbacks.onArmed?.();
            },
            ...(callbacks.onExpired ? { onExpired: callbacks.onExpired } : {}),
          },
        });
      },
      runTurn: async (item, _signal, onDispatchStart) => {
        turns.push(item.idempotencyKey);
        const first = enqueueCommandInLane(lane, async () => {
          // This turn ends without ever streaming, so it takes no message.
          await run("first", read, async () => {
            onDispatchStart();
            await sleep(30);
          });
        });
        nextRun = enqueueCommandInLane(lane, async () => {
          await run("next", read, async (stream) => {
            stream();
            await sleep(300); // the sweep that offers an armed message again
          });
        });
        await first;
      },
    });
    close = () => {
      service.stop();
      db.close();
    };
    service.deliver(row("a1"));
    service.deliver(row("a2"));
    service.start();
    await service.drainNow();
    await nextRun;
    await service.waitForIdle();

    expect(armed).toEqual(["a2"]);
    expect(read).toEqual(["next: a2"]);
    expect(turns).toEqual(["a1"]);
    expect(service.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "a2" }).status).toBe("processed");
    expect(store.countQueued(CHAT)).toBe(0);
    expect(__testingArmedSteers.size()).toBe(0);
  });
});
