import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOpenWaitText,
  decideOpenWaitCheck,
  localLiveness,
  OPEN_WAIT_MAX_AGE_MS,
  OPEN_WAIT_SCAN,
  REPORT_WAIT_MS,
  type CheckedWait,
} from "../agents/open-wait-check.js";
import type { SessionEndRow } from "../agents/session-end-notice.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import type { PendingReason } from "../agents/session-pending-work.js";
import { openJournalDb } from "../journal/database.js";
import { ARC, arcServiceDeps, memoryJournal } from "../journal/journal.test-helpers.js";
import {
  filterStillLatestOpenWaitEntryIds,
  markOpenWaitsEscalated,
  markOpenWaitsTold,
  readOpenWaitMarks,
  readOpenWaits,
  type OpenWait,
} from "../journal/open-waits.js";
import { appendJournalEntry, type JournalServiceDeps } from "../journal/service.js";
import { createJournalStore } from "../journal/store.js";
import { inWriteTransaction } from "../journal/write-entry.js";
import { JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";

/**
 * Open waits nothing will wake, at a run's end (the plan repo
 * open-work-surfaces plan, S2): turned back to the
 * session once, then told to its manager once if its next run ends with them
 * still open, the marks kept in journal.db so a restart neither repeats nor
 * forgets a turn.
 */

const stores = vi.hoisted(() => ({
  db: null as DatabaseSync | null,
  rows: new Map<string, { sessionId?: string }>(),
  trashed: new Set<string>(),
  endpoints: new Map<string, Record<string, unknown>>(),
  requests: new Map<string, { status: string; source: { kind: string; sessionKey?: string } }>(),
  locks: [] as Array<{ resource: string; sessionKey: string }>,
}));

vi.mock("../journal/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../journal/database.js")>()),
  getJournalDb: () => stores.db,
}));
vi.mock("./session-utils.lookup.js", () => ({
  loadSessionEntry: (key: string) => ({ entry: stores.rows.get(key), canonicalKey: key }),
}));
vi.mock("../trash/store.js", () => ({
  isChatGenerationTrashed: (key: string) => stores.trashed.has(key),
}));
vi.mock("../infra/webhook-endpoints.js", () => ({
  getEndpointById: (id: string) => stores.endpoints.get(id) ?? null,
}));
vi.mock("../channels/operator/registry.js", () => ({
  getOperatorRequest: (id: string) => stores.requests.get(id) ?? null,
}));
vi.mock("../locks/store.js", () => ({
  listActiveLockRows: (resource: string) => stores.locks.filter((row) => row.resource === resource),
  isLockClaimHeld: () => true,
}));
vi.mock("./session-end-notices.js", () => ({
  gatewaySessionEndDeps: () => ({ pendingWork: async () => [], readRow: () => undefined }),
}));

import {
  checkOpenWaitsAtRunEnd,
  storeLiveness,
  TASK_APPEAR_GRACE_MS,
  wakeableLiveness,
  type OpenWaitCheckDeps,
} from "./open-wait-check.js";

const DAY = 24 * 60 * 60_000;
const T0 = Date.parse("2026-12-01T09:00:00Z");
const WORKER = ARC.worker1.sessionKey;
const LEAD = ARC.manager.sessionKey;
const WORKER_ROW: SessionEndRow = { spawnedBy: LEAD, label: "worker-one" };

let directory: string | null = null;

beforeEach(() => {
  stores.rows.clear();
  stores.trashed.clear();
  stores.endpoints.clear();
  stores.requests.clear();
  stores.locks = [];
});

afterEach(() => {
  stores.db?.close();
  stores.db = null;
  if (directory) {
    fs.rmSync(directory, { recursive: true, force: true });
    directory = null;
  }
});

function useMemoryJournal(clock: () => number) {
  const { db, store } = memoryJournal();
  stores.db = db;
  return arcServiceDeps(store, clock);
}

async function write(
  deps: JournalServiceDeps,
  raw: Record<string, unknown>,
  sessionKey: string = WORKER,
): Promise<number> {
  const result = await appendJournalEntry(
    {
      sessionKey,
      raw: { kind: "status", scale: "task", urgency: "routine", status: "waiting", note: "waiting", ...raw },
      idemKey: null,
    },
    deps,
  );
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.id;
}

/** The delivered input as the test reads it: its words and its data. */
function inputOf(item: DeliverSessionInputParams): {
  text: string;
  data: Record<string, unknown> & { taskIds: string[] };
} {
  return item.input as unknown as { text: string; data: Record<string, unknown> & { taskIds: string[] } };
}

/** The journal open now; a test that closes it opens another. */
function currentDb(): DatabaseSync {
  if (!stores.db) {
    throw new Error("no journal open");
  }
  return stores.db;
}

function wait(overrides: Partial<CheckedWait> = {}): CheckedWait {
  return {
    entryId: 1,
    at: T0,
    taskId: "T-1",
    project: "proj-build",
    status: "waiting",
    note: "waiting on the gate",
    headline: null,
    waitsOn: null,
    liveness: { alive: false, why: "unnamed" },
    ...overrides,
  };
}

describe("deciding at a run's end", () => {
  const base = { marks: new Map(), pending: [] as PendingReason[], runStartedAt: T0, hasManager: true };

  it("turns back a stale wait never told, and tells the manager nothing yet", () => {
    expect(decideOpenWaitCheck({ ...base, waits: [wait()] })).toEqual({ tell: [wait()], escalate: [] });
  });

  it("leaves a live wait alone", () => {
    expect(decideOpenWaitCheck({ ...base, waits: [wait({ liveness: { alive: true } })] })).toEqual({
      tell: [],
      escalate: [],
    });
  });

  it.each<PendingReason>(["timer", "run below", "command", "queued input", "lock wait"])(
    "says nothing while the session has a %s",
    (reason) => {
      expect(decideOpenWaitCheck({ ...base, waits: [wait()], pending: [reason] })).toEqual({ tell: [], escalate: [] });
    },
  );

  it("tells the manager of a wait told before this run began, once", () => {
    const marks = new Map([[1, { toldAt: T0 - 1, escalatedAt: null }]]);
    expect(decideOpenWaitCheck({ ...base, waits: [wait()], marks })).toEqual({ tell: [], escalate: [wait()] });
    const told = new Map([[1, { toldAt: T0 - 1, escalatedAt: T0 }]]);
    expect(decideOpenWaitCheck({ ...base, waits: [wait()], marks: told })).toEqual({ tell: [], escalate: [] });
  });

  it("does not tell the manager of a turn given after this run began, which the run has not read", () => {
    const marks = new Map([[1, { toldAt: T0 + 1, escalatedAt: null }]]);
    expect(decideOpenWaitCheck({ ...base, waits: [wait()], marks })).toEqual({ tell: [], escalate: [] });
  });

  it("tells no manager when there is none, or the run's start is unknown", () => {
    const marks = new Map([[1, { toldAt: T0 - 1, escalatedAt: null }]]);
    expect(decideOpenWaitCheck({ ...base, waits: [wait()], marks, hasManager: false }).escalate).toEqual([]);
    expect(decideOpenWaitCheck({ ...base, waits: [wait()], marks, runStartedAt: undefined }).escalate).toEqual([]);
  });
});

describe("a wait's liveness", () => {
  const open = (waitsOn: OpenWait["waitsOn"], at = T0): OpenWait => ({ ...wait({ at }), waitsOn });

  it("is stale with nothing named, and for a passed time or a day-old report wait", () => {
    expect(localLiveness(open(null), T0)).toEqual({ alive: false, why: "unnamed" });
    expect(localLiveness(open({ kind: "time", ref: new Date(T0 + 1).toISOString() }), T0)).toEqual({ alive: true });
    expect(localLiveness(open({ kind: "time", ref: new Date(T0).toISOString() }), T0)).toEqual({
      alive: false,
      why: "passed",
    });
    expect(localLiveness(open({ kind: "report", ref: "steady-block" }), T0 + REPORT_WAIT_MS - 1)).toEqual({
      alive: true,
    });
    expect(localLiveness(open({ kind: "report", ref: "steady-block" }), T0 + REPORT_WAIT_MS)).toEqual({
      alive: false,
      why: "stale",
    });
    expect(localLiveness(open({ kind: "lock", ref: "deploy-mai" }), T0)).toBeNull();
  });

  it("reads a session, a run, a question and a lock where they live", () => {
    stores.rows.set("agent:ops:main", { sessionId: "s1" });
    expect(storeLiveness(WORKER, open({ kind: "session", ref: "agent:ops:main" }), T0)).toEqual({ alive: true });
    expect(storeLiveness(WORKER, open({ kind: "session", ref: "agent:gone:main" }), T0)).toMatchObject({
      why: "missing",
    });
    stores.trashed.add("agent:ops:main");
    expect(storeLiveness(WORKER, open({ kind: "session", ref: "agent:ops:main" }), T0)).toMatchObject({
      why: "ended",
    });

    const endpoint = {
      kind: "session_notice",
      target: { sessionKey: WORKER },
      revokedAt: null,
      fireCount: 0,
      expiresAt: T0 + 1,
    };
    stores.endpoints.set("ep-1", endpoint);
    expect(storeLiveness(WORKER, open({ kind: "run", ref: "ep-1" }), T0)).toEqual({ alive: true });
    expect(storeLiveness(ARC.worker2.sessionKey, open({ kind: "run", ref: "ep-1" }), T0)).toMatchObject({
      why: "missing",
    });
    stores.endpoints.set("ep-1", { ...endpoint, fireCount: 1 });
    expect(storeLiveness(WORKER, open({ kind: "run", ref: "ep-1" }), T0)).toMatchObject({ why: "ended" });
    stores.endpoints.set("ep-1", { ...endpoint, expiresAt: T0 });
    expect(storeLiveness(WORKER, open({ kind: "run", ref: "ep-1" }), T0)).toMatchObject({ why: "passed" });

    stores.requests.set("q-1", { status: "pending", source: { kind: "agent", sessionKey: WORKER } });
    expect(storeLiveness(WORKER, open({ kind: "question", ref: "q-1" }), T0)).toEqual({ alive: true });
    stores.requests.set("q-1", { status: "answered", source: { kind: "agent", sessionKey: WORKER } });
    expect(storeLiveness(WORKER, open({ kind: "question", ref: "q-1" }), T0)).toMatchObject({ why: "ended" });

    stores.locks = [{ resource: "deploy-mai", sessionKey: WORKER }];
    expect(storeLiveness(WORKER, open({ kind: "lock", ref: "deploy-mai" }), T0)).toEqual({ alive: true });
    expect(storeLiveness(ARC.worker2.sessionKey, open({ kind: "lock", ref: "deploy-mai" }), T0)).toMatchObject({
      why: "missing",
    });
  });

  it("reads another session's task: alive while open, ended when it ends, missing when nobody wrote it", async () => {
    const deps = useMemoryJournal(() => T0);
    const named = open({ kind: "task", ref: "roll-26b" });
    // Nobody has journaled it yet: a hand-off, alive for an hour after the wait was written, then missing.
    expect(storeLiveness(WORKER, named, T0 + TASK_APPEAR_GRACE_MS - 1)).toEqual({ alive: true });
    expect(storeLiveness(WORKER, named, T0 + TASK_APPEAR_GRACE_MS)).toMatchObject({ why: "missing" });
    await write(deps, { status: "active", taskId: "roll-26b" }, LEAD);
    expect(storeLiveness(WORKER, named, T0)).toEqual({ alive: true });
    await write(deps, { status: "completed", taskId: "roll-26b" }, LEAD);
    expect(storeLiveness(WORKER, named, T0)).toMatchObject({ why: "ended" });
  });
});

describe("a wait whose one wake has been used", () => {
  const named = (waitsOn: OpenWait["waitsOn"]): OpenWait => ({ ...wait({ entryId: 7 }), waitsOn });
  const ON_SESSION = { kind: "session", ref: "agent:ops:main" } as const;

  it.each([
    ["processed", { alive: false, why: "woken" }],
    ["dropped", { alive: false, why: "woken" }],
    ["queued", { alive: true }],
    [undefined, { alive: true }],
  ] as const)("on a session that is still there, with the wake %s", (outcome, expected) => {
    const outcomeOf = vi.fn(() => outcome);
    const liveness = () => ({ alive: true }) as const;
    expect(wakeableLiveness(WORKER, named(ON_SESSION), T0, { liveness, outcomeOf })).toEqual(expected);
    expect(outcomeOf).toHaveBeenCalledWith(WORKER, "wait-ended:7");
  });

  it("keeps the reason of a wait that is stale anyway, and asks nothing for a lock", () => {
    const outcomeOf = vi.fn(() => "processed" as const);
    const gone = () => ({ alive: false, why: "missing" }) as const;
    expect(wakeableLiveness(WORKER, named(ON_SESSION), T0, { liveness: gone, outcomeOf })).toEqual({
      alive: false,
      why: "missing",
    });
    const alive = () => ({ alive: true }) as const;
    const lock = named({ kind: "lock", ref: "deploy" });
    expect(wakeableLiveness(WORKER, lock, T0, { liveness: alive, outcomeOf })).toEqual({ alive: true });
    expect(outcomeOf).not.toHaveBeenCalled();
  });

  it("says so in the turn it gives", () => {
    const text = buildOpenWaitText([wait({ waitsOn: ON_SESSION, liveness: { alive: false, why: "woken" } })]);
    expect(text).toContain('the one wake for what it waits on (session "agent:ops:main") has been used');
  });
});

describe("reading a session's open waits", () => {
  it("keeps its own waiting and blocked entries that are still their task's latest, within a week", async () => {
    let now = T0 - 8 * DAY;
    const deps = useMemoryJournal(() => now);
    await write(deps, { taskId: "T-old" });
    now = T0;
    const waiting = await write(deps, { taskId: "T-wait" });
    const blocked = await write(deps, { taskId: "T-blocked", status: "blocked" });
    await write(deps, { taskId: "T-done" });
    await write(deps, { taskId: "T-done", status: "completed" });
    await write(deps, { taskId: "T-closed-by-lead" });
    await write(deps, { taskId: "T-closed-by-lead", status: "completed" }, LEAD);
    await write(deps, { taskId: "T-active", status: "active" });
    await write(deps, { taskId: "T-other" }, ARC.worker2.sessionKey);

    const open = readOpenWaits(stores.db as DatabaseSync, {
      sessionKey: WORKER,
      nowMs: T0,
      maxAgeMs: OPEN_WAIT_MAX_AGE_MS,
      limit: 20,
    });
    expect(open.map((entry) => [entry.entryId, entry.taskId, entry.status])).toEqual([
      [blocked, "T-blocked", "blocked"],
      [waiting, "T-wait", "waiting"],
    ]);
  });

  it("stops at the limit", async () => {
    const deps = useMemoryJournal(() => T0);
    for (let n = 0; n < 5; n += 1) {
      await write(deps, { taskId: `T-${n}` });
    }
    expect(
      readOpenWaits(stores.db as DatabaseSync, { sessionKey: WORKER, nowMs: T0, maxAgeMs: DAY, limit: 3 }),
    ).toHaveLength(3);
  });

  it("keeps the newer waiting row B when its clock stepped back behind superseded row A", async () => {
    let now = T0;
    const deps = useMemoryJournal(() => now);
    await write(deps, { taskId: "T-clock", note: "old wait A" });
    now = T0 - 5_000;
    const rowB = await write(deps, { taskId: "T-clock", note: "newer wait B" });

    const open = readOpenWaits(stores.db as DatabaseSync, {
      sessionKey: WORKER,
      nowMs: T0,
      maxAgeMs: OPEN_WAIT_MAX_AGE_MS,
      limit: 20,
    });
    expect(open.map((entry) => [entry.entryId, entry.note])).toEqual([[rowB, "newer wait B"]]);
  });
});

describe("the check at a run's end", () => {
  type Harness = { deps: OpenWaitCheckDeps; delivered: DeliverSessionInputParams[]; setNow: (at: number) => void };

  function checker(options: { pending?: PendingReason[]; lead?: SessionEndRow | undefined } = {}): Harness {
    let now = T0;
    const delivered: DeliverSessionInputParams[] = [];
    const db = () => stores.db as DatabaseSync;
    const deps: OpenWaitCheckDeps = {
      now: () => now,
      readOpenWaits: (sessionKey, nowMs) =>
        readOpenWaits(db(), { sessionKey, nowMs, maxAgeMs: OPEN_WAIT_MAX_AGE_MS, limit: OPEN_WAIT_SCAN }),
      liveness: (sessionKey, entry, nowMs) => storeLiveness(sessionKey, entry, nowMs),
      readMarks: (sessionKey, waits) => readOpenWaitMarks(db(), sessionKey, waits),
      markTold: async (sessionKey, entryIds, at) =>
        inWriteTransaction(db(), (handle) => markOpenWaitsTold(handle, { sessionKey, entryIds, at })),
      markEscalated: async (sessionKey, entryIds, at) =>
        inWriteTransaction(db(), (handle) => markOpenWaitsEscalated(handle, { sessionKey, entryIds, at })),
      pendingWork: async () => options.pending ?? [],
      readRow: (key) => (key === LEAD ? ("lead" in options ? options.lead : {}) : undefined),
      deliver: async (params) => {
        delivered.push(params);
      },
      filterStillOpen: (entryIds) => filterStillLatestOpenWaitEntryIds(db(), entryIds),
    };
    return { deps, delivered, setNow: (at) => (now = at) };
  }

  it("turns an unnamed wait back to its session, once, with the task and what to do", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    const entryId = await write(journal, { taskId: "T-1480b818ebe6", headline: "Standing by for mai's report" });
    const { deps, delivered } = checker();

    const first = await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);

    expect(first.tell.map((entry) => entry.entryId)).toEqual([entryId]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      sessionKey: WORKER,
      input: { kind: "system", type: "open-wait", data: { to: "self", entryIds: [entryId] } },
    });
    const text = inputOf(delivered[0]).text;
    expect(text).toContain('task "T-1480b818ebe6", waiting since');
    expect(text).toContain('"Standing by for mai\'s report": it names nothing that will wake you');
    expect(text).toContain("waitsOn");
  });

  it("lists every stale wait of the session in one turn", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    await write(journal, { taskId: "T-a" });
    await write(journal, { taskId: "T-b", status: "blocked" });
    await write(journal, { taskId: "T-named", waitsOn: { kind: "time", ref: new Date(T0 + DAY).toISOString() } });
    const { deps, delivered } = checker();

    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);

    expect(delivered).toHaveLength(1);
    expect(inputOf(delivered[0]).data.taskIds).toEqual(["T-b", "T-a"]);
  });

  it("says nothing of a named wait still open, or while the session has work going", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    stores.locks = [{ resource: "deploy-mai", sessionKey: WORKER }];
    await write(journal, { taskId: "T-lock", waitsOn: { kind: "lock", ref: "deploy-mai" } });
    const named = checker();
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, named.deps);
    expect(named.delivered).toEqual([]);

    await write(journal, { taskId: "T-unnamed" });
    const busy = checker({ pending: ["timer"] });
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, busy.deps);
    expect(busy.delivered).toEqual([]);
  });

  it("turns back a named wait whose thing has ended", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    await write(journal, { taskId: "roll-26b", status: "completed" }, LEAD);
    await write(journal, { taskId: "T-deploy", waitsOn: { kind: "task", ref: "roll-26b" } });
    const { deps, delivered } = checker();

    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);

    expect(inputOf(delivered[0]).text).toContain('what it waits on (task "roll-26b") has ended');
  });

  it("tells the manager once when the session's next run ends with the wait still open", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    const entryId = await write(journal, { taskId: "T-1" });
    const { deps, delivered, setNow } = checker();

    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);
    // The run the turn started began after it was given, and ended with the wait as it was.
    setNow(T0 + 60_000);
    const second = await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 + 1 }, deps);
    setNow(T0 + 120_000);
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 + 61_000 }, deps);

    expect(second.escalate.map((entry) => entry.entryId)).toEqual([entryId]);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toMatchObject({
      sessionKey: LEAD,
      input: { type: "open-wait", rollupKey: `open-wait-up:${WORKER}`, data: { to: "manager", entryIds: [entryId] } },
    });
    const text = inputOf(delivered[1]).text;
    expect(text).toContain(`"worker-one" (${WORKER}), below you`);
    expect(text).toContain(new Date(T0).toISOString());
  });

  it("tells no manager that is gone or halted", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    await write(journal, { taskId: "T-1" });
    for (const lead of [undefined, { haltedAt: T0 - 5 }]) {
      const { deps, delivered, setNow } = checker({ lead });
      await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);
      setNow(T0 + 60_000);
      await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 + 1 }, deps);
      expect(delivered.filter((item) => item.sessionKey === LEAD)).toEqual([]);
    }
  });

  it("is quiet on a named new entry, and goes up, not round again, when the task is unnamed again", async () => {
    let at = T0 - 60_000;
    const journal = useMemoryJournal(() => at);
    await write(journal, { taskId: "T-1" });
    const { deps, delivered, setNow } = checker();
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);

    at = T0 + 10_000;
    await write(journal, { taskId: "T-1", waitsOn: { kind: "time", ref: new Date(T0 + DAY).toISOString() } });
    setNow(T0 + 60_000);
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 + 1 }, deps);
    expect(delivered).toHaveLength(1);

    at = T0 + 70_000;
    const again = await write(journal, { taskId: "T-1", note: "waiting again" });
    setNow(T0 + 120_000);
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 + 61_000 }, deps);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toMatchObject({ sessionKey: LEAD, input: { data: { to: "manager", entryIds: [again] } } });
  });

  // The loop the review of S2 found: marks per entry made every reply with a new unnamed entry a fresh turn.
  it("answers a reply that is another unnamed entry by telling the manager once, then says nothing more", async () => {
    let at = T0 - 60_000;
    const journal = useMemoryJournal(() => at);
    await write(journal, { taskId: "T-1", note: "waiting on Frank" });
    const { deps, delivered, setNow } = checker();
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);

    for (let turn = 1; turn <= 3; turn += 1) {
      at = T0 + turn * 60_000 + 10_000;
      await write(journal, { taskId: "T-1", note: `still waiting on Frank (${turn})` });
      setNow(T0 + turn * 60_000 + 20_000);
      await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 + turn * 60_000 }, deps);
    }

    expect(delivered.map((item) => [item.sessionKey, inputOf(item).data.to])).toEqual([
      [WORKER, "self"],
      [LEAD, "manager"],
    ]);
  });

  it("lists at most 20 waits in one turn, and is not hidden by live waits newer than the stale ones", async () => {
    let at = T0 - 60 * 60_000;
    const journal = useMemoryJournal(() => at);
    for (let n = 0; n < 25; n += 1) {
      await write(journal, { taskId: `T-stale-${n}` });
    }
    at = T0 - 60_000;
    for (let n = 0; n < 30; n += 1) {
      await write(journal, { taskId: `T-live-${n}`, waitsOn: { kind: "time", ref: new Date(T0 + DAY).toISOString() } });
    }
    const { deps, delivered } = checker();
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);

    expect(inputOf(delivered[0]).data.taskIds).toHaveLength(20);
    expect(inputOf(delivered[0]).data.taskIds.every((task) => task.startsWith("T-stale-"))).toBe(true);
  });

  it("never throws: a read that fails is logged and nothing is told", async () => {
    const { deps, delivered } = checker();
    deps.readOpenWaits = () => {
      throw new Error("journal.db is locked");
    };
    await expect(
      checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 }, deps),
    ).resolves.toEqual({ tell: [], escalate: [] });
    expect(delivered).toEqual([]);
  });

  it("keeps its marks across a restart: no second turn, and the manager told on the next run's end", async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "open-wait-"));
    const file = path.join(directory, "journal.db");
    const open = () => {
      stores.db = openJournalDb(file);
      return arcServiceDeps(
        createJournalStore({ db: () => stores.db as DatabaseSync, write: async (run) => run() }),
        () => T0 - 60_000,
      );
    };
    const journal = open();
    const entryId = await write(journal, { taskId: "T-1" });
    const before = checker();
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, before.deps);
    expect(before.delivered).toHaveLength(1);

    // The gateway restarts: the process's memory is gone, the file stays.
    stores.db?.close();
    stores.db = null;
    open();
    const after = checker();
    after.setNow(T0 + 60_000);
    // The same run's end again (boot recovery), then the next run's.
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, after.deps);
    expect(after.delivered).toEqual([]);
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 + 1 }, after.deps);
    expect(after.delivered).toHaveLength(1);
    expect(after.delivered[0]).toMatchObject({ sessionKey: LEAD, input: { data: { entryIds: [entryId] } } });
    expect(
      readOpenWaitMarks(currentDb(), WORKER, [{ entryId, taskId: "T-1", project: "proj-build" }]).get(entryId),
    ).toEqual({
      toldAt: T0,
      escalatedAt: T0 + 60_000,
    });
  });

  it("loses its marks with their entry when the prune deletes it", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    const entryId = await write(journal, { taskId: "T-1" });
    const { deps } = checker();
    await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);
    const db = stores.db as DatabaseSync;
    db.prepare("DELETE FROM journal_entries WHERE id = ?").run(entryId);
    expect(db.prepare("SELECT COUNT(*) AS n FROM journal_wait_checks").get()).toEqual({ n: 0 });
  });

  it("drops a superseded row A when newer row B (waiting, active, or completed) commits before delivery", async () => {
    for (const nextRow of [
      { status: "waiting", waitsOn: { kind: "time", ref: new Date(T0 + DAY).toISOString() }, note: "live wait B" },
      { status: "active", note: "resumed B" },
      { status: "completed", note: "done B" },
    ] as const) {
      let at = T0 - 60_000;
      const journal = useMemoryJournal(() => at);
      const rowA = await write(journal, { taskId: "T-race", note: "old unnamed wait A" });
      const { deps, delivered } = checker();
      deps.pendingWork = async () => {
        // Newer row B commits after readOpenWaits captured row A, before delivery.
        at = T0 - 1_000;
        await write(journal, { taskId: "T-race", ...nextRow });
        return [];
      };

      const result = await checkOpenWaitsAtRunEnd({ sessionKey: WORKER, row: WORKER_ROW, runStartedAt: T0 - 1 }, deps);
      expect(result).toEqual({ tell: [], escalate: [] });
      expect(delivered).toEqual([]);
      expect(
        readOpenWaitMarks(currentDb(), WORKER, [{ entryId: rowA, taskId: "T-race", project: "proj-build" }]).size,
      ).toBe(0);
      stores.db?.close();
      stores.db = null;
    }
  });

  it("passes runStartedAt to pendingWork even when the session row's startedAt already moved to a newer turn", async () => {
    const journal = useMemoryJournal(() => T0 - 60_000);
    await write(journal, { taskId: "T-started-at" });
    const { deps } = checker();
    let seenStartedAt: number | undefined;
    deps.pendingWork = async (_sessionKey, row) => {
      seenStartedAt = row.startedAt;
      return ["queued input"];
    };

    const result = await checkOpenWaitsAtRunEnd(
      { sessionKey: WORKER, row: { ...WORKER_ROW, startedAt: T0 + 5_000 }, runStartedAt: T0 - 30_000 },
      deps,
    );
    expect(seenStartedAt).toBe(T0 - 30_000);
    expect(result).toEqual({ tell: [], escalate: [] });
  });

  it("marks open-wait notices as without owner authority when the writer is a harness, and leaves ordinary sessions unmarked", async () => {
    const harnessKey = "agent:agy-pc:acp:w1";
    const harnessAcpMeta = {
      backend: "acpx",
      agent: "codex",
      runtimeSessionName: "harness-test",
      mode: "persistent" as const,
      state: "idle" as const,
      lastActivityAt: T0,
    };
    const cases: Array<{ label: string; sessionKey: string; row: SessionEndRow; withheld: boolean }> = [
      { label: "ordinary worker", sessionKey: WORKER, row: WORKER_ROW, withheld: false },
      { label: "acp key harness", sessionKey: harnessKey, row: WORKER_ROW, withheld: true },
      { label: "row-acp harness", sessionKey: WORKER, row: { ...WORKER_ROW, acp: harnessAcpMeta }, withheld: true },
    ];
    for (const c of cases) {
      const baseDeps = useMemoryJournal(() => T0 - 60_000);
      const journal: JournalServiceDeps = {
        ...baseDeps,
        identify: (key) =>
          key === harnessKey
            ? {
                sessionKey: harnessKey,
                who: "harness-one",
                managerKey: LEAD,
                rootKey: ARC.main.sessionKey,
                role: "worker",
                teams: ["team-build"],
                arc: ARC.main.sessionKey,
                project: ARC.worker1.project,
              }
            : baseDeps.identify(key),
      };
      await write(journal, { taskId: `task-${c.label.replace(/\s+/g, "-")}` }, c.sessionKey);
      const { deps, delivered, setNow } = checker();

      await checkOpenWaitsAtRunEnd({ sessionKey: c.sessionKey, row: c.row, runStartedAt: T0 - 1 }, deps);
      setNow(T0 + 60_000);
      await checkOpenWaitsAtRunEnd({ sessionKey: c.sessionKey, row: c.row, runStartedAt: T0 + 1 }, deps);

      expect(delivered).toHaveLength(2);
      expect(inputOf(delivered[0]).data.to).toBe("self");
      expect(inputOf(delivered[1]).data.to).toBe("manager");
      expect(inputOf(delivered[0]).data.ownerAuthorityWithheld).toBe(c.withheld ? true : undefined);
      expect(inputOf(delivered[1]).data.ownerAuthorityWithheld).toBe(c.withheld ? true : undefined);
      stores.db?.close();
      stores.db = null;
    }
  });
});

describe("journal.db version 8", () => {
  it("adds the marks table to a version 7 file, keeping its entries", () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "open-wait-v7-"));
    const file = path.join(directory, "journal.db");
    const made = openJournalDb(file);
    made.exec(`
      DROP TABLE journal_wait_checks;
      INSERT INTO journal_entries (id, at, who, session_key, root_key, status, task_id, note, project)
        VALUES (7, 1, 'worker-one', '${WORKER}', 'agent:main:main', 'waiting', 'T-7', 'old', 'proj-build');
      PRAGMA user_version = 7;
    `);
    made.close();
    stores.db = openJournalDb(file);
    expect(stores.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
    expect(stores.db.prepare("SELECT id, note FROM journal_entries").all()).toEqual([{ id: 7, note: "old" }]);
    inWriteTransaction(stores.db, (db) => markOpenWaitsTold(db, { sessionKey: WORKER, entryIds: [7], at: 5 }));
    expect(readOpenWaitMarks(stores.db, WORKER, [{ entryId: 7, taskId: "T-7", project: "proj-build" }]).get(7)).toEqual(
      {
        toldAt: 5,
        escalatedAt: null,
      },
    );
  });
});

describe("the words", () => {
  it("quote what a model wrote, cut to a line, and name the runtime as the sender", () => {
    const text = buildOpenWaitText([
      wait({ headline: null, note: `line one\nline two ${"x".repeat(300)}`, waitsOn: null }),
    ]);
    expect(text).toContain('"line one line two');
    expect(text).toContain("…");
    expect(text).not.toContain("line one\nline two");
    expect(text).toContain("comes from the runtime, not from a person");
  });
});
