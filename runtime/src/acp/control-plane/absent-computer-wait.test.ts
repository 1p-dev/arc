import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPUTER_WAIT_LOCK_GRANT_MS,
  COMPUTER_WAIT_MAX_MS,
  COMPUTER_WAIT_TELL_AFTER_MS,
  isSessionWaitingForComputer,
} from "../../agents/session-input/computer-wait.js";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import type { DeliverSessionInputParams } from "../../agents/session-input/types.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { __testing as startupTesting } from "../runtime/backend-startup.js";
import { decideAbsentComputerWait } from "./absent-computer-wait.js";

/** The input queue in front of a harness session whose paired computer is away, with a clock the test moves. */

const HARNESS = "agent:codex:acp:away-1";
const START = 1_000_000;

const message = (key: string): DeliverSessionInputParams => ({
  sessionKey: HARNESS,
  idempotencyKey: key,
  steerMode: "defer",
  input: { kind: "user", text: `text of ${key}` },
});
const lockGrant: DeliverSessionInputParams = {
  sessionKey: HARNESS,
  idempotencyKey: "lock:c-1:granted",
  steerMode: "defer",
  input: { kind: "system", type: "lock", text: "You hold it.", data: { event: "granted", claimId: "c-1" } },
};
const restart: DeliverSessionInputParams = {
  sessionKey: HARNESS,
  idempotencyKey: "restart-1",
  consumeOnClaim: true,
  input: { kind: "system", type: "gateway-restart", text: "Carry on." },
};

function openQueue() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  let clock = START;
  let connected = false;
  let endWait: ((connected: boolean) => void) | undefined;
  const ran: string[] = [];
  const failed: Array<{ key: string; error?: string }> = [];
  const told: string[] = [];
  const createService = () =>
    createSessionInputDeliveryService({
      store,
      now: () => clock,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        ran.push(item.idempotencyKey);
      },
      appendFailureNotice: async (item) => {
        failed.push({ key: item.idempotencyKey, error: item.lastError });
      },
      tellComputerWait: async (item, computerName) => {
        told.push(`${item.idempotencyKey} ${computerName}`);
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      pollMs: 60_000,
      streamGate: {
        check: (_sessionKey, readHead) => {
          const item = readHead();
          return connected || !item
            ? { kind: "proceed" }
            : decideAbsentComputerWait({
                item,
                computer: {
                  nodeId: "node-1",
                  computerName: "work-pc",
                  waitForConnected: (_nodeId, { signal }) =>
                    new Promise((resolve) => {
                      endWait = resolve;
                      signal?.addEventListener("abort", () => resolve(false), { once: true });
                    }),
                },
                showWaiting: async () => async () => {},
                now: () => clock,
              });
        },
      },
    });
  let service = createService();
  service.start();
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return {
    store,
    ran,
    failed,
    told,
    deliver: (params: DeliverSessionInputParams) => service.deliver(params),
    cancel: (params: DeliverSessionInputParams) => service.cancel(params),
    look: async () => {
      await service.drainNow();
      await settle();
    },
    advance: (ms: number) => {
      clock += ms;
    },
    connect: async () => {
      connected = true;
      endWait?.(true);
      await settle();
      await service.waitForIdle();
    },
    endWait: async () => {
      endWait?.(false);
      await settle();
    },
    restartGateway: async () => {
      service.stop();
      await service.waitForIdle();
      service = createService();
      service.start();
    },
    close: () => {
      service.stop();
      db.close();
    },
  };
}

let queue: ReturnType<typeof openQueue> | undefined;
afterEach(() => {
  queue?.close();
  queue = undefined;
  startupTesting.resetAcpBackendStartupForTests();
});

describe("a queued input whose session's computer is away", () => {
  it("waits in order, spends no attempt, survives a restart and is delivered once the computer connects", async () => {
    queue = openQueue();
    queue.deliver(restart);
    queue.deliver(message("one"));
    await queue.look();
    expect(isSessionWaitingForComputer(HARNESS)).toBe(true);

    queue.advance(COMPUTER_WAIT_MAX_MS / 2);
    await queue.restartGateway();
    await queue.look();
    expect(queue.ran).toEqual([]);
    expect(queue.store.countQueued(HARNESS)).toBe(2);

    await queue.connect();
    expect(queue.ran).toEqual(["restart-1", "one"]);
    expect(queue.failed).toEqual([]);
    expect(isSessionWaitingForComputer(HARNESS)).toBe(false);
  });

  it("is given up on 24 hours after it was queued, also when a restart came between", async () => {
    queue = openQueue();
    queue.deliver(message("one"));
    await queue.look();
    queue.advance(COMPUTER_WAIT_MAX_MS - 1_000);
    await queue.restartGateway();
    await queue.look();
    expect(queue.failed).toEqual([]);

    queue.advance(1_000);
    await queue.endWait();
    expect(queue.failed).toEqual([
      {
        key: "one",
        error: expect.stringContaining("work-pc was not connected, and did not connect again within 24 hours"),
      },
    ]);
    expect(queue.ran).toEqual([]);
  });

  it("does not make a lock's grant wait longer than a minute, first in line or behind a waiting message", async () => {
    queue = openQueue();
    queue.deliver(message("one"));
    await queue.look();
    queue.deliver(lockGrant);
    queue.advance(COMPUTER_WAIT_LOCK_GRANT_MS - 1_000);
    await queue.look();
    expect(queue.failed).toEqual([]);

    queue.advance(6_000);
    await queue.look();
    expect(queue.failed).toEqual([{ key: "lock:c-1:granted", error: expect.stringContaining("within a minute") }]);
    expect(queue.store.countQueued(HARNESS)).toBe(1);
  });

  it("tells each sender once, after a minute, also for a message behind the first", async () => {
    queue = openQueue();
    queue.deliver(message("one"));
    await queue.look();
    queue.deliver(message("two"));
    await queue.look();
    expect(queue.told).toEqual([]);

    queue.advance(COMPUTER_WAIT_TELL_AFTER_MS);
    await queue.look();
    queue.advance(COMPUTER_WAIT_TELL_AFTER_MS);
    await queue.look();
    expect(queue.told).toEqual(["one work-pc", "two work-pc"]);
  });

  it("lets a waiting message be taken back", async () => {
    queue = openQueue();
    queue.deliver(message("one"));
    await queue.look();
    expect(queue.cancel(message("one"))).toMatchObject({ cancelled: true });
    await queue.connect();
    expect(queue.ran).toEqual([]);
  });
});
