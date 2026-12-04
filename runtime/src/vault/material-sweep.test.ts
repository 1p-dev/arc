// The sweep for key files a killed `player-one-vault file` launcher left behind.
// Every test runs against real directories under a scratch root, with the launcher's
// pid decided by the test unless the test says it is using a real one.

import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanProcessesForMaterialDirs } from "./material-proc-scan.js";
import {
  settleVaultMaterialScans,
  sweepStaleVaultMaterialDirs,
  type VaultMaterialSweepDeps,
} from "./material-sweep.js";

// The helper, and so the sweep, runs on Linux only.
const linuxOnly = describe.skipIf(process.platform !== "linux");
// Root reads every file, so a fixture that is "not yours to read" cannot be built as root.
const notRoot = it.skipIf(process.getuid?.() === 0);

const DEAD = ".player-one-vault-materials-4242-381274619";
const SECRET = "test fixture standing in for a key\nsecond line\n";

const NO_RESULT = { removed: 0, kept: 0, skipped: 0, failed: 0, unverified: 0, overCap: 0 };
const counts = (some: Partial<typeof NO_RESULT>) => ({ ...NO_RESULT, ...some });

let scratch: string;
let root: string;
let outside: string;
let quietProc: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vault-material-sweep-"));
  root = path.join(scratch, "tmp");
  outside = path.join(scratch, "elsewhere");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  quietProc = fakeProc({ 1: {} });
});

afterEach(() => {
  // A fixture a user may not read has no permissions; give them back so it can be removed.
  spawnSync("chmod", ["-R", "u+rwx", scratch]);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function launcherDir(name: string, files: Record<string, string> = { "material-1": SECRET }): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(directory, file), content, { mode: 0o600 });
  }
  return directory;
}

type FakeProcess = {
  /** The arguments, as `/proc/<pid>/cmdline` holds them. */
  cmdline?: string[];
  /** `NAME=value` entries. */
  environ?: string[];
  maps?: string;
  cwd?: string;
  /** Where each open descriptor points. */
  fds?: string[];
  /** What `/proc/<pid>/exe` points at. */
  exe?: string;
  /** Its process group and session, as `/proc/<pid>/stat` holds them. */
  pgrp?: number;
  session?: number;
  /** The command name in `stat`, which may hold spaces and parentheses. */
  comm?: string;
  /** The process is one this user may not look into (a process that cannot be dumped): its descriptors, environment and mappings answer EACCES. */
  hidden?: boolean;
  /** A read of the process fails in a way that is not "not yours" (here, the environment is a directory, EISDIR). */
  broken?: boolean;
  /** The process's arguments cannot be read (what hidepid=1 does to other users' processes). */
  noCmdline?: boolean;
};

/** A process table with the given processes in it, so a test decides who is running and what they hold. */
function fakeProc(processes: Record<number, FakeProcess>): string {
  const table = fs.mkdtempSync(path.join(scratch, "proc-"));
  for (const [pid, spec] of Object.entries(processes)) {
    const base = path.join(table, pid);
    fs.mkdirSync(base);
    fs.writeFileSync(path.join(base, "cmdline"), (spec.cmdline ?? ["sleep", "1000"]).join("\0"));
    fs.writeFileSync(
      path.join(base, "stat"),
      `${pid} (${spec.comm ?? "sleep"}) S 1 ${spec.pgrp ?? 0} ${spec.session ?? 0} 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 123456 1000000 100\n`,
    );
    if (spec.broken) {
      fs.mkdirSync(path.join(base, "environ"));
    } else {
      fs.writeFileSync(path.join(base, "environ"), (spec.environ ?? ["HOME=/nowhere"]).join("\0"));
    }
    fs.writeFileSync(path.join(base, "maps"), spec.maps ?? "");
    fs.symlinkSync(spec.cwd ?? "/", path.join(base, "cwd"));
    fs.symlinkSync("/", path.join(base, "root"));
    if (spec.exe) {
      fs.symlinkSync(spec.exe, path.join(base, "exe"));
    }
    fs.mkdirSync(path.join(base, "fd"));
    (spec.fds ?? []).forEach((target, index) => fs.symlinkSync(target, path.join(base, "fd", String(index + 3))));
    if (spec.hidden) {
      for (const file of ["environ", "maps", "fd"]) {
        fs.chmodSync(path.join(base, file), 0o000);
      }
    }
    if (spec.noCmdline) {
      fs.chmodSync(path.join(base, "cmdline"), 0o000);
    }
  }
  return table;
}

function sweep(deps: VaultMaterialSweepDeps = {}) {
  return sweepStaleVaultMaterialDirs({ roots: [root], isPidAlive: () => false, procRoot: quietProc, env: {}, ...deps });
}

linuxOnly("sweeping the key files of a launcher that is gone", () => {
  it("removes a directory whose launcher pid is dead, with its files", async () => {
    const directory = launcherDir(DEAD, { "material-1": SECRET, "material-2": "second" });

    await expect(sweep()).resolves.toEqual(counts({ removed: 1, kept: 0, skipped: 0, failed: 0 }));

    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it("keeps a directory whose launcher is still running, and removes a dead one beside it", async () => {
    const live = launcherDir(".player-one-vault-materials-4242-1");
    const dead = launcherDir(".player-one-vault-materials-4343-2");

    const result = await sweep({ isPidAlive: (pid) => pid === 4242 });

    expect(result).toEqual(counts({ removed: 1, kept: 1, skipped: 0, failed: 0 }));
    expect(fs.readFileSync(path.join(live, "material-1"), "utf8")).toBe(SECRET);
    expect(fs.existsSync(dead)).toBe(false);
  });

  it("asks the system about a real pid: this process is running, a finished one is not", async () => {
    const finished = spawnSync(process.execPath, ["-e", ""]).pid;
    const mine = launcherDir(`.player-one-vault-materials-${process.pid}-1`);
    const theirs = launcherDir(`.player-one-vault-materials-${finished}-2`);

    const result = await sweepStaleVaultMaterialDirs({ roots: [root] });

    expect(result).toMatchObject({ removed: 1, kept: 1 });
    expect(fs.existsSync(mine)).toBe(true);
    expect(fs.existsSync(theirs)).toBe(false);
  });

  it("unlinks a file without rewriting it, so a reader the sweep missed still has its key", async () => {
    const directory = launcherDir(DEAD);
    const held = fs.openSync(path.join(directory, "material-1"), "r");
    try {
      await sweep();
      // The inode outlives its name while a descriptor holds it.
      const left = Buffer.alloc(SECRET.length);
      expect(fs.readSync(held, left, 0, left.length, 0)).toBe(SECRET.length);
      expect(left.toString("utf8")).toBe(SECRET);
    } finally {
      fs.closeSync(held);
    }
    expect(fs.existsSync(directory)).toBe(false);
  });

  it("unlinks, without rewriting, a file that has another link", async () => {
    const directory = launcherDir(DEAD);
    const elsewhere = path.join(outside, "other-name");
    fs.linkSync(path.join(directory, "material-1"), elsewhere);

    await expect(sweep()).resolves.toMatchObject({ removed: 1 });

    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.readFileSync(elsewhere, "utf8")).toBe(SECRET);
  });
});

linuxOnly("what the sweep must not touch", () => {
  it("does not follow a symlink named like the helper's directory", async () => {
    const target = path.join(outside, "precious");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "material-1"), SECRET);
    const link = path.join(root, DEAD);
    fs.symlinkSync(target, link);

    await expect(sweep()).resolves.toEqual(counts({ removed: 0, kept: 0, skipped: 1, failed: 0 }));

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(target, "material-1"), "utf8")).toBe(SECRET);
  });

  it("does not follow a symlink inside a stale directory, leaves what it points at alone, and leaves the directory", async () => {
    const directory = launcherDir(DEAD, {});
    const target = path.join(outside, "precious-file");
    fs.writeFileSync(target, SECRET);
    fs.symlinkSync(target, path.join(directory, "material-1"));

    await expect(sweep()).resolves.toEqual(counts({ skipped: 1 }));

    expect(fs.lstatSync(path.join(directory, "material-1")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(SECRET);
  });

  it("leaves a file, and a symlink to a file, named like the directory", async () => {
    fs.writeFileSync(path.join(root, ".player-one-vault-materials-4242-1"), SECRET);
    fs.symlinkSync(path.join(outside, "nowhere"), path.join(root, ".player-one-vault-materials-4242-2"));

    await expect(sweep()).resolves.toEqual(counts({ removed: 0, kept: 0, skipped: 2, failed: 0 }));

    expect(fs.readdirSync(root).toSorted()).toEqual([
      ".player-one-vault-materials-4242-1",
      ".player-one-vault-materials-4242-2",
    ]);
  });

  it("leaves another user's directory", async () => {
    const directory = launcherDir(DEAD);
    const someoneElse = (process.getuid?.() ?? 0) + 1;

    await expect(sweep({ uid: someoneElse })).resolves.toEqual(counts({ removed: 0, kept: 0, skipped: 1, failed: 0 }));

    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("leaves a directory on another filesystem than the root", async () => {
    const directory = launcherDir(DEAD);
    const mounted = fs.statSync(directory).ino;

    const result = await sweep({ deviceOf: (stats) => (stats.ino === mounted ? stats.dev + 1 : stats.dev) });

    expect(result).toEqual(counts({ removed: 0, kept: 0, skipped: 1, failed: 0 }));
    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("leaves names that are not exactly the helper's, and everything below the root's own level", async () => {
    const names = [
      ".player-one-vault-materials-x",
      ".player-one-vault-materials-4242-1.bak",
      "x.player-one-vault-materials-4242-1",
      "player-one-vault-materials-4242-1",
      ".player-one-vault-materials-0-1",
    ];
    for (const name of names) {
      launcherDir(name);
    }
    const nested = path.join(root, "subdir");
    fs.mkdirSync(nested);
    fs.mkdirSync(path.join(nested, DEAD));

    await expect(sweep()).resolves.toEqual(counts({ removed: 0, kept: 0, skipped: 0, failed: 0 }));

    expect(fs.readdirSync(root).toSorted()).toEqual([...names, "subdir"].toSorted());
    expect(fs.existsSync(path.join(nested, DEAD))).toBe(true);
  });

  it("leaves a directory that holds anything but the helper's key files, all of it, for a person to look at", async () => {
    const directory = launcherDir(DEAD);
    fs.mkdirSync(path.join(directory, "unexpected"));

    await expect(sweep()).resolves.toEqual(counts({ skipped: 1 }));

    expect(fs.existsSync(path.join(directory, "unexpected"))).toBe(true);
    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("leaves a directory with a file the helper never names, as it would a store mounted under the helper's name", async () => {
    const directory = launcherDir(DEAD, { "material-1": SECRET, "vault.db": "not a key file" });

    await expect(sweep()).resolves.toEqual(counts({ skipped: 1 }));

    expect(fs.readFileSync(path.join(directory, "vault.db"), "utf8")).toBe("not a key file");
    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("does not wait on a pipe swapped in for a key file, and leaves the directory", async () => {
    const directory = launcherDir(DEAD, {});
    const made = spawnSync("mkfifo", [path.join(directory, "material-1")]);
    expect(made.status).toBe(0);

    await expect(sweep()).resolves.toEqual(counts({ skipped: 1 }));

    expect(fs.existsSync(path.join(directory, "material-1"))).toBe(true);
  });

  it("does nothing off Linux, where the helper does not run", async () => {
    const directory = launcherDir(DEAD);

    await expect(sweep({ platform: "darwin" })).resolves.toEqual(
      counts({ removed: 0, kept: 0, skipped: 0, failed: 0 }),
    );

    expect(fs.existsSync(directory)).toBe(true);
  });

  it("treats a root that is missing as nothing to sweep, and one it cannot read as a failure", async () => {
    await expect(sweep({ roots: [path.join(scratch, "absent")] })).resolves.toMatchObject({ failed: 0 });
    // A file where a directory should be: stat succeeds, opendir does not.
    const notADirectory = path.join(scratch, "a-file");
    fs.writeFileSync(notADirectory, "");
    await expect(sweep({ roots: [notADirectory] })).resolves.toMatchObject({ failed: 1 });
  });
});

linuxOnly("a directory from a helper that did not put its pid in the name", () => {
  const PRE_PID = ".player-one-vault-materials-381274619";
  const DAY_MS = 24 * 60 * 60_000;

  it("is kept while it is recent and removed once it is a day old", async () => {
    const directory = launcherDir(PRE_PID);

    await expect(sweep({ nowMs: Date.now() + DAY_MS - 60_000 })).resolves.toMatchObject({ removed: 0, kept: 1 });
    expect(fs.existsSync(directory)).toBe(true);

    await expect(sweep({ nowMs: Date.now() + DAY_MS + 60_000 })).resolves.toMatchObject({ removed: 1, kept: 0 });
    expect(fs.existsSync(directory)).toBe(false);
  });

  it("is not judged by a pid, so a running pid does not save an old one", async () => {
    const directory = launcherDir(PRE_PID);

    await sweep({ isPidAlive: () => true, nowMs: Date.now() + 2 * DAY_MS });

    expect(fs.existsSync(directory)).toBe(false);
  });

  it("is kept, however old, while a command started under the launcher still has its path", async () => {
    const directory = launcherDir(PRE_PID);
    const procRoot = fakeProc({
      1: {},
      300: { environ: [`KEY_FILE=${directory}/material-1`] },
    });

    await expect(sweep({ procRoot, nowMs: Date.now() + 30 * DAY_MS })).resolves.toEqual(counts({ kept: 1 }));

    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("is kept, however old and unreferenced, while any `player-one-vault file` launcher is running", async () => {
    const directory = launcherDir(PRE_PID);
    const procRoot = fakeProc({
      1: {},
      301: { cmdline: ["/usr/local/bin/player-one-vault", "file", "KEY_FILE=vault:{abc}", "--", "sleep", "100000"] },
    });

    await expect(sweep({ procRoot, nowMs: Date.now() + 30 * DAY_MS })).resolves.toEqual(counts({ kept: 1 }));

    expect(fs.existsSync(directory)).toBe(true);
  });

  it("is not kept by a launcher of another kind, or by a process that only has a similar name", async () => {
    const directory = launcherDir(PRE_PID);
    const procRoot = fakeProc({
      1: {},
      302: { cmdline: ["player-one-vault", "env", "API_KEY=vault:{abc}", "sleep", "100000"] },
      303: { cmdline: ["tail", "-f", "/var/log/player-one-vault-file.log"] },
    });

    await expect(sweep({ procRoot, nowMs: Date.now() + 2 * DAY_MS })).resolves.toEqual(counts({ removed: 1 }));

    expect(fs.existsSync(directory)).toBe(false);
  });
});

linuxOnly("a dead launcher whose command is still running", () => {
  // A launcher killed by SIGKILL does not take its child with it. The child has the key file's path and may read it again.
  it.each([
    ["in its environment", (directory: string): FakeProcess => ({ environ: [`KEY_FILE=${directory}/material-1`] })],
    [
      "in its arguments",
      (directory: string): FakeProcess => ({ cmdline: ["ssh", "-i", `${directory}/material-1`, "host"] }),
    ],
    ["as an open file", (directory: string): FakeProcess => ({ fds: [`${directory}/material-1`] })],
    [
      "as an open file that has been unlinked",
      (directory: string): FakeProcess => ({ fds: [`${directory}/material-1 (deleted)`] }),
    ],
    ["as its working directory", (directory: string): FakeProcess => ({ cwd: directory })],
    [
      "mapped into memory",
      (directory: string): FakeProcess => ({
        maps: `7f0000000000-7f0000001000 r--s 00000000 08:01 4242 ${directory}/material-1\n`,
      }),
    ],
  ])("keeps the directory when the command has it %s", async (_way, processFor) => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({ 1: {}, 400: processFor(directory) });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ kept: 1 }));

    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("is not kept by a process that has the name of a different directory, even one that starts the same", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({
      1: {},
      402: { environ: [`KEY_FILE=${root}/${DEAD}9/material-1`] },
      403: { environ: [`KEY_FILE=${root}/${DEAD.slice(0, -2)}/material-1`] },
    });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ removed: 1 }));

    expect(fs.existsSync(directory)).toBe(false);
  });

  it("removes one directory and keeps its neighbour that a command still uses", async () => {
    const used = launcherDir(".player-one-vault-materials-4343-2");
    const unused = launcherDir(DEAD);
    const procRoot = fakeProc({ 1: {}, 404: { environ: [`KEY_FILE=${used}/material-1`] } });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ removed: 1, kept: 1 }));

    expect(fs.existsSync(used)).toBe(true);
    expect(fs.existsSync(unused)).toBe(false);
  });

  it("keeps the directory of a real process that has the path in its environment, and removes it when that process ends", async () => {
    // Scans the real /proc by directory basename and launcher pid/group, so use a unique name and
    // a freshly exited pid rather than DEAD (which parallel sibling material-lock.test.ts also holds).
    const deadLauncherPid = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(deadLauncherPid).toBeGreaterThan(1);
    const directory = launcherDir(
      `.player-one-vault-materials-${deadLauncherPid}-${randomInt(100_000_000, 1_000_000_000)}`,
    );
    const child = spawn("sleep", ["60"], {
      env: { ...process.env, KEY_FILE: `${directory}/material-1` },
      stdio: "ignore",
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      await expect(sweepStaleVaultMaterialDirs({ roots: [root], isPidAlive: () => false })).resolves.toEqual(
        counts({ kept: 1 }),
      );
      expect(fs.existsSync(directory)).toBe(true);
    } finally {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const ended = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await ended;
      }
    }

    await expect(sweepStaleVaultMaterialDirs({ roots: [root], isPidAlive: () => false })).resolves.toEqual(
      counts({ removed: 1 }),
    );
    expect(fs.existsSync(directory)).toBe(false);
  });
});

linuxOnly("when the sweep cannot see every process", () => {
  it("deletes nothing when the process table hides pid 1 (hidepid)", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({ 4242: {} });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ unverified: 1 }));

    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("deletes nothing when there is no process table", async () => {
    const directory = launcherDir(DEAD);

    await expect(sweep({ procRoot: path.join(scratch, "no-proc") })).resolves.toEqual(counts({ unverified: 1 }));

    expect(fs.existsSync(directory)).toBe(true);
  });

  it("still keeps a live launcher's directory first, without needing the process table", async () => {
    const directory = launcherDir(".player-one-vault-materials-4242-1");

    await expect(sweep({ isPidAlive: () => true, procRoot: path.join(scratch, "no-proc") })).resolves.toEqual(
      counts({ kept: 1 }),
    );

    expect(fs.existsSync(directory)).toBe(true);
  });

  notRoot("goes on when a process of this user cannot be looked into: its arguments are still read", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({ 1: {}, 405: { hidden: true } });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ removed: 1 }));

    expect(fs.existsSync(directory)).toBe(false);
  });

  notRoot("still keeps a directory named in the arguments of a process it cannot look into", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({
      1: {},
      406: { hidden: true, cmdline: ["tool", "--key", `${directory}/material-1`] },
    });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ kept: 1 }));
  });

  notRoot(
    "deletes nothing when the process table lists pids but will not show their arguments (hidepid=1)",
    async () => {
      const directory = launcherDir(DEAD);
      const procRoot = fakeProc({ 1: { noCmdline: true }, 407: {} });

      await expect(sweep({ procRoot })).resolves.toEqual(counts({ unverified: 1 }));

      expect(fs.existsSync(directory)).toBe(true);
    },
  );

  it("deletes nothing when a read of a process fails in a way that is not 'not yours'", async () => {
    const directory = launcherDir(DEAD);
    // A process whose environment cannot be read for a reason other than permission (out of descriptors, an I/O error) is a process the scan was blind to.
    const procRoot = fakeProc({ 1: {}, 408: { broken: true } });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ unverified: 1 }));

    expect(fs.existsSync(directory)).toBe(true);
  });

  it("deletes nothing when the process table is not read in time, does not wait on it, and does not start a second scan on top of it", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({ 1: {}, 409: {} });
    // A process whose arguments never come: a read of a pipe with no writer waits until someone writes.
    const stuck = path.join(procRoot, "409", "cmdline");
    fs.rmSync(stuck);
    expect(spawnSync("mkfifo", [stuck]).status).toBe(0);

    const startedAt = Date.now();
    try {
      await expect(sweep({ procRoot, scanDeadlineMs: 150 })).resolves.toEqual(counts({ unverified: 1 }));
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      // The next run finds the earlier scan still stuck and leaves it alone, so stuck reads cannot pile up on the threads every file read shares.
      await expect(sweep({ procRoot: quietProc, scanDeadlineMs: 150 })).resolves.toEqual(counts({ unverified: 1 }));
    } finally {
      // Let the stuck read finish, so no thread is left waiting on it. The open of a pipe for writing succeeds once the reader is waiting.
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

    expect(fs.existsSync(directory)).toBe(true);
    // With the stuck scan gone, the next run scans again and removes it.
    await expect(sweep()).resolves.toEqual(counts({ removed: 1 }));
  });
});

linuxOnly("a dead launcher whose command cannot be looked into", () => {
  // A command that cannot be dumped answers EACCES for its environment and descriptors, but its group and session are readable, and it
  // inherited the launcher's. The launcher's pid is its group when the launcher led its group, which it does when the shell ran it directly.
  it.each([
    ["its process group", { pgrp: 4242 }],
    ["its session", { session: 4242 }],
  ])("keeps the directory while a process is in the launcher's %s", async (_which, groups) => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({ 1: {}, 420: groups });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ kept: 1 }));

    expect(fs.existsSync(directory)).toBe(true);
  });

  notRoot("keeps it when that process cannot be looked into", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({ 1: {}, 421: { hidden: true, session: 4242 } });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ kept: 1 }));

    expect(fs.existsSync(directory)).toBe(true);
  });

  it("reads the group of a process whose name holds spaces and parentheses", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({ 1: {}, 422: { comm: "tmux: server) (x", pgrp: 4242 } });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ kept: 1 }));

    expect(fs.existsSync(directory)).toBe(true);
  });

  it("is not kept by a process in some other group, or by a group number that only resembles the pid", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({
      1: {},
      423: { pgrp: 5000, session: 5000 },
      424: { pgrp: 42420, session: 424 },
    });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ removed: 1 }));

    expect(fs.existsSync(directory)).toBe(false);
  });

  it("does not use groups for a directory with no pid in its name, which has no launcher pid to match", async () => {
    const directory = launcherDir(".player-one-vault-materials-381274619");
    const procRoot = fakeProc({ 1: {}, 425: { pgrp: 381274619, session: 381274619 } });

    await expect(sweep({ procRoot, nowMs: Date.now() + 2 * 24 * 60 * 60_000 })).resolves.toEqual(
      counts({ removed: 1 }),
    );

    expect(fs.existsSync(directory)).toBe(false);
  });
});

linuxOnly("the process scan on its own", () => {
  const target = [{ name: DEAD, launcherPid: 4242 }];

  it("is complete over a table with a process that went away while it was read", async () => {
    const procRoot = fakeProc({ 1: {}, 430: {} });
    // A process that is gone has nothing in it: the entry is there, the files are not.
    fs.rmSync(path.join(procRoot, "430", "cmdline"));

    const scan = await scanProcessesForMaterialDirs(target, { procRoot });

    expect(scan).toMatchObject({ complete: true, fileLauncherRunning: false, unseen: 0 });
    expect(scan.inUse.size).toBe(0);
  });

  notRoot("counts the processes of the caller's own user it may not look into, and only those", async () => {
    const procRoot = fakeProc({ 1: {}, 431: { hidden: true }, 432: {} });
    const mine = process.getuid?.() ?? 0;

    await expect(scanProcessesForMaterialDirs(target, { procRoot, uid: mine })).resolves.toMatchObject({
      complete: true,
      unseen: 1,
    });
    await expect(scanProcessesForMaterialDirs(target, { procRoot, uid: mine + 1 })).resolves.toMatchObject({
      complete: true,
      unseen: 0,
    });
  });

  it("stops reading when it is told to, and says it is not complete", async () => {
    const procRoot = fakeProc({ 1: {}, 433: { environ: [`KEY_FILE=${root}/${DEAD}/material-1`] } });

    const scan = await scanProcessesForMaterialDirs(target, { procRoot, signal: AbortSignal.abort() });

    expect(scan.complete).toBe(false);
    expect(scan.inUse.size).toBe(0);
  });
});

linuxOnly("which processes are a launcher that makes key-file directories", () => {
  const PRE_PID = ".player-one-vault-materials-381274619";
  const DAY_MS = 24 * 60 * 60_000;

  it.each([
    ["`helper file`", { cmdline: ["player-one-vault", "helper", "file", "KEY=vault:{a}", "--", "sleep", "9"] }],
    ["an absolute path", { cmdline: ["/usr/local/bin/player-one-vault", "file", "KEY=vault:{a}", "--", "sleep", "9"] }],
    [
      "a renamed link to the binary",
      { cmdline: ["pov", "file", "KEY=vault:{a}", "--", "sleep", "9"], exe: "/opt/bin/player-one-vault" },
    ],
    [
      "a binary that was replaced since it started",
      { cmdline: ["pov", "file", "K=vault:{a}", "--", "sleep", "9"], exe: "/usr/local/bin/player-one-vault (deleted)" },
    ],
  ])("keeps a directory with no pid in its name while one runs as %s", async (_form, spec) => {
    const directory = launcherDir(PRE_PID);
    const procRoot = fakeProc({ 1: {}, 410: spec });

    await expect(sweep({ procRoot, nowMs: Date.now() + 2 * DAY_MS })).resolves.toEqual(counts({ kept: 1 }));

    expect(fs.existsSync(directory)).toBe(true);
  });

  it("does not let a launcher keep the directory of a launcher whose pid is dead: that one is judged by its own pid", async () => {
    const directory = launcherDir(DEAD);
    const procRoot = fakeProc({
      1: {},
      411: { cmdline: ["player-one-vault", "file", "KEY=vault:{a}", "--", "sleep", "9"] },
    });

    await expect(sweep({ procRoot })).resolves.toEqual(counts({ removed: 1 }));

    expect(fs.existsSync(directory)).toBe(false);
  });
});

linuxOnly("how many directories one run removes", () => {
  it("removes no more than the cap and leaves the rest for the next run", async () => {
    const names = [1, 2, 3, 4, 5].map((n) => `.player-one-vault-materials-4${n}00-${n}`);
    for (const name of names) {
      launcherDir(name);
    }

    const first = await sweep({ maxRemovals: 2 });

    expect(first.removed).toBe(2);
    expect(first.overCap).toBe(3);
    expect(fs.readdirSync(root)).toHaveLength(3);

    const second = await sweep({ maxRemovals: 2 });
    expect(second.removed).toBe(2);
    expect(fs.readdirSync(root)).toHaveLength(1);
  });

  it("does not hold a descriptor for every one of a crowd of directories", async () => {
    for (let n = 1; n <= 12; n += 1) {
      launcherDir(`.player-one-vault-materials-5${n}00-${n}`);
    }
    const open = () => fs.readdirSync("/proc/self/fd").length;
    const before = open();
    let peak = before;

    const result = await sweep({
      maxRemovals: 2,
      isPidAlive: () => {
        peak = Math.max(peak, open());
        return false;
      },
    });

    expect(result.removed).toBe(2);
    expect(result.removed + result.overCap).toBe(12);
    expect(fs.readdirSync(root)).toHaveLength(10);
    // At most 2 x the cap held, plus the root being read and the one being opened; all twelve would be at least 12.
    expect(peak - before).toBeLessThanOrEqual(2 * 2 + 3);
    // None leaked. The count is the whole worker's, so another file's handle closing meanwhile can lower it (35 to 31 on a loaded runner, 2026-11-21).
    expect(open()).toBeLessThanOrEqual(before);
  });

  it("does not count a directory that is kept against the cap", async () => {
    launcherDir(".player-one-vault-materials-4242-1");
    launcherDir(".player-one-vault-materials-4343-2");

    const result = await sweep({ maxRemovals: 1, isPidAlive: (pid) => pid === 4242 });

    expect(result).toEqual(counts({ removed: 1, kept: 1 }));
  });
});

linuxOnly("the switch that turns the sweep off", () => {
  it.each(["1", "true", "TRUE", "yes", "on"])("removes nothing when it is %j", async (value) => {
    const directory = launcherDir(DEAD);

    await expect(sweep({ env: { PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP: value } })).resolves.toEqual(counts({}));

    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it.each(["", "0", "false", "off", "no"])("does not stop the sweep when it is %j", async (value) => {
    launcherDir(DEAD);

    await expect(sweep({ env: { PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP: value } })).resolves.toMatchObject({
      removed: 1,
    });
  });

  it("is read from the process environment when no environment is passed", async () => {
    const directory = launcherDir(DEAD);
    const previous = process.env.PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP;
    process.env.PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP = "1";
    try {
      await expect(
        sweepStaleVaultMaterialDirs({ roots: [root], isPidAlive: () => false, procRoot: quietProc }),
      ).resolves.toEqual(counts({}));
      expect(fs.existsSync(directory)).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP;
      } else {
        process.env.PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP = previous;
      }
    }
  });
});

linuxOnly("a directory with a launcher pid, however old", () => {
  it("is kept while that launcher is running", async () => {
    const directory = launcherDir(DEAD);

    await expect(sweep({ isPidAlive: () => true, nowMs: Date.now() + 30 * 24 * 60 * 60_000 })).resolves.toMatchObject({
      removed: 0,
      kept: 1,
    });

    expect(fs.existsSync(directory)).toBe(true);
  });
});
