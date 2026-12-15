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
import { checkOpenWaitsAtRunEnd, storeLiveness, type OpenWaitCheckDeps } from "../../gateway/open-wait-check.js";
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
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: `sid:${sessionKey}` },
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
  const service = createGatewaySessionInputDeliveryService({
    store,
    now: () => now,
    logger,
    subagent: { waitForRun },
    runFromStoredAuthority,
    filterStillOpenWaits: overrides?.filterStillOpenWaits,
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
    liveness: (sessionKey, wait, nowMs) => storeLiveness(sessionKey, wait, nowMs),
    readMarks: (sessionKey, waits) => readOpenWaitMarks(getJournalDb(), sessionKey, waits),
    markTold: (sessionKey, entryIds, at) =>
      runJournalDbWrite(() =>
        inWriteTransaction(getJournalDb(), (db) => markOpenWaitsTold(db, { sessionKey, entryIds, at })),
      ),
    markEscalated: (sessionKey, entryIds, at) =>
      runJournalDbWrite(() =>
        inWriteTransaction(getJournalDb(), (db) => markOpenWaitsEscalated(db, { sessionKey, entryIds, at })),
      ),
    pendingWork: async () => [],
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

  it("drops a queued run-end open-wait for A when newer stale waiting row B commits, and next check fires only for B (to self, not escalated)", async () => {
    const { service, runFromStoredAuthority } = createService();

    const rowA = await writeJournal(() => now - 60_000, { taskId: "T-race-wait-b", note: "old wait A" });
    const checkDeps = makeOpenWaitDeps(service);
    await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 2_000 },
      checkDeps,
    );

    // Newer unnamed waiting row B commits before A's queued notice is delivered.
    const rowB = await writeJournal(() => now + 5_000, { taskId: "T-race-wait-b", note: "newer wait B" });

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    // Stale notice for A was dropped.
    expect(runFromStoredAuthority).not.toHaveBeenCalled();

    // Wait for async unmark of dropped A so B gets its own first self-tell rather than a false manager escalation.
    await vi.waitFor(() => {
      expect(
        readOpenWaitMarks(getJournalDb(), WORKER, [{ entryId: rowA, taskId: "T-race-wait-b", project: "proj-build" }])
          .size,
      ).toBe(0);
    });

    // Next run end checks B and delivers a self-notice citing ONLY B.
    now += 60_000;
    const second = await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { spawnedBy: LEAD, label: "worker-one" }, runStartedAt: now - 10_000 },
      checkDeps,
    );
    expect(second.tell.map((wait) => wait.entryId)).toEqual([rowB]);
    expect(second.escalate).toEqual([]);

    await service.drainNow();
    await service.waitForIdle();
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
    );
    expect(runFromStoredAuthority.mock.calls[0]?.[0]?.message).not.toContain("old wait A");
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
