import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createSessionInputDeliveryService, type SessionInputSteerCallbacks } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

/**
 * Pins, not a reproduction (A-1125-51): one delivery is either steered into a run or dispatched as a turn, never both,
 * also when the same identity is delivered again while its turn runs. Both hold on main; the live race below was not
 * reproduced here, and the info lines in `service.ts` (`evt=session-input-*`) are there to prove it next time. On mai on 25 Nov 2026 a
 * harness's `manager_respond` row (delivery d1776af0) was dispatched as the Arc lead's turn e2905ed5 at 14:51:35Z with
 * the row as its prompt, and a second steer attempt for the same delivery at 14:51:36.354Z found that turn pending,
 * armed for it, and entered it at its start: the lead read the report twice.
 */

type SteerCall = { deliveryId: string; dispatched: boolean };

function createHarness() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  const steers: SteerCall[] = [];
  const dispatched = new Set<string>();
  let finishTurn: () => void = () => {};
  const turnEnds = new Promise<void>((resolve) => {
    finishTurn = resolve;
  });
  const deps: Parameters<typeof createSessionInputDeliveryService>[0] = {
    store,
    hasPersisted: vi.fn(() => false),
    // As the embedded steer answers: no run now; once a turn of the session is pending, it arms for it.
    trySteer: vi.fn((item: QueuedSessionInput, callbacks: SessionInputSteerCallbacks) => {
      const pending = dispatched.size > 0;
      steers.push({ deliveryId: item.deliveryId, dispatched: dispatched.has(item.deliveryId) });
      if (pending && callbacks.onArmed) {
        callbacks.onArmed();
        return true;
      }
      return false;
    }),
    runTurn: vi.fn(async (item: QueuedSessionInput, _signal: AbortSignal, onDispatchStart: () => void) => {
      dispatched.add(item.deliveryId);
      onDispatchStart();
      await turnEnds;
    }),
    appendFailureNotice: vi.fn(async () => {}),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    pollMs: 60_000,
    retryDelayMs: () => 1,
  };
  const service = createSessionInputDeliveryService(deps);
  service.start();
  return { db, store, deps, service, steers, dispatched, finishTurn };
}

const harnesses: Array<ReturnType<typeof createHarness>> = [];

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.finishTurn();
    harness.service.stop();
    harness.db.close();
  }
});

const report = {
  sessionKey: "agent:arc-manager:subagent:lead",
  idempotencyKey: "mcp:agent:gemini-code:acp:check:A-1125-19-turn2-report",
  input: {
    kind: "user" as const,
    text: "1. Remembered word: heron",
    // As `manager_respond` from a harness stamps it (`chat-send-harness.ts`).
    inputProvenance: {
      kind: "remote_peer" as const,
      sourceChannel: "mcp",
      sourceTool: "player-one-mcp",
      remoteAuthor: {
        kind: "agent" as const,
        displayName: "gemini-live-check-2",
        peerId: "mcp:agent:gemini-code:acp:check",
      },
    },
  },
  steerMode: "interrupt" as const,
};

const settle = async (ms = 50) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
};

describe("a delivery dispatched as a turn", () => {
  it("is never steered or armed into a run while its own turn runs", async () => {
    const harness = createHarness();
    harnesses.push(harness);

    harness.service.deliver(report);
    await vi.waitFor(() => expect(harness.dispatched.size).toBe(1));
    await settle();

    expect(harness.steers.filter((call) => call.dispatched)).toEqual([]);
    // Each step says which worker took it, at info, so a race between two of them can be read from the log.
    const lines = vi.mocked(harness.deps.logger.info!).mock.calls.map(([line]) => String(line));
    const id = [...harness.dispatched][0];
    for (const step of ["claim", "steer", "dispatch"]) {
      expect(
        lines.some((line) => line.startsWith(`evt=session-input-${step} deliveryId=${id} `)),
        step,
      ).toBe(true);
    }
  });

  it("stays that way when the same identity is delivered again while its turn runs", async () => {
    const harness = createHarness();
    harnesses.push(harness);

    harness.service.deliver(report);
    await vi.waitFor(() => expect(harness.dispatched.size).toBe(1));
    expect(harness.service.deliver(report).status).toBe("duplicate");
    await settle();

    expect(harness.steers.filter((call) => call.dispatched)).toEqual([]);
    expect(harness.deps.runTurn).toHaveBeenCalledOnce();
  });
});
