import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  holdWriteLockFromAnotherProcess,
  reportMeasurement,
  startLoopHoldProbe,
  type WriteLockHolder,
} from "../../player-one-db/contended-write.test-helpers.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { appendDomainEvent } from "./store.js";
import type { DomainEvent } from "./types.js";

// The 0.3.195 shakedown's abnormality N2, and the reason it survived four
// event-loop fixes.
//
// `orchestration.db` opens with `PRAGMA busy_timeout = 5000`, which is a
// sleep-retry loop inside the C call on the thread that runs the event loop.
// The 193 lane took `1p.db` off it and the 194 lane took `sessions.db` off
// it; a wrapper for this connection was added and then removed as caller-less,
// on the reading that "no orchestration write is reached from an async caller".
//
// `appendDomainEvent` is that caller, and it is on the write path of EVERY
// mutation in the product: the `sqlite-store` sink is the first INLINE sink on
// the domain-event bus, so `publishDomainEvent` runs this INSERT synchronously,
// on the stack of whichever handler emitted the event. In the 0.3.195 capture
// every one of the eight `session_index.setProject` responses -- on a session
// with no transcript, under load and on a quiet box alike -- is followed on the
// very next line by an `[event-loop] blocked` warning of comparable size.
//
// The lock is held from a SEPARATE PROCESS for the reason
// `player-one-db/contended-write.test-helpers.ts` gives: the write is
// synchronous, so a second connection in this process could never release its
// lock while the thread sat inside the wait.

/** How long the competing process holds the write lock. */
const HOLD_MS = 1_500;

/**
 * The longest the loop may be held while the append waits. Well under
 * `HOLD_MS`, so a wait inside the C call cannot pass, and well over what a
 * single uncontended INSERT costs.
 */
const BLOCK_CEILING_MS = 400;

function event(entityId: string): DomainEvent {
  return {
    type: "session_index.updated",
    scopeKey: "session_index",
    entityType: "session_index",
    entityId,
    createdAt: new Date().toISOString(),
    payload: { action: "project" },
  } as DomainEvent;
}

describe("appendDomainEvent under cross-process write contention", () => {
  let root: string;
  let dbFile: string;
  let holder: WriteLockHolder | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "domain-event-contended-"));
    dbFile = path.join(root, "orchestration.db");
    setOrchestrationDbPathForTests(dbFile);
    // Open and migrate before the holder exists: a first open is itself a
    // series of writes, and this measures the steady-state append.
    void appendDomainEvent(event("warmup"));
  });

  afterEach(() => {
    holder?.stop();
    holder = null;
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("waits out the competing writer without stopping the event loop", { timeout: 60_000 }, async () => {
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    const started = Date.now();
    const seq = await appendDomainEvent(event("contended"));
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("domain-event append", { spent, held: probe.worstHoldMs(), lag: probe.worstLagMs() });

    // The event still lands: the tolerance for contention is unchanged.
    expect(seq).toBeGreaterThan(0);
    // It waited for the holder rather than failing fast...
    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    // ...and it waited in JavaScript, not inside the C call.
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
  });

  it(
    "CONTROL: the same INSERT on the pragma stops the loop for the whole contention",
    { timeout: 60_000 },
    async () => {
      // The shape this file exists to end, driven directly so the instrument is
      // proved able to fail. This is byte-for-byte what `appendDomainEvent` did
      // before the write slot: one synchronous statement on a connection whose
      // `busy_timeout` is 5000, from an `async` caller.
      const { getOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
      const db = getOrchestrationDb();
      holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
      const probe = startLoopHoldProbe();
      const started = Date.now();
      let threw: unknown;
      try {
        db.prepare(
          `INSERT INTO domain_events (type, scopeKey, entityType, entityId, payload, createdAt)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run("session_index.updated", "session_index", "session_index", "control", null, new Date().toISOString());
      } catch (error) {
        threw = error;
      }
      const spent = Date.now() - started;
      await probe.settle();

      reportMeasurement("domain-event append CONTROL", {
        spent,
        held: probe.worstHoldMs(),
        lag: probe.worstLagMs(),
        threw: threw ? "yes" : "no",
      });

      expect(spent).toBeGreaterThan(HOLD_MS / 2);
      // SQLite sleeps through the wait rather than spinning, and the probe
      // still counts it as held: the instrument sees the defect.
      expect(probe.worstHoldMs()).toBeGreaterThan(HOLD_MS / 2);
    },
  );

  it("an uncontended append is unchanged", { timeout: 30_000 }, async () => {
    const probe = startLoopHoldProbe();
    const started = Date.now();
    const seq = await appendDomainEvent(event("uncontended"));
    const spent = Date.now() - started;
    await probe.settle();
    expect(seq).toBeGreaterThan(0);
    expect(spent).toBeLessThan(1_000);
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
  });
});
