import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createCronCallbacksHandlers } from "./cron-callbacks.js";
import type { RespondFn } from "./types.js";

// `cron.callbacks` is the timer tool's read of the callbacks that fired into a
// chat's queue and wait for it (T-aadc9215833d).

const openDatabases: Array<{ close(): void }> = [];
afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

function setup() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  openDatabases.push(db);
  migratePlayerOneDb(db);
  const queue = createSessionInputQueueStore(db);
  const handlers = createCronCallbacksHandlers({
    db: () => db,
    canonicalKey: (key) => key.toLowerCase(),
  });
  const call = (params: Record<string, unknown>) => {
    const respond = vi.fn();
    void handlers["cron.callbacks"]({
      params,
      respond: respond as unknown as RespondFn,
      req: { id: "cron-callbacks-test" } as never,
      client: null,
      isWebchatConnect: () => false,
      context: {} as never,
    });
    return respond;
  };
  return { queue, call };
}

describe("cron.callbacks", () => {
  it("answers the chat's queued timer callbacks, under the key given or its canonical form", () => {
    const { queue, call } = setup();
    queue.enqueue(
      {
        sessionKey: "agent:main:chat",
        idempotencyKey: "timer:t-1:1",
        input: { kind: "system", type: "timer-callback", text: "x", data: { timerId: "t-1", scheduledAtMs: 5 } },
      },
      { now: 10 },
    );

    const respond = call({ sessionKey: "Agent:Main:Chat" });

    expect(respond).toHaveBeenCalledWith(true, {
      callbacks: [{ timerId: "t-1", scheduledAtMs: 5, queuedAtMs: 10, taken: false }],
    });
  });

  it("refuses a missing key and an unknown field", () => {
    const { call } = setup();
    expect(call({})).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(call({ sessionKey: "a", other: 1 })).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "invalid cron.callbacks params: unexpected field other" }),
    );
  });
});
