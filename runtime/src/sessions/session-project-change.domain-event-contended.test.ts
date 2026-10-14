import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The 0.3.195 shakedown, abnormality N2/N3, reproduced at the shape the tenant
// reported it in: `session_index.setProject` on a session with NO transcript,
// against a session index at tenant scale, with another PROCESS holding a
// write lock.
//
// The tenant capture, all eight calls in the pod's life:
//
//   res ✓ session_index.setProject 7226ms   -> [event-loop] blocked for 6732ms
//   res ✓ session_index.setProject 6068ms   -> [event-loop] blocked for 5906ms
//   res ✓ session_index.setProject 4595ms   -> [event-loop] blocked for 4362ms
//   res ✓ session_index.setProject 3420ms   -> [event-loop] blocked for 3250ms  (quiet box)
//   ...
//
// The handler's own work is worth milliseconds -- measured here at index scale,
// 25 ms. What costs seconds is the last thing it does: `emitSessionIndexUpdated`
// publishes a domain event, and the bus's first INLINE sink writes it to
// `orchestration.db` with a synchronous INSERT on a connection whose
// `busy_timeout = 5000` is a sleep-retry loop on the event-loop thread. The
// response spans the block because the block is inside the response.
//
// The lock is held from a separate process for the reason
// `session-project-change.initial-contended.test.ts` gives: the write is
// synchronous, so a second connection in this process could never release its
// lock while the thread sat inside the wait.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rows in the fixture index. The tenant's held 5742. */
const INDEX_ROWS = 5_788;
/** Of those, how many already sit on the destination Project. */
const ROWS_ON_PROJECT = 398;
/** How long the competing process holds the write lock. */
const HOLD_MS = 1_500;
/** Ceiling on the block, well under the hold and well over the real work. */
const BLOCK_CEILING_MS = 500;

function lockScript(file: string, marker: string, holdMs: number): string {
  return `
    const { DatabaseSync } = require("node:sqlite");
    const fs = require("node:fs");
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS lock_probe (k TEXT PRIMARY KEY);");
    db.exec("BEGIN IMMEDIATE;");
    db.exec("INSERT OR REPLACE INTO lock_probe (k) VALUES ('held');");
    fs.writeFileSync(${JSON.stringify(marker)}, "held");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
    db.exec("COMMIT;");
    db.close();
  `;
}

/**
 * A `setInterval` cannot fire while the loop is blocked, so the gap between its
 * ticks beyond the interval IS the block -- the same quantity
 * `infra/event-loop-monitor.ts` reports as `[event-loop] blocked for Nms`.
 *
 * Read it through `settle()`, never by stopping the probe the instant the call
 * returns. A loop that was stopped for the WHOLE span dispatched no tick at
 * all, so `worst` is still 0 and only the tick count says what happened -- a
 * ceiling on `worst` alone passes a total stall. Settling lets the overdue tick
 * land and stamp the gap, so both readings are true.
 */
function startLoopLagProbe(checkMs = 25): {
  worst: () => number;
  ticks: () => number;
  settle: () => Promise<void>;
  stop: () => void;
} {
  let worst = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - checkMs;
    last = now;
    ticks += 1;
    if (lag > worst) {
      worst = lag;
    }
  }, checkMs);
  return {
    worst: () => worst,
    ticks: () => ticks,
    /** Let the overdue tick land, then stop, so `worst` carries the block. */
    settle: async () => {
      await sleep(checkMs * 3);
      clearInterval(handle);
    },
    stop: () => clearInterval(handle),
  };
}

const SESSION_KEY = "agent:main:dashboard:no-transcript";

describe("session_index.setProject on a no-transcript session, with a competing writer", () => {
  let root: string;
  let stateDir: string;
  let orchestrationDb: string;
  let holder: ChildProcess | null = null;
  let projectId = "";
  let homeBefore: string | undefined;
  let stateDirBefore: string | undefined;

  let setProject: (sessionKey: string, projectId: string) => Promise<unknown>;
  let teardown: () => void;

  beforeAll(async () => {
    homeBefore = process.env.HOME;
    stateDirBefore = process.env.PLAYER_ONE_STATE_DIR;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "setproject-contended-"));
    stateDir = path.join(root, ".1p");
    fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
    process.env.HOME = root;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    orchestrationDb = path.join(stateDir, "jobs", "orchestration.db");

    const { getOrchestrationDb, setOrchestrationDbPathForTests, closeOrchestrationDb } =
      await import("../player-one-db/orchestration-store.js");
    const { registerDomainEventSink, resetDomainEventBusForTests } = await import("../infra/domain-events/bus.js");
    const { createDomainEventStoreSink } = await import("../infra/domain-events/store.js");
    setOrchestrationDbPathForTests(orchestrationDb);

    const { createProject, setSessionProjectIds } = await import("../projects/store.js");
    const { importChats } = await import("../chat-catalog/store.js");
    type ChatImportEntry = Parameters<typeof importChats>[0][number];
    const { SessionStore, resolveStorePath } = await import("../config/sessions.js");
    const { changeSessionProject } = await import("./session-project-change.js");

    projectId = createProject({ name: "Testing" }).id;
    const seeded: ChatImportEntry[] = [];
    for (let index = 0; index < INDEX_ROWS; index++) {
      const stamp = new Date(Date.UTC(2026, 6, 29) + index * 60_000).toISOString();
      seeded.push({
        sessionKey: `agent:main:dashboard:seed-${index}`,
        sessionId: `seed-${index}`,
        agentId: "main",
        title: `seed ${index}`,
        messageCount: 4,
        lastTextAt: stamp,
        createdAt: stamp,
        updatedAt: stamp,
      });
    }
    importChats(seeded);
    setSessionProjectIds(
      seeded.slice(0, ROWS_ON_PROJECT).map((entry) => entry.sessionKey),
      projectId,
    );

    // The moved chat: an index row and a store entry, and NO transcript on
    // disk -- `sessions.create` leaves exactly this, and it is the state every
    // one of the tenant's eight calls was made in.
    const now = new Date().toISOString();
    importChats([
      {
        sessionKey: SESSION_KEY,
        sessionId: "no-transcript-id",
        agentId: "main",
        title: null,
        messageCount: 0,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await SessionStore.upsert(resolveStorePath(undefined, { agentId: "main" }), SESSION_KEY, {
      sessionId: "no-transcript-id",
      updatedAt: Date.now(),
    });

    // The production sink set, minus the ones that reach outside the process.
    // This is the one the bus runs INLINE, first, on the publisher's stack.
    resetDomainEventBusForTests();
    registerDomainEventSink(createDomainEventStoreSink());

    // Open the orchestration connection before any holder exists. A first open
    // is itself a series of writes -- the schema, the version stamp, the
    // open-time repairs -- and this measures the steady state of a gateway
    // that has been up for hours, which is what the tenant capture is.
    getOrchestrationDb();

    setProject = (sessionKey, target) => changeSessionProject(sessionKey, target);
    teardown = () => {
      resetDomainEventBusForTests();
      closeOrchestrationDb();
      setOrchestrationDbPathForTests(null);
    };
  }, 120_000);

  afterAll(() => {
    teardown?.();
    if (homeBefore === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = homeBefore;
    }
    if (stateDirBefore === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = stateDirBefore;
    }
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  beforeEach(() => {
    holder = null;
  });

  afterEach(() => {
    holder?.kill();
    holder = null;
  });

  /** Poll the outbox until the move's event is durably there. */
  async function waitForOutboxEvent(sessionKey: string, timeoutMs: number): Promise<boolean> {
    const { listDomainEventsSince } = await import("../infra/domain-events/store.js");
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const events = await listDomainEventsSince({ limit: 500 });
      if (events.some((entry) => entry.type === "session_index.updated" && entry.entityId === sessionKey)) {
        return true;
      }
      if (Date.now() > deadline) {
        return false;
      }
      await sleep(50);
    }
  }

  async function holdWriteLock(holdMs: number): Promise<void> {
    const marker = `${orchestrationDb}.locked`;
    try {
      fs.rmSync(marker, { force: true });
    } catch {
      // best effort
    }
    holder = spawn(process.execPath, ["-e", lockScript(orchestrationDb, marker, holdMs)], {
      stdio: "ignore",
    });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker)) {
      if (Date.now() > deadline) {
        throw new Error("the lock holder never took its lock");
      }
      if (holder.exitCode !== null) {
        throw new Error(`the lock holder exited early (${holder.exitCode})`);
      }
      await sleep(20);
    }
  }

  it("answers without stopping the event loop, and the event still lands", { timeout: 120_000 }, async () => {
    await holdWriteLock(HOLD_MS);
    const probe = startLoopLagProbe();
    const started = Date.now();
    const change = await setProject(SESSION_KEY, projectId);
    const spent = Date.now() - started;

    // The outbox write is fire-and-forget by design (`dispatch` does not await
    // the bus), so the handler is not the thing that waits. Keep the probe
    // running across the whole contention and the drain after it: this is the
    // window the tenant's readiness probe went unanswered in.
    const landed = await waitForOutboxEvent(SESSION_KEY, HOLD_MS + 20_000);
    await probe.settle();

    fs.writeSync(
      1,
      `[setProject contended] spent=${spent}ms worstBlock=${probe.worst()}ms ticks=${probe.ticks()} landed=${landed}\n`,
    );

    expect(change).not.toBeNull();
    // The response no longer spans the contention. Before the fix this was
    // 1521 ms against a 1500 ms holder -- the tenant's shape exactly.
    expect(spent).toBeLessThan(BLOCK_CEILING_MS);
    // And the loop kept running throughout. Before: 1496 ms, three ticks.
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
    expect(probe.ticks()).toBeGreaterThan(10);
    // Nothing that works today stops: the event is still written, once the
    // competing writer lets go.
    expect(landed).toBe(true);
  });

  it("is milliseconds with no competing writer", { timeout: 120_000 }, async () => {
    const probe = startLoopLagProbe();
    const started = Date.now();
    await setProject(SESSION_KEY, "00000000-0000-0000-0000-000000000000");
    const spent = Date.now() - started;
    await probe.settle();
    fs.writeSync(1, `[setProject quiet] spent=${spent}ms worstBlock=${probe.worst()}ms ticks=${probe.ticks()}\n`);
    expect(spent).toBeLessThan(2_000);
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
  });
});
