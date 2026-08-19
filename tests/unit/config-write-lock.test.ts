import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as configRuntime from "openclaw/plugin-sdk/config-runtime";
import type { ConfigWriteLease } from "openclaw/plugin-sdk/config-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshotRefreshHandler,
} from "../../easyclaw/src/config/io.js";
import {
  resetFileLockStateForTest,
  resolveFileLockPath,
} from "../../easyclaw/src/plugin-sdk/file-lock.js";
import { acquireConfigLock, mutateConfigFile, SKIP_WRITE } from "../../plugin/src/config-write.js";

// The config write lock: an in-process FIFO turn queue (promise-chain handoff,
// no polling) fronting the shared hard-link owner-file protocol. The queue exists because at
// boot several writers contend while CPU-heavy warmup starves the event loop;
// 50ms timer polls slipped by seconds per handoff (an 18.8s wait for a no-op
// write on the 0.3.120 boot trace). These tests pin the handoff order, the
// timeout behaviour (a timed-out waiter must not wedge the queue), and the
// plugin/core lease interoperability.

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

function configPath(): string {
  return path.join(dir, "openclaw.json");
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
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
}

beforeEach(() => {
  resetConfigRuntime();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-write-lock-"));
  for (const k of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.OPENCLAW_STATE_DIR = dir;
  delete process.env.OPENCLAW_CONFIG_PATH;
  fs.writeFileSync(configPath(), "{}\n", "utf-8");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetFileLockStateForTest();
  resetConfigRuntime();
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
    await Promise.resolve();
    expect(order).toEqual([]);

    await first();
    await Promise.all([second, third]);
    expect(order).toEqual(["second", "third"]);
    expect(fs.existsSync(lockFile())).toBe(false);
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

  it("waits behind another process's fresh write-lock file until timeout", async () => {
    fs.writeFileSync(lockFile(), JSON.stringify(lockOwner(process.pid, "live-owner-fixture")));
    await expect(acquireConfigLock(150, "cross-process")).rejects.toThrow(
      /lock.*(?:busy|held)|busy/iu,
    );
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
      configRuntime.withConfigWriteLease(
        { configPath: configPath(), timeoutMs: 80 },
        async () => undefined,
      ),
    ).rejects.toThrow(/config write lock is busy/iu);
    await releaseSecond();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("shares the exact plugin lease with core while independent writers still contend", async () => {
    const release = await acquireConfigLock(5000, "plugin-holder");

    await expect(
      configRuntime.withConfigWriteLease(
        {
          configPath: configPath(),
          lease: release.lease as ConfigWriteLease,
        },
        async (nestedLease) => nestedLease,
      ),
    ).resolves.toBe(release.lease);
    await expect(
      configRuntime.withConfigWriteLease(
        { configPath: configPath(), timeoutMs: 80 },
        async () => undefined,
      ),
    ).rejects.toThrow(/config write lock is busy/iu);

    await release();
    await expect(
      configRuntime.withConfigWriteLease(
        { configPath: configPath(), timeoutMs: 500 },
        async () => "next",
      ),
    ).resolves.toBe("next");
  });

  it("classifies a compromised outer release after mutateConfigFile's core write returned", async () => {
    const refresh = vi.fn(async () => true);
    setRuntimeConfigSnapshotRefreshHandler({ refresh });
    const realWriteConfigFile = configRuntime.writeConfigFile;
    const writeSpy = vi
      .spyOn(configRuntime, "writeConfigFile")
      .mockImplementation(async (...args) => {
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
      config.bindings = [
        ...(config.bindings ?? []),
        { agentId: "alpha", match: { channel: "telegram" } },
      ];
      return "alpha";
    });
    await firstEntered;
    const second = mutateConfigFile((config) => {
      config.bindings = [
        ...(config.bindings ?? []),
        { agentId: "bravo", match: { channel: "discord" } },
      ];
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
