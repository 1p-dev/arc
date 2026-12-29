import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  createSessionInputDeliveryService,
  isTurnBatchRow,
  type SessionInputSteerCallbacks,
  TURN_BATCH_MAX_ROWS,
} from "./service.js";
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
    db,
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

describe("a halt during a batch", () => {
  const HALTED_AT = 5_000;

  /** The guard as the halt drives it: a stop at work holds the session, and a halt drops what was queued before it. */
  function haltGuard() {
    const state = { stopping: false, haltedAt: undefined as number | undefined, kept: [] as string[] };
    const preHalt: NonNullable<Deps["preHalt"]> = {
      heldSessions: () => (state.stopping ? [CHAT] : []),
      shouldDrop: (item) => state.haltedAt !== undefined && item.createdAt < state.haltedAt,
      keep: (item) => {
        state.kept.push(item.idempotencyKey);
      },
    };
    return { state, preHalt };
  }

  it("runs none of the batch again once the halt cut its turn, and keeps each message", async () => {
    const { state, preHalt } = haltGuard();
    const runs = fakeRuns({
      end: () => {
        state.haltedAt = HALTED_AT;
        return "fail";
      },
    });
    const harness = createHarness(runs, { preHalt });
    harness.queue([agentRow("a1"), agentRow("a2"), agentRow("a3")]);
    harness.service.start();
    await harness.runUntilEmpty();

    expect(runs.turns).toEqual(["a1"]);
    expect(runs.steers.get(1)?.map((steer) => steer.key)).toEqual(["a2", "a3"]);
    expect(runs.drained).toEqual([]);
    expect(state.kept.toSorted()).toEqual(["a1", "a2", "a3"]);
    for (const key of ["a1", "a2", "a3"]) {
      expect(harness.service.deliveryStatus({ sessionKey: CHAT, idempotencyKey: key }).status).toBe("dropped");
    }
  });

  it("steers no further follower into a turn a stop is cutting, and drops it at the halt", async () => {
    const { state, preHalt } = haltGuard();
    const runs = fakeRuns({
      refuse: () => {
        // The stop begins as the first follower joins, before the second one's worker runs.
        state.stopping = true;
        return false;
      },
    });
    const harness = createHarness(runs, { preHalt });
    const [, , third] = harness.queue([agentRow("a1"), agentRow("a2"), agentRow("a3")]);
    harness.service.start();
    await harness.service.drainNow();
    await harness.service.waitForIdle();

    expect(runs.offers.get(1)).toEqual(["a2"]);
    expect(runs.drained).toEqual(["a2"]);
    expect(harness.store.get(third)?.attempts).toBe(0);
    expect(harness.store.get(third)?.leaseOwner).toBeUndefined();

    state.haltedAt = HALTED_AT;
    state.stopping = false;
    await harness.runUntilEmpty();
    expect(runs.turns).toEqual(["a1"]);
    expect(state.kept).toEqual(["a3"]);
    expect(harness.service.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "a3" }).status).toBe("dropped");
  });
});

/**
 * Each stamp that keeps a row on a turn of its own, as it would sit on a stored row. Some of them can never pass the
 * stored-payload check on a teammate's interrupt row, so the delivery path refuses them anyway; the eligibility rule
 * still names each one, and the table pins every line of it.
 */
const STAMPS: Array<{ name: string; payload?: Record<string, unknown>; input?: Record<string, unknown> }> = [
  { name: "runAuthority", payload: { runAuthority: "owner" } },
  { name: "ownerTurnAuthorized", payload: { ownerTurnAuthorized: true, runDispatchId: "dispatch-1" } },
  { name: "modelOverrideAuthorized", payload: { modelOverrideAuthorized: true } },
  { name: "poolOverrideAuthorized", payload: { poolOverrideAuthorized: true } },
  { name: "steerProvenance", payload: { steerProvenance: { kind: "external_user", origin: "operator" } } },
  { name: "origin", payload: { origin: { provider: "telegram", to: "chat-1" } } },
  { name: "delivery", payload: { delivery: { deliver: true, channel: "telegram", to: "chat-1" } } },
  { name: "consumeOnClaim", payload: { consumeOnClaim: true } },
  { name: "sessionOverrides", input: { sessionOverrides: { thinkingLevel: "high" } } },
  { name: "extraSystemPrompt", input: { extraSystemPrompt: "Answer in French." } },
  { name: "uiResponse", input: { uiResponse: { cardId: "card-1", choice: "yes" } } },
  { name: "isSlashCommand", input: { isSlashCommand: true } },
  { name: "composerAttachments", input: { composerAttachments: [{ type: "image", name: "a.png" }] } },
];

function stampedRow(base: QueuedSessionInput, stamp: (typeof STAMPS)[number]): QueuedSessionInput {
  return {
    ...base,
    payload: {
      ...base.payload,
      ...stamp.payload,
      input: { ...base.payload.input, ...stamp.input } as QueuedSessionInput["payload"]["input"],
    },
  };
}

function plainBatchRow(): QueuedSessionInput {
  const row = agentRow("plain");
  return {
    deliveryId: "delivery-plain",
    sessionKey: CHAT,
    idempotencyKey: row.idempotencyKey,
    inputKind: "user",
    payload: { version: 1, input: row.input, steerMode: "interrupt" },
    attempts: 0,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("rows with a stamp of their own never share a turn", () => {
  it("takes a plain teammate message and refuses each stamp, and a composer row", () => {
    expect(isTurnBatchRow(plainBatchRow())).toBe(true);
    for (const stamp of STAMPS) {
      expect({ stamp: stamp.name, joins: isTurnBatchRow(stampedRow(plainBatchRow(), stamp)) }).toEqual({
        stamp: stamp.name,
        joins: false,
      });
    }
    expect(isTurnBatchRow({ ...plainBatchRow(), composerItem: true, itemKind: "message" })).toBe(false);
    expect(isTurnBatchRow({ ...plainBatchRow(), consumedOnClaim: true })).toBe(false);
    // A present pool key, even with no value, keeps the row single: the rule reads the key, not its value.
    const poolKeyOnly = plainBatchRow();
    expect(
      isTurnBatchRow({
        ...poolKeyOnly,
        payload: { ...poolKeyOnly.payload, poolOverrideAuthorized: undefined } as QueuedSessionInput["payload"],
      }),
    ).toBe(false);
  });

  for (const stamp of STAMPS) {
    it(`keeps a ${stamp.name} row out of the turn before it and takes no follower into its own`, async () => {
      const asFollower = fakeRuns();
      const follower = createHarness(asFollower);
      const [, middle] = follower.queue([agentRow("a1"), agentRow("stamped"), agentRow("a2")]);
      stampStoredRow(follower, middle, stamp);
      follower.service.start();
      await follower.runUntilEmpty();
      expect({ stamp: stamp.name, offers: [...asFollower.offers.values()].flat() }).toEqual({
        stamp: stamp.name,
        offers: [],
      });

      const asHead = fakeRuns();
      const head = createHarness(asHead);
      const [first] = head.queue([agentRow("stamped"), agentRow("a1")]);
      stampStoredRow(head, first, stamp);
      head.service.start();
      await head.runUntilEmpty();
      expect({ stamp: stamp.name, offers: [...asHead.offers.values()].flat() }).toEqual({
        stamp: stamp.name,
        offers: [],
      });
    });
  }

  it("reads no composer row behind a head, so the operator's own queue never joins a teammate's turn", () => {
    const runs = fakeRuns();
    const harness = createHarness(runs);
    const [head, after] = harness.queue([agentRow("a1"), agentRow("a2")]);
    const composer = harness.service.enqueueComposerMessage({
      delivery: {
        sessionKey: CHAT,
        idempotencyKey: "composer-1",
        input: {
          kind: "user",
          text: "Looks like a teammate's word",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:subagent:x" },
        },
      },
      steerMode: "interrupt",
    });
    expect(composer.status).toBe("queued");
    expect(harness.store.get(composer.deliveryId)?.composerItem).toBe(true);
    expect(
      harness.store.listQueuedAfter({ sessionKey: CHAT, afterDeliveryId: head, limit: 9 }).map((row) => row.deliveryId),
    ).toEqual([after]);
  });
});

/**
 * A message sent on behalf of a scheduled job: its provenance names the job, or the maker the runtime stamped as it
 * fired. Its own turn reads them (`agents/turn-origin.ts`), so it never joins another's turn.
 */
const SCHEDULED_JOB_STAMPS: Array<{ name: string; provenance: Partial<InputProvenance> }> = [
  { name: "scheduledJobs", provenance: { scheduledJobs: ["job-1"] } },
  {
    name: "scheduledJobMakers",
    provenance: { scheduledJobMakers: { "job-1": { makerSessionKey: "agent:main:telegram:group:g1" } } },
  },
];

function provenanceRow(key: string, provenance: Partial<InputProvenance>) {
  const row = agentRow(key);
  return { ...row, input: { ...row.input, inputProvenance: { ...row.input.inputProvenance, ...provenance } } };
}

describe("a message sent on behalf of a scheduled job keeps its own turn", () => {
  it("refuses a row with either scheduled-job stamp, even a key with no value", () => {
    const plain = plainBatchRow();
    expect(isTurnBatchRow(plain)).toBe(true);
    const provenance = plain.payload.input.kind === "user" ? plain.payload.input.inputProvenance : undefined;
    for (const stamp of [
      ...SCHEDULED_JOB_STAMPS,
      { name: "scheduledJobs key only", provenance: { scheduledJobs: undefined } },
      { name: "scheduledJobMakers key only", provenance: { scheduledJobMakers: undefined } },
    ]) {
      const row = {
        ...plain,
        payload: {
          ...plain.payload,
          input: { ...plain.payload.input, inputProvenance: { ...provenance, ...stamp.provenance } },
        },
      } as QueuedSessionInput;
      expect({ stamp: stamp.name, joins: isTurnBatchRow(row) }).toEqual({ stamp: stamp.name, joins: false });
    }
  });

  for (const stamp of SCHEDULED_JOB_STAMPS) {
    it(`gives a ${stamp.name} follower a turn of its own, and a ${stamp.name} head takes no follower`, async () => {
      const asFollower = fakeRuns();
      const follower = createHarness(asFollower);
      follower.queue([agentRow("a1"), provenanceRow("job-message", stamp.provenance), agentRow("a2")]);
      follower.service.start();
      await follower.runUntilEmpty();
      expect(asFollower.turns).toEqual(["a1", "job-message", "a2"]);
      expect([...asFollower.offers.values()].flat()).toEqual([]);

      // The plain row after the stamped head still starts a batch of its own, so the head's empty turn is the rule.
      const asHead = fakeRuns();
      const head = createHarness(asHead);
      head.queue([provenanceRow("job-message", stamp.provenance), agentRow("a1"), agentRow("a2")]);
      head.service.start();
      await head.runUntilEmpty();
      expect(asHead.turns).toEqual(["job-message", "a1"]);
      expect(asHead.offers.get(1)).toEqual([]);
      expect(asHead.offers.get(2)).toEqual(["a2"]);
      expect(asHead.drained).toEqual(["a2"]);
    });
  }
});

describe("a follower joins only a turn whose first row has the same origin", () => {
  it("keeps outside rows of different origins apart, and batches rows that both carry none", async () => {
    const runs = fakeRuns();
    const harness = createHarness(runs);
    harness.queue([
      provenanceRow("direct-1", { origin: "direct" }),
      provenanceRow("remote-1", { origin: "remote" }),
      provenanceRow("direct-2", { origin: "direct" }),
      agentRow("none-1"),
      agentRow("none-2"),
    ]);
    harness.service.start();
    await harness.runUntilEmpty();
    // Every one of them is outside, so a trust-side check alone would put all four after the first into its turn.
    expect(runs.turns).toEqual(["direct-1", "remote-1", "direct-2", "none-1"]);
    expect([1, 2, 3].map((run) => runs.offers.get(run))).toEqual([[], [], []]);
    expect(runs.offers.get(4)).toEqual(["none-2"]);
    expect(runs.drained).toEqual(["none-2"]);
  });

  it("batches rows of one outside origin", async () => {
    const runs = fakeRuns();
    const harness = createHarness(runs);
    harness.queue([provenanceRow("remote-1", { origin: "remote" }), provenanceRow("remote-2", { origin: "remote" })]);
    harness.service.start();
    await harness.runUntilEmpty();
    expect(runs.turns).toEqual(["remote-1"]);
    expect(runs.offers.get(1)).toEqual(["remote-2"]);
  });
});

/** Write a stamp onto a queued row's stored payload, as a row queued with it would hold it. */
function stampStoredRow(
  harness: ReturnType<typeof createHarness>,
  deliveryId: string | undefined,
  stamp: (typeof STAMPS)[number],
): void {
  const row = deliveryId ? harness.store.get(deliveryId) : undefined;
  if (!row || !deliveryId) {
    throw new Error("stamped row was not queued");
  }
  const stamped = stampedRow(row, stamp);
  harness.db
    .prepare("UPDATE session_input_queue SET payload_json = ? WHERE delivery_id = ?")
    .run(JSON.stringify(stamped.payload), deliveryId);
}
