import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  holdWriteLockFromAnotherProcess,
  reportMeasurement,
  startLoopLagProbe,
  type WriteLockHolder,
} from "../player-one-db/contended-write.test-helpers.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  recordExternalUserActivity,
  setChatCatalogDbPathForTests,
} from "./store.js";

/**
 * The per-turn `1p.db` write the 0.3.194 lane named and did not convert.
 *
 * Its LOG: "Every ordinary webchat turn makes one unconditional `1p.db`
 * upsert (`chat-catalog/store.ts:835`, `recordExternalUserActivity`) and 2-6
 * bare `sessions.db` upserts". It converted the `sessions.db` half because
 * that window's evidence named `sessions.db`, and left this one on the pragma.
 * Every inbound external-user message pays it: webchat `chat.send`, the
 * `agent` RPC, a telephone call's first turn.
 */

/** How long the competing process holds the write lock. */
const HOLD_MS = 1_500;

/**
 * The block a busy wait of `HOLD_MS` produces, with room for the scheduler.
 * Well under `HOLD_MS`, so the RED case cannot pass by luck, and well over
 * what a single uncontended upsert costs.
 */
const BLOCK_CEILING_MS = 400;

describe("recordExternalUserActivity under cross-process write contention", () => {
  let root: string;
  let dbFile: string;
  let holder: WriteLockHolder | null = null;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-catalog-contended-"));
    dbFile = path.join(root, "1p.db");
    setChatCatalogDbPathForTests(dbFile);
    // Open and migrate before the holder exists: a first open is itself a
    // series of writes, and this measures the steady-state upsert.
    getChatCatalogDb();
  });

  afterEach(() => {
    holder?.stop();
    holder = null;
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("CONTROL: the synchronous upsert stops the loop for the whole contention", { timeout: 60_000 }, async () => {
    // The shape this file exists to end, driven exactly as every turn drove
    // it before this lane: one synchronous statement on a connection whose
    // `busy_timeout` is 5000, from an `async` handler. Proving the
    // instrument can fail is what makes the GREEN case worth anything.
    //
    // Driven as the raw statement rather than through a synchronous twin,
    // because there is deliberately no twin: a second export moved the seam
    // every existing double of this module names, and four gateway tests
    // recorded "Number of calls: 0" while the real write went past them.
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopLagProbe();
    const started = Date.now();
    let threw: unknown;
    try {
      const at = new Date().toISOString();
      getChatCatalogDb()
        .prepare(
          `INSERT INTO session_index
             (sessionKey, sessionId, agentId, lastExternalUserAt, createdAt, updatedAt)
           VALUES (?, '', ?, ?, ?, ?)
           ON CONFLICT(sessionKey) DO UPDATE SET
             lastExternalUserAt = excluded.lastExternalUserAt,
             updatedAt = excluded.updatedAt`,
        )
        .run("agent:main:control", "main", at, at, at);
    } catch (error) {
      threw = error;
    }
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("the raw upsert on the pragma CONTROL", {
      spent,
      worstBlock: probe.worst(),
      ticks: probe.ticks(),
      threw: threw ? "yes" : "no",
    });

    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    expect(probe.worst()).toBeGreaterThan(HOLD_MS / 2);
    expect(probe.ticks()).toBeLessThan(10);
  });

  it("waits out the competing writer without stopping the event loop", { timeout: 60_000 }, async () => {
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopLagProbe();
    const started = Date.now();
    const activityAt = await recordExternalUserActivity({
      sessionKey: "agent:main:contended",
      agentId: "main",
    });
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("recordExternalUserActivity", {
      spent,
      worstBlock: probe.worst(),
      ticks: probe.ticks(),
    });

    // The stamp still lands: the tolerance for contention is unchanged.
    expect(activityAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const row = getChatCatalogDb()
      .prepare("SELECT lastExternalUserAt FROM session_index WHERE sessionKey = ?")
      .get("agent:main:contended") as { lastExternalUserAt: string } | undefined;
    expect(row?.lastExternalUserAt).toBe(activityAt);
    // It waited for the holder rather than failing fast...
    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    // ...and it waited in JavaScript, not inside the C call.
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
    // A blocked loop cannot dispatch a timer: the tick count is the control
    // that the probe was alive at all, and a readiness probe with it.
    expect(probe.ticks()).toBeGreaterThan(10);
  });

  it("an uncontended stamp is unchanged", { timeout: 30_000 }, async () => {
    const probe = startLoopLagProbe();
    const started = Date.now();
    const activityAt = await recordExternalUserActivity({
      sessionKey: "agent:main:uncontended",
      agentId: "main",
    });
    const spent = Date.now() - started;
    await probe.settle();
    expect(activityAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(spent).toBeLessThan(1_000);
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
  });

  it("a long contention inside the budget still lands, off the loop", { timeout: 60_000 }, async () => {
    // The control that nothing which works today stops. The pragma tolerated
    // 5000 ms of contention and so does the slot, so a 4000 ms holder -- which
    // on the old path meant a 4000 ms stopped process and a failed readiness
    // probe -- still ends in a written row, and now with the loop alive.
    holder = await holdWriteLockFromAnotherProcess(dbFile, 4_000);
    const probe = startLoopLagProbe();
    const activityAt = await recordExternalUserActivity({
      sessionKey: "agent:main:long",
      agentId: "main",
    });
    await probe.settle();

    reportMeasurement("recordExternalUserActivity 4s holder", {
      worstBlock: probe.worst(),
      ticks: probe.ticks(),
    });

    expect(activityAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(probe.worst()).toBeLessThan(BLOCK_CEILING_MS);
    expect(probe.ticks()).toBeGreaterThan(50);
  });
});
