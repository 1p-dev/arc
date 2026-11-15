import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import {
  holdWriteLockFromAnotherProcess,
  reportMeasurement,
  startLoopHoldProbe,
  type WriteLockHolder,
} from "../../player-one-db/contended-write.test-helpers.js";
import {
  closeRoutingStore,
  deleteSessionRoutingRows,
  getSessionRoute,
  maintainRoutingStore,
  maintainRoutingStoreAsync,
  ROUTING_DB_BUSY_TIMEOUT_MS,
  setRoutingDbPathForTests,
  setSessionRoute,
} from "./store.js";

/**
 * `routing.db` is the store this lane could PROVE cross-process contention on
 * rather than infer it.
 *
 * Traced with a `node:sqlite` interposer loaded into the CLI with `--require`,
 * a plain `1p models list` opens `<state>/routing.db` read-write and runs
 * `INSERT INTO routing_settings`. So the competing writer here is not a
 * hypothetical: it is the command an operator or an agent runs, against a
 * running gateway, on the same file. The store's own comment at `open()` said
 * as much when the pragma was added (#563) -- "a CLI command against a running
 * runtime" -- and the pragma is what turns that moment into a stopped process.
 *
 * The lock is taken from a SEPARATE PROCESS because these writes are
 * synchronous: a second connection in this process could never release its
 * lock while the thread sat inside the wait.
 */

const HOLD_MS = 1_500;

/**
 * The longest the loop may be held while a write waits. Well under `HOLD_MS`,
 * so a wait inside the C call cannot pass, and far over the few milliseconds a
 * cooperative wait holds it for.
 */
const BLOCK_CEILING_MS = 400;

describe("routing.db writes under cross-process contention", () => {
  let root: string;
  let dbFile: string;
  let holder: WriteLockHolder | null = null;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-contended-"));
    dbFile = path.join(root, "routing.db");
    setRoutingDbPathForTests(dbFile);
    // Open and migrate before the holder exists: the first open is itself a
    // series of writes, and this measures the steady-state statement.
    await setSessionRoute("agent:main:warmup", { list: "fast" });
  });

  afterEach(() => {
    holder?.stop();
    holder = null;
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("CONTROL: the same statement on the pragma stops the loop", { timeout: 60_000 }, async () => {
    // The instrument, proved able to fail: what `routing.session.set` did on
    // every call before this lane.
    //
    // Driven as the raw statement on the store's own connection, because
    // there is deliberately no synchronous twin left to measure. A twin moves
    // the seam every double of a module names -- four gateway tests found
    // that the hard way on the external-user stamp -- so the pair was folded
    // into one asynchronous export and the RED arm became the statement
    // itself.
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    const started = Date.now();
    let threw: unknown;
    try {
      // A second connection to the same file, opened exactly as `open()`
      // opens the store's: WAL, and the same busy timeout. The store exports
      // no database handle, and it should not grow one just to be measured.
      const sqlite = requireNodeSqlite();
      const control = new sqlite.DatabaseSync(dbFile);
      try {
        control.exec(`PRAGMA busy_timeout = ${ROUTING_DB_BUSY_TIMEOUT_MS};`);
        control.exec("PRAGMA journal_mode = WAL;");
        control
          .prepare(
            `INSERT INTO routing_sessions (session_key, use_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(session_key) DO UPDATE SET use_json = excluded.use_json, updated_at = excluded.updated_at`,
          )
          .run("agent:main:control", JSON.stringify({ list: "fast" }), Date.now());
      } finally {
        control.close();
      }
    } catch (error) {
      threw = error;
    }
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("the raw route upsert on the pragma CONTROL", {
      spent,
      held: probe.worstHoldMs(),
      lag: probe.worstLagMs(),
      threw: threw ? "yes" : "no",
    });

    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    // SQLite sleeps through the wait rather than spinning, and the probe still
    // counts it as held: the instrument sees the defect this file is for.
    expect(probe.worstHoldMs()).toBeGreaterThan(HOLD_MS / 2);
  });

  it("setSessionRoute waits it out without stopping the loop", { timeout: 60_000 }, async () => {
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    const started = Date.now();
    await setSessionRoute("agent:main:contended", { list: "fast" });
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("setSessionRoute", { spent, held: probe.worstHoldMs(), lag: probe.worstLagMs() });

    // The route still lands: the tolerance for contention is unchanged.
    expect(getSessionRoute("agent:main:contended")).toBeTruthy();
    expect(spent).toBeGreaterThan(HOLD_MS / 2);
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
  });

  it("deleteSessionRoutingRows waits it out without stopping the loop", { timeout: 60_000 }, async () => {
    await setSessionRoute("agent:main:doomed", { list: "fast" });
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    await deleteSessionRoutingRows("agent:main:doomed");
    await probe.settle();

    reportMeasurement("deleteSessionRoutingRows", { held: probe.worstHoldMs(), lag: probe.worstLagMs() });

    expect(getSessionRoute("agent:main:doomed")).toBeUndefined();
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
  });

  it("CONTROL: the maintenance pass on the pragma stops the loop on its checkpoint", { timeout: 60_000 }, async () => {
    // `maintainRoutingStore` ends in `PRAGMA wal_checkpoint(TRUNCATE)`, which
    // wants the file to itself. On a `setInterval` that is the worst single
    // blocker in this store: a timer callback nothing is waiting for, able to
    // stop the runtime for the whole of the pragma's tolerance.
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    const started = Date.now();
    maintainRoutingStore();
    const spent = Date.now() - started;
    await probe.settle();

    reportMeasurement("maintainRoutingStore CONTROL", {
      spent,
      held: probe.worstHoldMs(),
      lag: probe.worstLagMs(),
    });

    expect(probe.worstHoldMs()).toBeGreaterThan(HOLD_MS / 2);
  });

  it("maintainRoutingStoreAsync keeps the loop alive through the same pass", { timeout: 60_000 }, async () => {
    holder = await holdWriteLockFromAnotherProcess(dbFile, HOLD_MS);
    const probe = startLoopHoldProbe();
    const result = await maintainRoutingStoreAsync();
    await probe.settle();

    reportMeasurement("maintainRoutingStoreAsync", { held: probe.worstHoldMs(), lag: probe.worstLagMs() });

    // The pass still reports its counts: the shape of the answer is unchanged.
    expect(result).toEqual({
      expiredActivations: expect.any(Number),
      sweptSessionRows: expect.any(Number),
      agedUnavailable: expect.any(Number),
    });
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
  });

  it("an unavailable store still refuses rather than reporting success", { timeout: 30_000 }, async () => {
    // The synchronous export throws `routing store unavailable`, and
    // `routing.session.set` answers that as UNAVAILABLE. The first draft of
    // the async twin ran through the fail-open helper, which resolves null,
    // and would have told the caller its route was set when no row exists.
    // A DIRECTORY, not a missing file: `open()` creates missing parents, so a
    // path that does not exist yet opens perfectly well and would prove
    // nothing. SQLite refuses to open a directory as a database.
    const asDirectory = path.join(root, "not-a-database");
    fs.mkdirSync(asDirectory, { recursive: true });
    setRoutingDbPathForTests(asDirectory);
    // The store's open is fail-open by design, so an unavailable store is a
    // rejection from the writer, not a crash at open.
    await expect(setSessionRoute("agent:main:nowhere", { list: "fast" })).rejects.toThrow(/routing store unavailable/);
  });

  it("uncontended writes are unchanged", { timeout: 30_000 }, async () => {
    const probe = startLoopHoldProbe();
    await setSessionRoute("agent:main:quiet", { list: "fast" });
    await maintainRoutingStoreAsync();
    await probe.settle();
    expect(getSessionRoute("agent:main:quiet")).toBeTruthy();
    expect(probe.worstHoldMs()).toBeLessThan(BLOCK_CEILING_MS);
  });
});
