import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFileLockStateForTest, resolveFileLockPath } from "../plugin-sdk/file-lock.js";
import * as io from "./io.js";
import { clearConfigCache, clearConfigSnapshotCache, clearRuntimeConfigSnapshot } from "./io.js";
import { acquireConfigLock, CONFIG_MUTATION_ATTEMPTS, mutateConfigFile, SKIP_WRITE } from "./mutate.js";
import * as writeTransaction from "./write-transaction.js";

// The config write lock: an in-process FIFO turn queue (promise-chain handoff,
// no polling) fronting the shared hard-link owner-file protocol. The queue exists because at
// boot several writers contend while CPU-heavy warmup starves the event loop;
// 50ms timer polls slipped by seconds per handoff (an 18.8s wait for a no-op
// write on the 0.3.120 boot trace). These tests pin the handoff order, the
// timeout behaviour (a timed-out waiter must not wedge the queue), and the
// plugin-shaped/core lease interoperability.

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

function configPath(): string {
  return path.join(dir, "1p.json");
}

function lockFile(): string {
  return resolveFileLockPath(fs.realpathSync(configPath()));
}

function lockOwner(pid: number, generation: string): Record<string, unknown> {
  return {
    version: 2,
    generation,
    hostname: os.hostname(),
    pid,
    processStartTime: null,
    createdAt: Date.now(),
  };
}

function legacyLockFile(): string {
  return `${fs.realpathSync(configPath())}.lock`;
}

function snapshotPersistedFiles(): Record<string, string> {
  const entries: Array<[string, string]> = [];
  const visit = (directory: string): void => {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, dirent.name);
      const relative = path.relative(dir, absolute);
      if (dirent.isDirectory()) {
        entries.push([`${relative}/`, "<dir>"]);
        visit(absolute);
      } else if (dirent.isFile()) {
        entries.push([relative, fs.readFileSync(absolute).toString("base64")]);
      }
    }
  };
  visit(dir);
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

function resetConfigRuntime(): void {
  io.setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
}

beforeEach(() => {
  resetConfigRuntime();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-lock-"));
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  fs.writeFileSync(configPath(), "{}\n", "utf-8");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetFileLockStateForTest();
  resetConfigRuntime();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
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
    await Promise.resolve();
    expect(order).toEqual([]);

    await first();
    await Promise.all([second, third]);
    expect(order).toEqual(["second", "third"]);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("queues waiters in call order even when an earlier caller's path lookup is the slower one", async () => {
    // The flake behind run 36322271726: a waiter's place in the queue was taken
    // after an asynchronous realpath, so two callers whose lookups finished in
    // the other order swapped places. The queue position is now taken in the
    // call itself. Pinned by making the FIRST waiter's lookup finish last.
    const realRealpath = fs.promises.realpath.bind(fs.promises);
    let slowNext = false;
    const slowFirst = vi.spyOn(fs.promises, "realpath").mockImplementation((async (
      ...args: Parameters<typeof realRealpath>
    ) => {
      if (slowNext) {
        slowNext = false;
        for (let turn = 0; turn < 200; turn += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      return await realRealpath(...args);
    }) as never);
    try {
      const order: string[] = [];
      const first = await acquireConfigLock(5000, "first");
      // The next lookup is the second waiter's own, and it finishes last.
      slowNext = true;
      const second = acquireConfigLock(5000, "second").then(async (release) => {
        order.push("second");
        await release();
      });
      const third = acquireConfigLock(5000, "third").then(async (release) => {
        order.push("third");
        await release();
      });
      await first();
      await Promise.all([second, third]);
      expect(order).toEqual(["second", "third"]);
    } finally {
      slowFirst.mockRestore();
    }
  });

  it("rejects a waiter on timeout without wedging the queue behind it", async () => {
    const release = await acquireConfigLock(5000, "holder");

    await expect(acquireConfigLock(80, "impatient")).rejects.toThrow(/config write lock is busy/);

    // The timed-out waiter forfeited its turn: the next waiter must still
    // acquire once the holder releases.
    const next = acquireConfigLock(5000, "patient");
    await release();
    const releaseNext = await next;
    expect(fs.existsSync(lockFile())).toBe(true);
    await releaseNext();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("tells a refused waiter which writer holds the lock and for how long (#879)", async () => {
    const release = await acquireConfigLock(5000, "boot-holder");
    try {
      await expect(acquireConfigLock(80, "impatient")).rejects.toThrow(
        /config write lock is busy; try again \(held by boot-holder for \d+ ms; holders during the wait: boot-holder \d+ ms/u,
      );
    } finally {
      await release();
    }
  });

  it("waits the transaction's fifteen seconds by default, not five (#879)", async () => {
    // A second default of five seconds in mutateConfigFile outlived the fix to
    // acquireConfigLock's, and the boot writers that name no wait came through it.
    const release = await acquireConfigLock(60_000, "slow-holder");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled: "pending" | "rejected" = "pending";
      const waiter = mutateConfigFile(() => SKIP_WRITE, { label: "boot-writer" }).catch((error: unknown) => {
        settled = "rejected";
        return error;
      });
      // Queued, with its (fake) timeout armed, inside the call itself: no
      // lookup or other await stands between the call and the timer, so no
      // amount of load can let the clock move first.
      expect(writeTransaction.configWriteWaitersForTest(configPath())).toBe(1);
      await vi.advanceTimersByTimeAsync(writeTransaction.DEFAULT_LOCK_TIMEOUT_MS - 1_000);
      expect(settled).toBe("pending");
      await vi.advanceTimersByTimeAsync(2_000);
      const outcome = await waiter;
      expect(settled).toBe("rejected");
      expect(String(outcome)).toMatch(/held by slow-holder/u);
    } finally {
      vi.useRealTimers();
      await release();
    }
  });

  it("surfaces a runtime refresh failure as the persisted refresh error, now that it runs after the release", async () => {
    io.setRuntimeConfigSnapshotRefreshHandler({
      refresh: async () => {
        throw new Error("refresh fixture failure");
      },
    });
    try {
      const failure = await mutateConfigFile((config) => {
        config.logging = { level: "debug" };
        return true;
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(io.ConfigRuntimeRefreshError);
      expect((failure as Error).message).toMatch(/runtime snapshot refresh failed: refresh fixture failure/u);
      expect(JSON.parse(fs.readFileSync(configPath(), "utf-8")).logging).toEqual({ level: "debug" });
    } finally {
      io.setRuntimeConfigSnapshotRefreshHandler(null);
    }
  });

  it("waits behind another process's fresh write-lock file until timeout", async () => {
    fs.writeFileSync(lockFile(), JSON.stringify(lockOwner(process.pid, "live-owner-fixture")));
    await expect(acquireConfigLock(150, "cross-process")).rejects.toThrow(/lock.*(?:busy|held)|busy/iu);
    fs.rmSync(lockFile(), { force: true });
  });

  it("reclaims a stale write-lock file left by a dead process", async () => {
    fs.writeFileSync(lockFile(), JSON.stringify(lockOwner(2_147_483_647, "dead-owner-fixture")));
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile(), stale, stale);

    const release = await acquireConfigLock(2000, "stealer");
    expect(fs.statSync(lockFile()).isFile()).toBe(true);
    await release();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("ignores a stale release instead of freeing the successor's lock", async () => {
    const releaseFirst = await acquireConfigLock(5000, "first");
    await releaseFirst();

    const releaseSecond = await acquireConfigLock(5000, "second");
    await releaseFirst();
    expect(fs.existsSync(lockFile())).toBe(true);
    await expect(
      writeTransaction.withConfigWriteLease({ configPath: configPath(), timeoutMs: 80 }, async () => undefined),
    ).rejects.toThrow(/config write lock is busy/iu);
    await releaseSecond();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("shares the exact plugin lease with core while independent writers still contend", async () => {
    const release = await acquireConfigLock(5000, "plugin-holder");

    await expect(
      writeTransaction.withConfigWriteLease(
        {
          configPath: configPath(),
          lease: release.lease,
        },
        async (nestedLease) => nestedLease,
      ),
    ).resolves.toBe(release.lease);
    await expect(
      writeTransaction.withConfigWriteLease({ configPath: configPath(), timeoutMs: 80 }, async () => undefined),
    ).rejects.toThrow(/config write lock is busy/iu);

    await release();
    await expect(
      writeTransaction.withConfigWriteLease({ configPath: configPath(), timeoutMs: 500 }, async () => "next"),
    ).resolves.toBe("next");
  });

  it("classifies a compromised outer release after mutateConfigFile's core write returned", async () => {
    const refresh = vi.fn(async () => true);
    io.setRuntimeConfigSnapshotRefreshHandler({ refresh });
    const realWriteConfigFile = io.writeConfigFile;
    const writeSpy = vi.spyOn(io, "writeConfigFile").mockImplementation(async (...args) => {
      await realWriteConfigFile(...args);
      const ownerPath = lockFile();
      const successorOwner = {
        ...(JSON.parse(fs.readFileSync(ownerPath, "utf-8")) as Record<string, unknown>),
        generation: "successor-generation-fixture",
      };
      fs.unlinkSync(ownerPath);
      fs.writeFileSync(ownerPath, JSON.stringify(successorOwner), {
        encoding: "utf-8",
        flag: "wx",
      });
    });

    let mutationFailure: unknown;
    try {
      await mutateConfigFile(
        (config) => {
          config.gateway = { ...config.gateway, port: 18790 };
          return "changed";
        },
        { label: "plugin-outer-receipt" },
      );
    } catch (error) {
      mutationFailure = error;
    }
    expect(mutationFailure).toMatchObject({
      code: "CONFIG_RUNTIME_REFRESH_FAILED",
      persisted: true,
    });
    expect((mutationFailure as Error).message).not.toContain("ECOMPROMISED");
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8"))).toMatchObject({
      gateway: { port: 18790 },
    });

    fs.rmSync(lockFile(), { force: true });
    const committedStat = fs.statSync(configPath(), { bigint: true });
    const committedFiles = snapshotPersistedFiles();
    const retry = await mutateConfigFile((config) => {
      if (config.gateway?.port === 18790) {
        return SKIP_WRITE;
      }
      config.gateway = { ...config.gateway, port: 18790 };
      return "changed";
    });

    expect(retry).toBe(SKIP_WRITE);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fs.statSync(configPath(), { bigint: true })).toMatchObject({
      ino: committedStat.ino,
      mtimeNs: committedStat.mtimeNs,
      size: committedStat.size,
    });
    expect(snapshotPersistedFiles()).toEqual(committedFiles);
  });

  it("rebases queued plugin mutations so an unrelated concurrent binding is preserved", async () => {
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    const firstMayWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = mutateConfigFile(async (config) => {
      markFirstEntered();
      await firstMayWrite;
      config.bindings = [...(config.bindings ?? []), { agentId: "alpha", match: { channel: "telegram" } }];
      return "alpha";
    });
    await firstEntered;
    const second = mutateConfigFile((config) => {
      config.bindings = [...(config.bindings ?? []), { agentId: "bravo", match: { channel: "discord" } }];
      return "bravo";
    });

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual(["alpha", "bravo"]);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8"))).toMatchObject({
      bindings: [
        { agentId: "alpha", match: { channel: "telegram" } },
        { agentId: "bravo", match: { channel: "discord" } },
      ],
    });
  });

  it("ignores the legacy plain .lock file", async () => {
    const legacyRaw = "legacy lock protocol\n";
    fs.writeFileSync(legacyLockFile(), legacyRaw, "utf-8");

    const release = await acquireConfigLock(500, "legacy-ignored");

    expect(fs.statSync(lockFile()).isFile()).toBe(true);
    expect(fs.readFileSync(legacyLockFile(), "utf-8")).toBe(legacyRaw);
    await release();
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(fs.readFileSync(legacyLockFile(), "utf-8")).toBe(legacyRaw);
  });
});

describe("mutateConfigFile on a config that does not exist yet", () => {
  it("creates it, as a first write does", async () => {
    fs.rmSync(configPath());

    const outcome = await mutateConfigFile((config) => {
      config.gateway = { port: 18790 };
      return "created";
    });

    expect(outcome).toBe("created");
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8"))).toMatchObject({ gateway: { port: 18790 } });
  });

  it("still refuses an empty file rather than writing over what recovery restores", async () => {
    fs.writeFileSync(configPath(), "", "utf-8");

    await expect(
      mutateConfigFile((config) => {
        config.gateway = { port: 18790 };
        return true;
      }),
    ).rejects.toThrow();
    expect(fs.readFileSync(configPath(), "utf-8")).toBe("");
  });
});

describe("mutateConfigFile with a signal (the gateway's close)", () => {
  it("writes nothing when the signal aborts while it waits for the lock, and leaves the lock free", async () => {
    const before = snapshotPersistedFiles();
    const holder = await acquireConfigLock(5000, "holder");
    const controller = new AbortController();
    const mutator = vi.fn((config: { tools?: unknown }) => {
      config.tools = { deny: ["whatsapp_login"] };
      return true;
    });
    const queued = mutateConfigFile(mutator, { label: "tools-denied", signal: controller.signal });
    const outcome = queued.then(
      () => "wrote",
      (error: unknown) => error,
    );

    controller.abort();
    await holder();

    expect(await outcome).toBe(controller.signal.reason);
    expect(mutator).not.toHaveBeenCalled();
    expect(snapshotPersistedFiles()).toEqual(before);
    // The lock it took and gave back is free for the next writer.
    const next = await acquireConfigLock(1000, "next");
    await next();
  });

  it("writes nothing when the signal had already aborted", async () => {
    const before = snapshotPersistedFiles();
    const mutator = vi.fn(() => true);

    await expect(mutateConfigFile(mutator, { signal: AbortSignal.abort() })).rejects.toThrow();

    expect(mutator).not.toHaveBeenCalled();
    expect(snapshotPersistedFiles()).toEqual(before);
  });

  it("finishes a write that had begun when the signal aborts: the whole new file, never part of one", async () => {
    const controller = new AbortController();
    let entered = () => {};
    const inMutator = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writing = mutateConfigFile(
      async (config) => {
        entered();
        await held;
        config.tools = { deny: ["whatsapp_login"] };
        return "added";
      },
      { label: "tools-denied", signal: controller.signal },
    );

    await inMutator;
    controller.abort();
    release();

    await expect(writing).resolves.toBe("added");
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8"))).toMatchObject({ tools: { deny: ["whatsapp_login"] } });
  });
});

describe("mutateConfigFile after a lost compare-and-swap", () => {
  /**
   * A writer that does not take the lock -- a hand edit, an older tool -- can
   * still move the file between the mutation's read and its write, and the
   * transaction refuses having written nothing. The mutation is applied again
   * to a fresh read rather than the refusal reaching the caller as
   * "unavailable", and it is APPLIED, not replayed: the second run sees the
   * other writer's value and decides on it.
   */
  it("applies the mutation again to a fresh read when a writer outside the lock moved the file", async () => {
    const realRead = io.readConfigFileSnapshotForWrite;
    let edited = false;
    const readSpy = vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
      if (!edited) {
        edited = true;
        // Between the mutation's read and its write: the moment it can lose.
        fs.writeFileSync(configPath(), `${JSON.stringify({ logging: { level: "warn" } })}\n`, "utf-8");
      }
      return await realRead(...args);
    });
    const seen: unknown[] = [];

    const outcome = await mutateConfigFile(
      (config) => {
        seen.push(config.logging?.level);
        config.gateway = { ...config.gateway, port: 18790 };
        return "changed";
      },
      { label: "lost-once" },
    );

    expect(outcome).toBe("changed");
    expect(seen).toEqual([undefined, "warn"]);
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.readFileSync(configPath(), "utf-8"))).toMatchObject({
      logging: { level: "warn" },
      gateway: { port: 18790 },
    });
  });

  it("refuses, without running the mutation again, when the writer outside the lock changed the same key", async () => {
    const realRead = io.readConfigFileSnapshotForWrite;
    let edited = false;
    const theirs = `${JSON.stringify({ gateway: { port: 4444 } })}\n`;
    vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
      if (!edited) {
        edited = true;
        fs.writeFileSync(configPath(), theirs, "utf-8");
      }
      return await realRead(...args);
    });
    let runs = 0;

    const failure = await mutateConfigFile(
      (config) => {
        runs += 1;
        config.gateway = { ...config.gateway, port: 18790 };
        return true;
      },
      { label: "same-key" },
    ).catch((error: unknown) => error);

    // A genuine conflict stays one: a re-run would have put 18790 over their
    // 4444 and reported success.
    expect(failure).toBeInstanceOf(io.ConfigWriteConflictError);
    expect((failure as Error).message).toMatch(/another writer changed gateway/u);
    expect(runs).toBe(1);
    expect(fs.readFileSync(configPath(), "utf-8")).toBe(theirs);
  });

  it("stops after a bounded number of attempts when the file moves every time, having written nothing of its own", async () => {
    const realRead = io.readConfigFileSnapshotForWrite;
    let edits = 0;
    vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
      edits += 1;
      fs.writeFileSync(configPath(), `${JSON.stringify({ logging: { level: `edit-${edits}` } })}\n`, "utf-8");
      return await realRead(...args);
    });
    let runs = 0;

    const failure = await mutateConfigFile(
      (config) => {
        runs += 1;
        config.gateway = { ...config.gateway, port: 18790 };
        return true;
      },
      { label: "always-losing" },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(io.ConfigWriteConflictError);
    expect(runs).toBe(CONFIG_MUTATION_ATTEMPTS);
    const stored = JSON.parse(fs.readFileSync(configPath(), "utf-8")) as Record<string, unknown>;
    expect(stored).toEqual({ logging: { level: `edit-${CONFIG_MUTATION_ATTEMPTS}` } });
  });
});
