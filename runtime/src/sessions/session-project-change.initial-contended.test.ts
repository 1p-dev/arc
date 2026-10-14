import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexSetProjectIds } from "../chat-catalog/session-index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, getSessionProjectId } from "../projects/store.js";
import { assignInitialSessionProject } from "./session-project-change.js";

// The initial Project stamp, measured against a real competing writer.
//
// `1p.db` opens with `PRAGMA busy_timeout = 5000`. That is not a hint: it is
// a sleep-retry loop inside the C call, on the thread that runs the event loop.
// The 193 lane took the REASSIGNMENT path off that wait because the shakedown
// log named it, and left the initial stamp on it because the evidence did not.
// The stamp is the same connection and the same lock: every new chat, every
// forge welcome meeting and every Drive connect walks it, and on this platform
// another PROCESS can hold the WAL single-writer lock -- a CLI invocation, a
// sandboxed runtime principal, an `player-one-vault` wrapper.
//
// Measured on this box against a 1500 ms cross-process holder:
//
//                                    spent   worst loop block   probe ticks
//   sync primitive (the old path)   1503 ms           1478 ms             3
//   assignInitialSessionProject     1521 ms              1 ms            59
//
// 1478 ms of dead loop becomes 1 ms for 18 ms of extra wall time, and the stamp
// lands either way. Three probe ticks in a second and a half is what "the loop
// was gone" looks like; the readiness probe's own timeout is one second.
//
// The lock is held from a SEPARATE PROCESS, for the reason
// `agents/store-busy-timeout.test.ts` gives: these writes are synchronous, so a
// second connection in this process could never release its lock while the
// thread sat inside the wait. The test would deadlock and prove the opposite of
// what it claims.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
 * ticks beyond the interval IS the block -- the same instrument
 * `infra/event-loop-monitor.ts` reports as `[event-loop] blocked for Nms`.
 */
function startLoopLagProbe(checkMs = 25): { worst: () => number; ticks: () => number; stop: () => void } {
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
  return { worst: () => worst, ticks: () => ticks, stop: () => clearInterval(handle) };
}

describe("the initial Project stamp under cross-process contention", () => {
  let root: string;
  let dbFile: string;
  let holder: ChildProcess | null = null;
  let projectId: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "assign-initial-project-"));
    dbFile = path.join(root, "1p.db");
    setPlayerOneDbPathForTests(dbFile);
    // Open and migrate before the holder exists: a first open is itself a
    // series of writes, and this is about the steady-state stamp.
    projectId = createProject({ name: "Contended" }).id;
  });

  afterEach(() => {
    holder?.kill();
    holder = null;
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /** Start the holder and return once its lock is genuinely taken. */
  async function holdWriteLock(holdMs: number): Promise<void> {
    const marker = `${dbFile}.locked`;
    holder = spawn(process.execPath, ["-e", lockScript(dbFile, marker, holdMs)], { stdio: "ignore" });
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

  it("RED: the synchronous primitive stops the event loop for the whole contention", async () => {
    await holdWriteLock(1_500);
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    // Exactly how the initial stamp reached the store before this lane, and
    // still the floor for any caller that cannot `await`. It succeeds -- the
    // holder releases inside the pragma's five seconds -- and that is the
    // point: the write works and the process is dead while it waits.
    sessionIndexSetProjectIds(["agent:main:aa:red"], projectId);
    const spentMs = Date.now() - startedAt;
    await sleep(60);
    probe.stop();

    expect(spentMs).toBeGreaterThan(800);
    // The loop was gone for the whole wait: no timer fired, so no readiness
    // probe could have been answered either.
    expect(probe.worst()).toBeGreaterThan(800);
    expect(probe.ticks()).toBeLessThan(20);
  }, 30_000);

  it("GREEN: assignInitialSessionProject waits out the same contention without blocking the loop", async () => {
    const sessionKey = "agent:main:aa:green";
    await holdWriteLock(1_500);
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    const assignment = await assignInitialSessionProject(sessionKey, projectId);
    const spentMs = Date.now() - startedAt;
    probe.stop();

    expect(assignment.projectId).toBe(projectId);
    expect(assignment.changed).toBe(true);
    // It really waited -- it did not race past the contention.
    expect(spentMs).toBeGreaterThan(900);
    // And the loop kept running the whole time.
    expect(probe.worst()).toBeLessThan(300);
    expect(probe.ticks()).toBeGreaterThan(20);
    // The stamp landed, which is the point of waiting at all.
    expect(getSessionProjectId(sessionKey)).toBe(projectId);
  }, 30_000);

  it("stamps at once when nothing is holding the lock", async () => {
    const sessionKey = "agent:main:aa:uncontended";
    const probe = startLoopLagProbe();
    const startedAt = Date.now();
    await assignInitialSessionProject(sessionKey, projectId);
    const spentMs = Date.now() - startedAt;
    probe.stop();

    expect(spentMs).toBeLessThan(200);
    expect(probe.worst()).toBeLessThan(200);
    expect(getSessionProjectId(sessionKey)).toBe(projectId);
  }, 30_000);

  it("still refuses the arguments it always refused, without touching the store", async () => {
    await expect(assignInitialSessionProject("  ", projectId)).rejects.toThrow("session_key_required");
    await expect(assignInitialSessionProject("agent:main:aa:x", "  ")).rejects.toThrow("project_id_required");
    await expect(assignInitialSessionProject("agent:main:aa:x", "no-such-project")).rejects.toThrow();
    // The refusals are now rejections rather than synchronous throws, so a
    // caller that forgot to await would see none of them. That is the whole
    // reason every call site in this change gained one.
    expect(getSessionProjectId("agent:main:aa:x")).not.toBe(projectId);
  }, 30_000);
});
