/**
 * End-to-end `open-wait` and 4-hour `stale-wait` notice delivery through
 * `createGatewaySessionInputDeliveryService` against real SQLite `1p.db` +
 * `journal.db`:
 *
 * 1. Run-end `open-wait`: when waiting row A is enqueued while the session is
 *    busy and a newer row B (waiting, active, or completed) commits before the
 *    queued notice dispatches, the stale notice for A is dropped with a receipt
 *    and never steers or starts a turn; if B is itself a stale wait, the next
 *    check fires for B only (without premature escalation).
 * 2. 4-hour `stale-wait` ("waiting on another session or task with no time set"):
 *    when aged waiting row A is enqueued by `sweepStaleJournalWaits` and a
 *    newer row B (waiting, active, or completed) commits before delivery, the
 *    queued notice for A is dropped; in a multi-wait batch `[A, C]`, C's flag is
 *    cleared so the next sweep delivers a clean notice citing C only.
 * 3. Armed-steer expiry re-check, un-superseded positive control, and fail-closed
 *    retry when the journal read throws.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkOpenWaitsAtRunEnd, wakeableLiveness, type OpenWaitCheckDeps } from "../../gateway/open-wait-check.js";
import {
  sweepStaleJournalWaits,
  type StaleWaitSessionMeta,
  type StaleWaitSweepDeps,
} from "../../gateway/stale-wait-sweep.js";
import { getJournalDb, runJournalDbWrite, setJournalDbPathForTests } from "../../journal/database.js";
import { ARC, arcServiceDeps } from "../../journal/journal.test-helpers.js";
import {
  filterStillLatestOpenWaitEntryIds,
  markOpenWaitsEscalated,
  markOpenWaitsTold,
  markStaleWaitsFlagged,
  readAgedSessionOrTaskWaits,
  readOpenWaitMarks,
  readOpenWaits,
} from "../../journal/open-waits.js";
import { appendJournalEntry, type JournalServiceDeps } from "../../journal/service.js";
import { createJournalStore } from "../../journal/store.js";
import { inWriteTransaction } from "../../journal/write-entry.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { OPEN_WAIT_MAX_AGE_MS, OPEN_WAIT_SCAN } from "../open-wait-check.js";
import { STALE_WAIT_AGE_MS, STALE_WAIT_MAX_AGE_MS, STALE_WAIT_SCAN_LIMIT } from "../stale-wait-check.js";
import { countWaitingSessionInputsForSession, createSessionInputQueueStore } from "./store.js";

const sessionRows = vi.hoisted(() => new Map<string, Record<string, unknown>>());

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: `sid:${sessionKey}`, ...sessionRows.get(sessionKey) },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  steerSystemEntryIntoActiveRun: vi.fn<(...args: unknown[]) => boolean>(() => false),
  steerIntoActiveRun: vi.fn<(...args: unknown[]) => boolean>(() => false),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
  appendInlineUserTurnRejectionSystemEntry: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/system-entry.js")>();
  return {
    ...original,
    appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
  };
});

vi.mock("../../gateway/inline-user-turn-limit.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/inline-user-turn-limit.js")>();
  return {
    ...original,
    appendInlineUserTurnRejectionSystemEntry: mocks.appendInlineUserTurnRejectionSystemEntry,
  };
});

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 13, 19, 49, 0);
const WORKER = ARC.worker1.sessionKey;
const LEAD = ARC.manager.sessionKey;
const ROOT = "agent:main:main";
const PEER_CODER = ARC.worker2.sessionKey;

let scratch = "";
let now = START;
let services: Array<ReturnType<typeof createGatewaySessionInputDeliveryService>> = [];

type GatewayServiceParams = Parameters<typeof createGatewaySessionInputDeliveryService>[0];

function createService(overrides?: {
  runFromStoredAuthority?: GatewayServiceParams["runFromStoredAuthority"];
  waitForRun?: GatewayServiceParams["subagent"]["waitForRun"];
  filterStillOpenWaits?: GatewayServiceParams["filterStillOpenWaits"];
}) {
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const runFromStoredAuthority = vi.fn<GatewayServiceParams["runFromStoredAuthority"]>(
    overrides?.runFromStoredAuthority ?? (async () => ({ runId: "run-1" })),
  );
  const waitForRun = vi.fn<GatewayServiceParams["subagent"]["waitForRun"]>(
    overrides?.waitForRun ?? (async () => ({ status: "ok" as const })),
  );
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  let service!: ReturnType<typeof createGatewaySessionInputDeliveryService>;
  service = createGatewaySessionInputDeliveryService({
    store,
    now: () => now,
    logger,
    subagent: { waitForRun },
    runFromStoredAuthority,
    filterStillOpenWaits: overrides?.filterStillOpenWaits,
    recheckOpenWaits: async (recheckParams) => {
      await checkOpenWaitsAtRunEnd(recheckParams, makeOpenWaitDeps(service));
    },
  });
  services.push(service);
  return { service, store, runFromStoredAuthority, waitForRun, logger };
}

function journalDeps(clock: () => number): JournalServiceDeps {
  return arcServiceDeps(createJournalStore(), clock);
}

async function writeJournal(
  clock: () => number,
  raw: Record<string, unknown>,
  sessionKey: string = WORKER,
): Promise<number> {
  const res = await appendJournalEntry(
    {
      sessionKey,
      raw: { kind: "status", scale: "task", urgency: "routine", status: "waiting", note: "waiting", ...raw },
      idemKey: null,
    },
    journalDeps(clock),
  );
  if (!res.ok) {
    throw new Error(res.message);
  }
  return res.id;
}

function makeOpenWaitDeps(service: ReturnType<typeof createGatewaySessionInputDeliveryService>): OpenWaitCheckDeps {
  return {
    now: () => now,
    readOpenWaits: (sessionKey, nowMs) =>
      readOpenWaits(getJournalDb(), { sessionKey, nowMs, maxAgeMs: OPEN_WAIT_MAX_AGE_MS, limit: OPEN_WAIT_SCAN }),
    liveness: (sessionKey, wait, nowMs) => wakeableLiveness(sessionKey, wait, nowMs),
    readMarks: (sessionKey, waits) => readOpenWaitMarks(getJournalDb(), sessionKey, waits),
    markTold: (sessionKey, entryIds, at) =>
      runJournalDbWrite(() =>
        inWriteTransaction(getJournalDb(), (db) => markOpenWaitsTold(db, { sessionKey, entryIds, at })),
      ),
    markEscalated: (sessionKey, entryIds, at) =>
      runJournalDbWrite(() =>
        inWriteTransaction(getJournalDb(), (db) => markOpenWaitsEscalated(db, { sessionKey, entryIds, at })),
      ),
    pendingWork: async (sessionKey, row) => {
      const queued = countWaitingSessionInputsForSession(getPlayerOneDb(), sessionKey, {
        runStartedAt: row.startedAt ?? now,
        now,
      });
      return queued > 0 ? ["queued input"] : [];
    },
    readRow: (key) => (key === LEAD ? {} : undefined),
    deliver: async (params) => {
      await service.deliver(params);
    },
    filterStillOpen: (entryIds) => filterStillLatestOpenWaitEntryIds(getJournalDb(), entryIds),
  };
}

const LIVE_SESSIONS: Record<string, StaleWaitSessionMeta> = {
  [ROOT]: { canonicalKey: ROOT, row: { label: "Operator" }, trashed: false },
  [LEAD]: {
    canonicalKey: LEAD,
    row: { label: "arc:lead", role: "manager", spawnedBy: ROOT, rootSessionKey: ROOT },
    trashed: false,
  },
  [WORKER]: {
    canonicalKey: WORKER,
    row: { label: "worker-one", role: "worker", spawnedBy: LEAD, rootSessionKey: ROOT },
    trashed: false,
  },
};

function makeStaleSweepDeps(service: ReturnType<typeof createGatewaySessionInputDeliveryService>): StaleWaitSweepDeps {
  return {
    now: () => now,
    readAgedWaits: (nowMs) =>
      readAgedSessionOrTaskWaits(getJournalDb(), {
        nowMs,
        minAgeMs: STALE_WAIT_AGE_MS,
        maxAgeMs: STALE_WAIT_MAX_AGE_MS,
        limit: STALE_WAIT_SCAN_LIMIT,
      }),
    readSession: (key) => LIVE_SESSIONS[key],
    deliver: async (params) => {
      await service.deliver(params);
    },
    markFlagged: (entries, at) =>
      runJournalDbWrite(() => inWriteTransaction(getJournalDb(), (db) => markStaleWaitsFlagged(db, { entries, at }))),
    filterStillOpen: (entryIds) => filterStillLatestOpenWaitEntryIds(getJournalDb(), entryIds),
  };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-open-wait-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setJournalDbPathForTests(path.join(scratch, "journal.db"));
  now = START;
  services = [];
  sessionRows.clear();
  sessionRows.set(WORKER, { spawnedBy: LEAD, label: "worker-one" });
  mocks.loadSessionEntry.mockClear();
  mocks.steerSystemEntryIntoActiveRun.mockReset().mockReturnValue(false);
  mocks.steerIntoActiveRun.mockReset().mockReturnValue(false);
});

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  setJournalDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a wait on a task that is still open", () => {
  it("is turned back to its session once its one wake has been delivered, and not before", async () => {
    const { service, store, runFromStoredAuthority } = createService();
    await writeJournal(() => now - 120_000, { taskId: "T-peer", status: "active", note: "working" }, LEAD);
    const entryId = await writeJournal(() => now - 60_000, {
      taskId: "T-waits",
      note: "waiting for the peer",
      waitsOn: { kind: "task", ref: "T-peer" },
    });
    const checkDeps = makeOpenWaitDeps(service);
    const endOfRun = () =>
      checkOpenWaitsAtRunEnd(
        { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 2_000 },
        checkDeps,
      );
    expect((await endOfRun()).tell).toEqual([]);

    await service.deliver({
      sessionKey: WORKER,
      idempotencyKey: `wait-ended:${entryId}`,
      input: { kind: "system", type: "wait-ended", text: "The wait ended." },
    });
    expect((await endOfRun()).tell).toEqual([]);
    service.start();
    await service.drainNow();
    await service.waitForIdle();
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(store.countQueued()).toBe(0);

    now += 60_000;
    expect((await endOfRun()).tell.map((wait) => [wait.entryId, wait.liveness])).toEqual([
      [entryId, { alive: false, why: "woken" }],
    ]);
  });
});

describe("open-wait and 4h stale-wait pre-delivery superseding guard", () => {
  it.each([
    { label: "active", raw: { status: "active", note: "now active B" } },
    { label: "completed", raw: { status: "completed", note: "closed B" } },
    {
      label: "waiting (live time)",
      raw: {
        status: "waiting",
        note: "waiting B",
        waitsOn: { kind: "time", ref: new Date(START + DAY).toISOString() },
      },
    },
  ])(
    "drops a queued run-end open-wait notice for row A when newer row B ($label) commits before dispatch",
    async ({ raw }) => {
      const { service, store, runFromStoredAuthority, logger } = createService();

      // Waiting row A committed; run-end check runs before newer row B and queues open-wait for A.
      await writeJournal(() => now - 60_000, { taskId: "T-race-1", note: "old wait A" });
      const checkDeps = makeOpenWaitDeps(service);
      const first = await checkOpenWaitsAtRunEnd(
        { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 2_000 },
        checkDeps,
      );
      expect(first.tell).toHaveLength(1);
      expect(store.countQueued()).toBe(1);

      // Newer row B commits while the queued open-wait notice waits behind an in-flight turn.
      await writeJournal(() => now + 5_000, { taskId: "T-race-1", ...raw });

      // Drain: the queued open-wait notice citing superseded row A must be dropped without steering or running a turn.
      service.start();
      await service.drainNow();
      await service.waitForIdle();

      expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalled();
      expect(runFromStoredAuthority).not.toHaveBeenCalled();
      expect(store.countQueued()).toBe(0);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("reason=superseded-open-wait"));

      // Next run end sees only B's state and fires nothing.
      now += 60_000;
      const second = await checkOpenWaitsAtRunEnd(
        { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 10_000 },
        checkDeps,
      );
      expect(second).toEqual({ tell: [], escalate: [] });
      expect(runFromStoredAuthority).not.toHaveBeenCalled();
    },
  );

  it("drops N1 for A when run 2 writes newer stale wait B and ends with N1 still queued, then tells B automatically with no further run end", async () => {
    const { service, store, runFromStoredAuthority, logger } = createService();

    // Run 1 ends with stale wait A -> N1 is queued in session_input_queue.
    const rowA = await writeJournal(() => now - 60_000, { taskId: "T-race-wait-b", note: "old wait A" });
    const checkDeps = makeOpenWaitDeps(service);
    const run1 = await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 2_000 },
      checkDeps,
    );
    expect(run1.tell.map((wait) => wait.entryId)).toEqual([rowA]);
    expect(store.countQueued()).toBe(1);

    // Run 2 runs ahead of N1, writes newer unnamed waiting row B for the same task, and ends while N1 is still queued.
    now += 5_000;
    const rowB = await writeJournal(() => now, { taskId: "T-race-wait-b", note: "newer wait B" });
    const run2 = await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 1_000 },
      checkDeps,
    );
    // Run 2's end saw N1 queued as pending work, so it told nothing.
    expect(run2).toEqual({ tell: [], escalate: [] });

    // No Run 3 follows: draining drops N1, clears A's undelivered mark, and re-checks automatically so B is told to self (not escalated).
    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("reason=superseded-open-wait"));
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(runFromStoredAuthority).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: WORKER,
        message: expect.stringContaining("newer wait B"),
      }),
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(AbortSignal),
    );
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.message).not.toContain("old wait A");
    expect(
      readOpenWaitMarks(getJournalDb(), WORKER, [
        { entryId: rowB, taskId: "T-race-wait-b", project: "proj-build" },
      ]).get(rowB),
    ).toMatchObject({ escalatedAt: null });
  });

  it("drops a partial two-wait notice [X, Y] when run 2 closes X while Y stays open, then tells Y only with no further run end", async () => {
    const { service, runFromStoredAuthority } = createService();

    // Run 1 ends with two stale waits X and Y -> N1 ([X, Y]) is queued.
    await writeJournal(() => now - 60_000, { taskId: "T-partial-x", note: "wait X" });
    await writeJournal(() => now - 50_000, { taskId: "T-partial-y", note: "wait Y" });
    const checkDeps = makeOpenWaitDeps(service);
    const run1 = await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 2_000 },
      checkDeps,
    );
    expect(run1.tell.map((wait) => wait.taskId)).toEqual(["T-partial-y", "T-partial-x"]);

    // Run 2 closes X while Y stays open, and ends while N1 is still queued -> tells nothing.
    now += 5_000;
    await writeJournal(() => now, { taskId: "T-partial-x", status: "completed", note: "closed X" });
    const run2 = await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 1_000 },
      checkDeps,
    );
    expect(run2).toEqual({ tell: [], escalate: [] });

    // Draining drops N1 ([X, Y]) and automatically re-tells Y only, with no mention of X.
    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.sessionKey).toBe(WORKER);
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.message).toContain("T-partial-y");
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.message).not.toContain("T-partial-x");
  });

  it("drops a partial manager escalation [X, Y] when X closes while Y stays open, then re-escalates Y only", async () => {
    const { service, runFromStoredAuthority } = createService();

    const rowX = await writeJournal(() => now - 120_000, { taskId: "T-esc-x", note: "wait X" });
    const rowY = await writeJournal(() => now - 110_000, { taskId: "T-esc-y", note: "wait Y" });
    // Pretend both were already told before the worker's previous run began.
    await runJournalDbWrite(() =>
      inWriteTransaction(getJournalDb(), (db) =>
        markOpenWaitsTold(db, { sessionKey: WORKER, entryIds: [rowX, rowY], at: now - 60_000 }),
      ),
    );
    sessionRows.set(WORKER, { spawnedBy: LEAD, label: "worker-one", startedAt: now - 10_000 });
    const checkDeps = makeOpenWaitDeps(service);
    const esc = await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 10_000 },
      checkDeps,
    );
    expect(esc.escalate.map((wait) => wait.taskId)).toEqual(["T-esc-y", "T-esc-x"]);

    // Close X before the manager's queued escalation dispatches.
    now += 5_000;
    await writeJournal(() => now, { taskId: "T-esc-x", status: "completed", note: "closed X" });

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.sessionKey).toBe(LEAD);
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.message).toContain("T-esc-y");
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.message).not.toContain("T-esc-x");
  });

  it.each([
    { label: "completed", raw: { status: "completed", note: "closed 43s before dispatch" } },
    { label: "active", raw: { status: "active", note: "resumed work" } },
    {
      label: "waiting (time)",
      raw: {
        status: "waiting",
        note: "now timed",
        waitsOn: { kind: "time", ref: new Date(START + DAY).toISOString() },
      },
    },
    {
      label: "waiting (fresh session)",
      raw: { status: "waiting", note: "fresh wait", waitsOn: { kind: "session", ref: PEER_CODER } },
    },
  ])(
    "drops a queued 4-hour stale-wait notice for row A when newer row B ($label) commits before dispatch",
    async ({ raw }) => {
      const { service, store, runFromStoredAuthority, logger } = createService();

      // Aged (>4h) session wait row A is swept and queued for lead + operator.
      await writeJournal(() => now - 5 * HOUR, {
        taskId: "T-stale-race",
        note: "aged wait A",
        waitsOn: { kind: "session", ref: PEER_CODER },
      });
      const sweepDeps = makeStaleSweepDeps(service);
      const swept = await sweepStaleJournalWaits(sweepDeps);
      expect(swept.deliveredTurns).toBe(2);
      expect(store.countQueued()).toBe(2);

      // Newer row B commits before the queued 4-hour notices are drained (e.g. 43s before operator chat finishes its turn).
      await writeJournal(() => now + 5_000, { taskId: "T-stale-race", ...raw }, LEAD);

      service.start();
      await service.drainNow();
      await service.waitForIdle();

      expect(mocks.steerSystemEntryIntoActiveRun).not.toHaveBeenCalled();
      expect(runFromStoredAuthority).not.toHaveBeenCalled();
      expect(store.countQueued()).toBe(0);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("reason=superseded-open-wait"));
    },
  );

  it("drops a batched 4-hour stale-wait notice [A, C] when A closes, clears C's flag, and next sweep delivers C only", async () => {
    const { service, runFromStoredAuthority } = createService();

    await writeJournal(() => now - 5 * HOUR, {
      taskId: "T-batch-closed",
      note: "aged A",
      waitsOn: { kind: "session", ref: PEER_CODER },
    });
    const rowC = await writeJournal(() => now - 6 * HOUR, {
      taskId: "T-batch-still-open",
      note: "aged C",
      waitsOn: { kind: "session", ref: PEER_CODER },
    });

    const sweepDeps = makeStaleSweepDeps(service);
    const first = await sweepStaleJournalWaits(sweepDeps);
    expect(first.flaggedEntries).toBe(2);

    // Close A before the queued batch dispatches.
    await writeJournal(() => now + 5_000, { taskId: "T-batch-closed", status: "completed", note: "done A" }, LEAD);

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    expect(runFromStoredAuthority).not.toHaveBeenCalled();

    // C's flag is cleared asynchronously so the next sweep flags ONLY C.
    await vi.waitFor(() => {
      const row = getJournalDb().prepare("SELECT entry_id FROM journal_stale_wait_flags WHERE entry_id = ?").get(rowC);
      expect(row).toBeUndefined();
    });

    now += 15 * 60_000;
    const second = await sweepStaleJournalWaits(sweepDeps);
    expect(second.flaggedEntries).toBe(1);
    await service.drainNow();
    await service.waitForIdle();

    expect(runFromStoredAuthority).toHaveBeenCalledTimes(2); // lead + operator
    for (const call of runFromStoredAuthority.mock.calls) {
      expect(call[0]?.message).toContain("T-batch-still-open");
      expect(call[0]?.message).not.toContain("T-batch-closed");
    }
  });

  it("re-checks before runTurn if a superseding entry commits while an armed steer waits", async () => {
    const { service, runFromStoredAuthority } = createService();

    await writeJournal(() => now - 60_000, { taskId: "T-armed-race", note: "old wait A" });
    await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 2_000 },
      makeOpenWaitDeps(service),
    );

    let expireArmed!: () => void;
    mocks.steerSystemEntryIntoActiveRun.mockImplementation((_sessionId, _entry, opts) => {
      const nextRun = (opts as { nextRun?: { onArmed?: () => void; onExpired?: () => void } }).nextRun;
      if (!nextRun?.onArmed || !nextRun.onExpired) {
        return false;
      }
      nextRun.onArmed();
      expireArmed = nextRun.onExpired;
      return true;
    });

    service.start();
    await service.drainNow();
    await vi.waitFor(() => expect(expireArmed).toBeDefined());

    // Newer completed row B commits while the armed steer waits.
    await writeJournal(() => now + 5_000, { taskId: "T-armed-race", status: "completed", note: "done B" });
    expireArmed();
    await service.waitForIdle();

    expect(runFromStoredAuthority).not.toHaveBeenCalled();
  });

  it("delivers un-superseded open-wait and 4-hour stale-wait notices normally and fails closed on check error", async () => {
    let shouldThrow = true;
    const { service, runFromStoredAuthority, logger } = createService({
      filterStillOpenWaits: (ids) => {
        if (shouldThrow) {
          throw new Error("journal busy");
        }
        return filterStillLatestOpenWaitEntryIds(getJournalDb(), ids);
      },
    });

    await writeJournal(() => now - 60_000, { taskId: "T-still-open", note: "still waiting" });
    await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 2_000 },
      makeOpenWaitDeps(service),
    );

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("session input pre-delivery check failed"));

    shouldThrow = false;
    now += 2_000;
    await service.drainNow();
    await service.waitForIdle();
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.message).toContain("T-still-open");
  });
});
