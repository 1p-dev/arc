import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { acquireConfigLock } from "../../plugin/src/config-write.js";

// The config write lock: an in-process FIFO turn queue (promise-chain handoff,
// no polling) fronting the cross-process lockfile. The queue exists because at
// boot several writers contend while CPU-heavy warmup starves the event loop;
// 50ms timer polls slipped by seconds per handoff (an 18.8s wait for a no-op
// write on the 0.3.120 boot trace). These tests pin the handoff order, the
// timeout behaviour (a timed-out waiter must not wedge the queue), and the
// cross-process lockfile semantics (fresh = wait, stale = steal).

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

function lockFile(): string {
  return path.join(dir, "openclaw.json.lock");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-lock-"));
  for (const k of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.OPENCLAW_STATE_DIR = dir;
  delete process.env.OPENCLAW_CONFIG_PATH;
  // The turn queue is process-global (globalThis) so it survives the plugin
  // loader's module double-evaluation; reset it so tests don't share a tail.
  delete (globalThis as Record<string, unknown>).__easyConfigLockTurns;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("acquireConfigLock", () => {
  it("hands the lock to concurrent in-process waiters in FIFO order", async () => {
    const order: string[] = [];
    const first = await acquireConfigLock(5000, "first");

    const second = acquireConfigLock(5000, "second").then(async (release) => {
      order.push("second");
      await release();
    });
    const third = acquireConfigLock(5000, "third").then(async (release) => {
      order.push("third");
      await release();
    });

    // Holder still owns the lock; neither waiter may have run.
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);

    await first();
    await Promise.all([second, third]);
    expect(order).toEqual(["second", "third"]);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("rejects a waiter on timeout without wedging the queue behind it", async () => {
    const release = await acquireConfigLock(5000, "holder");

    await expect(acquireConfigLock(80, "impatient")).rejects.toThrow(
      /config write lock is busy/,
    );

    // The timed-out waiter forfeited its turn: the next waiter must still
    // acquire once the holder releases.
    const next = acquireConfigLock(5000, "patient");
    await release();
    const releaseNext = await next;
    expect(fs.existsSync(lockFile())).toBe(true);
    await releaseNext();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("waits behind another process's fresh lockfile until timeout", async () => {
    fs.writeFileSync(lockFile(), "99999 2199-01-01T00:00:00.000Z");
    await expect(acquireConfigLock(150, "cross-process")).rejects.toThrow(
      /config write lock is busy/,
    );
    fs.rmSync(lockFile(), { force: true });
  });

  it("steals a stale lockfile left by a dead process", async () => {
    fs.writeFileSync(lockFile(), "99999 old");
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile(), stale, stale);

    const release = await acquireConfigLock(2000, "stealer");
    expect(fs.readFileSync(lockFile(), "utf-8")).toContain(String(process.pid));
    await release();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("ignores a double release instead of freeing the successor's lock", async () => {
    const releaseFirst = await acquireConfigLock(5000, "first");
    await releaseFirst();

    const releaseSecond = await acquireConfigLock(5000, "second");
    // A second release of the FIRST lock must not unlink the SECOND holder's
    // lockfile (that would let a third writer in while second still writes).
    await releaseFirst();
    expect(fs.existsSync(lockFile())).toBe(true);
    await releaseSecond();
    expect(fs.existsSync(lockFile())).toBe(false);
  });
});
