// The directory lock the Go helper holds while a key file may be in use, and what the sweep does with it.
// The holders here are real processes under a scratch root, taking the lock the way the helper does: an
// exclusive flock on an open descriptor of the directory that a child inherits.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tryLockDirectory } from "./material-lock.js";
import {
  settleVaultMaterialScans,
  sweepStaleVaultMaterialDirs,
  type VaultMaterialSweepDeps,
} from "./material-sweep.js";

const linuxOnly = describe.skipIf(process.platform !== "linux");

const DEAD = ".player-one-vault-materials-4242-381274619";
const OLD_HELPER = ".player-one-vault-materials-381274619";
const SECRET = "test fixture standing in for a key\n";
const DAY_MS = 24 * 60 * 60_000;

let scratch: string;
let root: string;
let emptyProc: string;
const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vault-material-lock-"));
  root = path.join(scratch, "tmp");
  fs.mkdirSync(root);
  // A process table with only pid 1 in it: complete, and nothing in it uses any directory.
  emptyProc = path.join(scratch, "proc");
  fakeProcess(1, "HOME=/nowhere");
});

/** A process in the fake process table, with only what the scan reads: its environment is the one thing a test decides. */
function fakeProcess(pid: number, environment: string): void {
  const base = path.join(emptyProc, String(pid));
  fs.mkdirSync(path.join(base, "fd"), { recursive: true });
  fs.writeFileSync(path.join(base, "cmdline"), ["sleep", "100"].join("\0"));
  fs.writeFileSync(path.join(base, "environ"), environment);
  fs.writeFileSync(path.join(base, "maps"), "");
  fs.writeFileSync(
    path.join(base, "stat"),
    `${pid} (sleep) S 0 ${pid} ${pid} 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 1 1 1\n`,
  );
  fs.symlinkSync("/", path.join(base, "cwd"));
  fs.symlinkSync("/", path.join(base, "root"));
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  // A finished child's handle is closed on the next turn of the loop.
  await new Promise((resolve) => setImmediate(resolve));
  fs.rmSync(scratch, { recursive: true, force: true });
});

function keyDir(name: string): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.writeFileSync(path.join(directory, "material-1"), SECRET, { mode: 0o600 });
  return directory;
}

function sweep(deps: VaultMaterialSweepDeps = {}) {
  return sweepStaleVaultMaterialDirs({ roots: [root], isPidAlive: () => false, procRoot: emptyProc, env: {}, ...deps });
}

/** Is the directory's lock free, asked the way the sweep asks, through a descriptor of its own that is closed again. */
async function lockIsFree(directory: string): Promise<boolean> {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    return (await tryLockDirectory(fd)) === "taken";
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Holds the lock the way the helper does: a "launcher" shell takes the lock on a descriptor of the directory and starts
 * a "command" that inherits it. Resolves once the lock is held, with both pids.
 */
async function holdLock(directory: string): Promise<{ launcher: ChildProcess; command: number }> {
  const launcher = spawn(
    "sh",
    ["-c", 'exec 9<"$1" && flock -n 9 || exit 3; sleep 120 & echo $!; wait', "sh", directory],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  cleanups.push(async () => {
    // Leave no descriptor of ours open for the next test file in this process to count.
    if (launcher.exitCode === null && launcher.signalCode === null) {
      launcher.kill("SIGKILL");
      await new Promise((resolve) => launcher.once("exit", resolve));
    }
    launcher.stdout?.destroy();
  });
  const command = await new Promise<number>((resolve, reject) => {
    let output = "";
    launcher.stdout?.on("data", (chunk) => {
      output += String(chunk);
      if (output.includes("\n")) {
        resolve(Number(output.trim()));
      }
    });
    launcher.once("exit", (code) => reject(new Error(`the lock holder exited with ${code}`)));
  });
  cleanups.push(() => {
    try {
      process.kill(command, "SIGKILL");
    } catch {
      // Already gone.
    }
  });
  return { launcher, command };
}

async function until(condition: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

linuxOnly("trying a key-file directory's lock", () => {
  it("takes a free lock and keeps it on the descriptor after the tool has exited", async () => {
    const directory = keyDir(DEAD);
    const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      await expect(tryLockDirectory(fd)).resolves.toBe("taken");
      // The tool is long gone; the sweep's own descriptor is what holds it, which is how a directory stays locked while it is removed.
      expect(await lockIsFree(directory)).toBe(false);
    } finally {
      fs.closeSync(fd);
    }
    expect(await lockIsFree(directory)).toBe(true);
  });

  it("answers held for a lock another process holds, and does not wait for it", async () => {
    const directory = keyDir(DEAD);
    await holdLock(directory);
    const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const started = Date.now();
      await expect(tryLockDirectory(fd)).resolves.toBe("held");
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      fs.closeSync(fd);
    }
  });

  it("does not read a tool that is missing, that fails, or that never finishes as a held lock", async () => {
    const directory = keyDir(DEAD);
    const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const stuck = path.join(scratch, "stuck-flock");
    fs.writeFileSync(stuck, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const failing = path.join(scratch, "failing-flock");
    fs.writeFileSync(failing, "#!/bin/sh\nexit 71\n", { mode: 0o755 });
    try {
      await expect(tryLockDirectory(fd, { command: path.join(scratch, "no-such-tool") })).resolves.toBe("unknown");
      await expect(tryLockDirectory(fd, { command: failing })).resolves.toBe("unknown");
      const started = Date.now();
      await expect(tryLockDirectory(fd, { command: stuck, timeoutMs: 200 })).resolves.toBe("unknown");
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      fs.closeSync(fd);
    }
  });
});

linuxOnly("the sweep and the helper's directory lock", () => {
  it("keeps a directory whose lock is held, even with a dead launcher pid in the name and a clean process table", async () => {
    const directory = keyDir(DEAD);
    await holdLock(directory);

    // A process table that cannot be read would count the directory as unverified if the sweep got as far as the scan: the lock is looked at first.
    const result = await sweep({ procRoot: path.join(scratch, "no-proc-here") });

    expect(result).toMatchObject({ removed: 0, kept: 1, unverified: 0 });
    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("keeps the directory while a command outlives a killed launcher, and removes it once the command ends", async () => {
    const directory = keyDir(DEAD);
    const { launcher, command } = await holdLock(directory);

    launcher.kill("SIGKILL");
    await new Promise((resolve) => launcher.once("exit", resolve));
    // The launcher is gone, and so is anything its pid could say; the command still has the lock.
    process.kill(command, 0);
    await expect(sweep()).resolves.toMatchObject({ removed: 0, kept: 1 });
    expect(fs.existsSync(directory)).toBe(true);

    process.kill(command, "SIGKILL");
    expect(await until(() => lockIsFree(directory))).toBe(true);
    await expect(sweep()).resolves.toMatchObject({ removed: 1, kept: 0 });
    expect(fs.existsSync(directory)).toBe(false);
  });

  it("removes a directory whose lock is free when no process uses it, after trying the lock once", async () => {
    const directory = keyDir(DEAD);
    const tried: number[] = [];

    const result = await sweep({
      lockDirectory: async (fd) => {
        tried.push(fd);
        return tryLockDirectory(fd);
      },
    });

    expect(tried).toHaveLength(1);
    expect(result).toMatchObject({ removed: 1, kept: 0 });
    expect(fs.existsSync(directory)).toBe(false);
  });

  it("does not let a free lock override a process that uses the directory", async () => {
    const directory = keyDir(DEAD);
    fakeProcess(77, `KEY_FILE=${directory}/material-1`);

    const result = await sweep({ lockDirectory: async () => "taken" });

    expect(result).toMatchObject({ removed: 0, kept: 1 });
    expect(fs.existsSync(directory)).toBe(true);
  });

  it("judges a directory whose lock cannot be tried by the process scan, as before", async () => {
    const clean = keyDir(DEAD);
    const busy = keyDir(".player-one-vault-materials-4343-5");
    fakeProcess(78, `KEY_FILE=${busy}/material-1`);

    const result = await sweep({ lockDirectory: async () => "unknown" });

    expect(result).toMatchObject({ removed: 1, kept: 1 });
    expect(fs.existsSync(clean)).toBe(false);
    expect(fs.existsSync(busy)).toBe(true);
  });

  it("stops trying locks for the rest of a run once the tool could not be used", async () => {
    keyDir(DEAD);
    keyDir(".player-one-vault-materials-4343-5");
    keyDir(".player-one-vault-materials-4444-6");
    let tried = 0;

    const result = await sweep({
      lockDirectory: async () => {
        tried += 1;
        return "unknown";
      },
    });

    // One failure costs one wait, not one for every directory; the directories are judged by the process scan.
    expect(tried).toBe(1);
    expect(result).toMatchObject({ removed: 3 });
  });

  it("holds the lock it took until the run ends, so nothing else can take the directory while it is judged and removed", async () => {
    const directory = keyDir(DEAD);
    // A process whose arguments never come stalls the scan, which happens after the lock was taken and before the removal.
    fakeProcess(79, "HOME=/nowhere");
    const stuck = path.join(emptyProc, "79", "cmdline");
    fs.rmSync(stuck);
    expect(spawnSync("mkfifo", [stuck]).status).toBe(0);
    let tookLock = () => {};
    const taken = new Promise<void>((resolve) => (tookLock = resolve));

    const running = sweep({
      scanDeadlineMs: 1_500,
      lockDirectory: async (fd) => {
        const outcome = await tryLockDirectory(fd);
        tookLock();
        return outcome;
      },
    });
    try {
      await taken;
      expect(await lockIsFree(directory)).toBe(false);
      await expect(running).resolves.toMatchObject({ removed: 0, unverified: 1 });
    } finally {
      // Let the stuck read finish, so no thread is left waiting on it.
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
          fs.closeSync(fs.openSync(stuck, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      await settleVaultMaterialScans();
    }

    // The run is over and its descriptors are closed: the lock went with them.
    expect(await lockIsFree(directory)).toBe(true);
  });

  it("does not try a lock on a directory from an old helper, and judges it as before", async () => {
    const old = keyDir(OLD_HELPER);
    const tried: number[] = [];
    const lockDirectory = async (fd: number) => {
      tried.push(fd);
      return "held" as const;
    };

    // Made just now: kept by its age, as before.
    await expect(sweep({ lockDirectory })).resolves.toMatchObject({ kept: 1, removed: 0 });
    expect(fs.existsSync(old)).toBe(true);
    // Two days on, with nothing using it: removed, with no lock looked at (an old helper never takes one).
    await expect(sweep({ lockDirectory, nowMs: Date.now() + 2 * DAY_MS })).resolves.toMatchObject({ removed: 1 });
    expect(fs.existsSync(old)).toBe(false);
    expect(tried).toEqual([]);
  });

  it("never waits for a lock that is held: a held directory is answered at once", async () => {
    const directory = keyDir(DEAD);
    await holdLock(directory);
    const other = keyDir(".player-one-vault-materials-4343-5");

    const started = Date.now();
    const result = await sweep();

    expect(Date.now() - started).toBeLessThan(4_000);
    expect(result).toMatchObject({ kept: 1, removed: 1 });
    expect(fs.existsSync(directory)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("is not stopped by a lock tool that hangs: the run ends and the directory goes by the scan", async () => {
    const directory = keyDir(DEAD);
    const stuck = path.join(scratch, "stuck-flock");
    fs.writeFileSync(stuck, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });

    const started = Date.now();
    const result = await sweep({ lockDirectory: (fd) => tryLockDirectory(fd, { command: stuck, timeoutMs: 200 }) });

    expect(Date.now() - started).toBeLessThan(4_000);
    expect(result).toMatchObject({ removed: 1 });
    expect(fs.existsSync(directory)).toBe(false);
  });
});

describe.skipIf(process.platform !== "linux")("the machine running these tests", () => {
  it("has util-linux flock, which the sweep needs and the holders above use", () => {
    expect(spawnSync("flock", ["--version"], { stdio: "ignore" }).status).toBe(0);
  });
});
