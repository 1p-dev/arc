import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { createSessionInputDeliveryService, type SessionInputSteerCallbacks, TURN_BATCH_MAX_ROWS } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { DeliverSessionInputParams, QueuedSessionInput } from "./types.js";

/**
 * Rows queued for an idle session behind one that starts a turn are steered into that turn, one stamped entry each,
 * instead of each waiting out a whole turn of its own. Only plain inter-session messages on the head's side of the
 * trust line join, and the scan stops at the first row that may not.
 */

const CHAT = "agent:main:subagent:desk";

type Deps = Parameters<typeof createSessionInputDeliveryService>[0];

/** Let the interrupt workers the head's dispatch kicked run up to their steers. */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * A fake session lane: `runTurn` starts a run that takes steers while it is open, and ends it by draining them
 * (`end: "drain"`), or by losing them and failing the turn (`end: "fail"`).
 */
function fakeRuns(
  options: {
    refuse?: (item: QueuedSessionInput, runNo: number) => boolean;
    end?: (runNo: number) => "drain" | "fail";
  } = {},
) {
  let active: { runNo: number; steered: SessionInputSteerCallbacks[] } | undefined;
  let runCount = 0;
  const turns: string[] = [];
  const offers = new Map<number, string[]>();
  const steers = new Map<number, Array<{ key: string; provenance?: InputProvenance }>>();
  const drained: string[] = [];
  /** Each turn's row and the attempts it carried when FIFO claimed it. */
  const turnAttempts: Array<[string, number]> = [];
  const trySteer = vi.fn((item: QueuedSessionInput, callbacks: SessionInputSteerCallbacks): boolean => {
    if (!active) {
      callbacks.onRefused?.("no_active_run");
      return false;
    }
    offers.get(active.runNo)?.push(item.idempotencyKey);
    if (options.refuse?.(item, active.runNo)) {
      callbacks.onRefused?.("not_streaming");
      return false;
    }
    const input = item.payload.input;
    steers.get(active.runNo)?.push({
      key: item.idempotencyKey,
      ...(input.kind === "user" && input.inputProvenance ? { provenance: input.inputProvenance } : {}),
    });
    active.steered.push({
      ...callbacks,
      onDrained: () => {
        drained.push(item.idempotencyKey);
        callbacks.onDrained();
      },
    });
    callbacks.onQueued?.();
    return true;
  });
  const runTurn = vi.fn(async (item: QueuedSessionInput, _signal: AbortSignal, onDispatchStart: () => void) => {
    runCount += 1;
    const run = { runNo: runCount, steered: [] as SessionInputSteerCallbacks[] };
    offers.set(run.runNo, []);
    steers.set(run.runNo, []);
    turns.push(item.idempotencyKey);
    turnAttempts.push([item.idempotencyKey, item.attempts]);
    active = run;
    onDispatchStart();
    await flush();
    active = undefined;
    if ((options.end?.(run.runNo) ?? "drain") === "fail") {
      for (const steered of run.steered) {
        steered.onLost("ended");
      }
      throw new Error("provider failed before the turn was written");
    }
    for (const steered of run.steered) {
      steered.onDrained();
    }
  });
  return { trySteer, runTurn, turns, turnAttempts, offers, steers, drained };
}

const harnesses: Array<{ stop(): void; close(): void }> = [];

afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.stop();
    harness.close();
  }
});

function createHarness(runs: ReturnType<typeof fakeRuns>, overrides: Partial<Deps> = {}) {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  const store = createSessionInputQueueStore(db);
  let clock = 1_000;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const deps: Deps = {
    store,
    hasPersisted: vi.fn(() => false),
    trySteer: runs.trySteer,
    runTurn: runs.runTurn,
    acceptsTurnFollowers: () => true,
    appendFailureNotice: vi.fn(async () => {}),
    logger,
    now: () => clock,
    leaseMs: 60_000,
    pollMs: 60_000,
    retryDelayMs: () => 1,
    ...overrides,
  };
  const service = createSessionInputDeliveryService(deps);
  harnesses.push({ stop: () => service.stop(), close: () => db.close() });
  return {
    store,
    service,
    logger,
    advance(ms: number) {
      clock += ms;
    },
    /** Queue rows while nothing runs, as a backlog left behind a long owner turn is. */
    queue(rows: DeliverSessionInputParams[]): string[] {
      return rows.map((row) => service.deliver(row).deliveryId);
    },
    async runUntilEmpty(maxRounds = 20): Promise<void> {
      for (let round = 0; round < maxRounds && store.countQueued(CHAT) > 0; round += 1) {
        await service.drainNow();
        await service.waitForIdle();
        clock += 10;
      }
    },
  };
}

/** A teammate's message as the `teammate` tool queues it; `inside` carries the operator's origin stamp. */
function agentRow(key: string, options: { inside?: boolean; text?: string; from?: string } = {}) {
  const from = options.from ?? `agent:main:subagent:${key}-sender`;
  return {
    sessionKey: CHAT,
    idempotencyKey: key,
    steerMode: "interrupt" as const,
    input: {
      kind: "user" as const,
      text: options.text ?? `Message ${key}`,
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: from,
        sourceTool: "teammate",
        ...(options.inside ? { origin: "operator" as const } : {}),
      },
    },
  };
}

describe("rows queued for an idle session share the turn the first one starts", () => {
  it("gives 3 queued agent rows one turn carrying all 3, each with its own stamp, in order, and logs the batch", async () => {
    const runs = fakeRuns();
    const harness = createHarness(runs);
    const [head] = harness.queue([agentRow("a1"), agentRow("a2"), agentRow("a3")]);
    harness.service.start();
    await harness.runUntilEmpty();

    expect(runs.turns).toEqual(["a1"]);
    expect(runs.steers.get(1)).toEqual([
      {
        key: "a2",
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:subagent:a2-sender",
          sourceTool: "teammate",
        },
      },
      {
        key: "a3",
        provenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:subagent:a3-sender",
          sourceTool: "teammate",
        },
      },
    ]);
    expect(runs.drained).toEqual(["a2", "a3"]);
    for (const key of ["a1", "a2", "a3"]) {
      expect(harness.service.deliveryStatus({ sessionKey: CHAT, idempotencyKey: key }).status).toBe("processed");
    }
    const batchLines = harness.logger.info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("evt=session-input-turn-batch "));
    expect(batchLines).toEqual([`evt=session-input-turn-batch sessionKey=${CHAT} headDeliveryId=${head} followers=2`]);
    expect(batchLines[0]).not.toContain("Message a");
  });

  it("never merges across the trust line: operator, outside-stamped and inside-stamped rows take turns apart", async () => {
    const runs = fakeRuns();
    const harness = createHarness(runs);
    harness.queue([
      agentRow("a1"),
      { sessionKey: CHAT, idempotencyKey: "op", input: { kind: "user", text: "The operator's own word" } },
      agentRow("a2"),
      agentRow("in1", { inside: true }),
      agentRow("in2", { inside: true }),
      agentRow("a3"),
    ]);
    harness.service.start();
    await harness.runUntilEmpty();

    expect(runs.turns).toEqual(["a1", "op", "a2", "in1", "a3"]);
    expect([...runs.steers.values()].flat().map((steer) => steer.key)).toEqual(["in2"]);
    // The inside follower joined only the inside head's turn, carrying its own stamp.
    expect(runs.steers.get(4)?.[0]?.provenance?.origin).toBe("operator");
    expect(harness.store.countQueued(CHAT)).toBe(0);
  });

  it("stops at the first row that needs its own turn and never lets a later row overtake it", async () => {
    const runs = fakeRuns();
    const harness = createHarness(runs);
    const withAttachment = agentRow("att");
    harness.queue([
      agentRow("a1"),
      {
        ...withAttachment,
        input: {
          ...withAttachment.input,
          attachments: [{ workspaceId: "ws", path: "a.txt", fileName: "a.txt", mimeType: "text/plain", size: 1 }],
        },
      },
      agentRow("a2"),
      { ...agentRow("deferred"), steerMode: "defer" as const },
      agentRow("a3"),
    ]);
    harness.service.start();
    await harness.runUntilEmpty();

    expect(runs.turns).toEqual(["a1", "att", "a2", "deferred", "a3"]);
    expect([...runs.steers.values()].flat()).toEqual([]);
  });

  it("caps a batch by row count and by total characters", async () => {
    const counted = fakeRuns();
    const byCount = createHarness(counted);
    const keys = Array.from({ length: TURN_BATCH_MAX_ROWS + 2 }, (_, index) => `r${index}`);
    byCount.queue(keys.map((key) => agentRow(key)));
    byCount.service.start();
    await byCount.runUntilEmpty();
    expect(counted.turns).toEqual(["r0", `r${TURN_BATCH_MAX_ROWS}`]);
    expect(counted.steers.get(1)?.map((steer) => steer.key)).toEqual(keys.slice(1, TURN_BATCH_MAX_ROWS));
    expect(counted.steers.get(2)?.map((steer) => steer.key)).toEqual([`r${TURN_BATCH_MAX_ROWS + 1}`]);

    const sized = fakeRuns();
    const bySize = createHarness(sized);
    bySize.queue([
      agentRow("big", { text: "x".repeat(20_000) }),
      agentRow("mid", { text: "y".repeat(10_000) }),
      agentRow("over", { text: "z".repeat(10_000) }),
    ]);
    bySize.service.start();
    await bySize.runUntilEmpty();
    expect(sized.turns).toEqual(["big", "over"]);
    expect(sized.steers.get(1)?.map((steer) => steer.key)).toEqual(["mid"]);
  });

  it("keeps a turn per row where the target turn takes no followers (a coding harness)", async () => {
    const runs = fakeRuns();
    const harness = createHarness(runs, { acceptsTurnFollowers: () => false });
    harness.queue([agentRow("h1"), agentRow("h2"), agentRow("h3")]);
    harness.service.start();
    await harness.runUntilEmpty();

    expect(runs.turns).toEqual(["h1", "h2", "h3"]);
    expect([...runs.offers.values()].flat()).toEqual([]);
  });

  it("on a failed turn retries the head, releases its followers without spending an attempt, and delivers each once", async () => {
    const runs = fakeRuns({ end: (runNo) => (runNo === 1 ? "fail" : "drain") });
    const harness = createHarness(runs);
    const [head, second, third] = harness.queue([agentRow("a1"), agentRow("a2"), agentRow("a3")]);
    harness.service.start();
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(runs.turns).toEqual(["a1"]);
    expect(runs.steers.get(1)?.map((steer) => steer.key)).toEqual(["a2", "a3"]);
    expect(harness.store.get(head)?.attempts).toBe(1);
    for (const id of [second, third]) {
      expect(harness.store.get(id)?.attempts).toBe(0);
      expect(harness.store.get(id)?.leaseOwner).toBeUndefined();
    }

    harness.advance(10);
    await harness.runUntilEmpty();
    expect(runs.turns).toEqual(["a1", "a1"]);
    expect(runs.steers.get(2)?.map((steer) => steer.key)).toEqual(["a2", "a3"]);
    expect(runs.drained).toEqual(["a2", "a3"]);
    expect(harness.store.countQueued(CHAT)).toBe(0);
  });

  it("does not offer a released follower to the same turn again, and the followers after it wait their turn", async () => {
    const runs = fakeRuns({ refuse: (item, runNo) => runNo === 1 && item.idempotencyKey === "a2" });
    const harness = createHarness(runs);
    harness.queue([agentRow("a1"), agentRow("a2"), agentRow("a3")]);
    harness.service.start();
    await harness.runUntilEmpty();

    // a2 was offered once to the first turn and refused; a3 was never offered to it, so it cannot overtake a2.
    expect(runs.offers.get(1)).toEqual(["a2"]);
    // Released back to FIFO without spending an attempt, a2 took the next turn and a3 joined that one.
    expect(runs.turnAttempts).toEqual([
      ["a1", 0],
      ["a2", 0],
    ]);
    expect(runs.offers.get(2)).toEqual(["a3"]);
    expect(runs.drained).toEqual(["a3"]);
    expect(harness.store.countQueued(CHAT)).toBe(0);
  });
});
