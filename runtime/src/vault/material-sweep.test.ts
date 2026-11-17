// The sweep for key files a killed `player-one-vault file` launcher left behind.
// Every test runs against real directories under a scratch root, with the launcher's
// pid decided by the test unless the test says it is using a real one.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sweepStaleVaultMaterialDirs, type VaultMaterialSweepDeps } from "./material-sweep.js";

// The helper, and so the sweep, runs on Linux only.
const linuxOnly = describe.skipIf(process.platform !== "linux");

const DEAD = ".player-one-vault-materials-4242-381274619";
const SECRET = "test fixture standing in for a key\nsecond line\n";

let scratch: string;
let root: string;
let outside: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vault-material-sweep-"));
  root = path.join(scratch, "tmp");
  outside = path.join(scratch, "elsewhere");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
});

afterEach(() => {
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

function sweep(deps: VaultMaterialSweepDeps = {}) {
  return sweepStaleVaultMaterialDirs({ roots: [root], isPidAlive: () => false, ...deps });
}

linuxOnly("sweeping the key files of a launcher that is gone", () => {
  it("removes a directory whose launcher pid is dead, with its files", async () => {
    const directory = launcherDir(DEAD, { "material-1": SECRET, "material-2": "second" });

    await expect(sweep()).resolves.toEqual({ removed: 1, kept: 0, skipped: 0, failed: 0 });

    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it("keeps a directory whose launcher is still running, and removes a dead one beside it", async () => {
    const live = launcherDir(".player-one-vault-materials-4242-1");
    const dead = launcherDir(".player-one-vault-materials-4343-2");

    const result = await sweep({ isPidAlive: (pid) => pid === 4242 });

    expect(result).toEqual({ removed: 1, kept: 1, skipped: 0, failed: 0 });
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

  it("writes zeros over a file before it unlinks it", async () => {
    const directory = launcherDir(DEAD);
    const held = fs.openSync(path.join(directory, "material-1"), "r");
    try {
      await sweep();
      // The inode outlives its name while a descriptor holds it, so it shows what was left in it.
      const left = Buffer.alloc(SECRET.length);
      expect(fs.readSync(held, left, 0, left.length, 0)).toBe(SECRET.length);
      expect(left.every((byte) => byte === 0)).toBe(true);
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

    await expect(sweep()).resolves.toEqual({ removed: 0, kept: 0, skipped: 1, failed: 0 });

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(target, "material-1"), "utf8")).toBe(SECRET);
  });

  it("does not follow a symlink inside a stale directory, and does not rewrite what it points at", async () => {
    const directory = launcherDir(DEAD, {});
    const target = path.join(outside, "precious-file");
    fs.writeFileSync(target, SECRET);
    fs.symlinkSync(target, path.join(directory, "material-1"));

    await expect(sweep()).resolves.toMatchObject({ removed: 1 });

    expect(fs.existsSync(directory)).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe(SECRET);
  });

  it("leaves a file, and a symlink to a file, named like the directory", async () => {
    fs.writeFileSync(path.join(root, ".player-one-vault-materials-4242-1"), SECRET);
    fs.symlinkSync(path.join(outside, "nowhere"), path.join(root, ".player-one-vault-materials-4242-2"));

    await expect(sweep()).resolves.toEqual({ removed: 0, kept: 0, skipped: 2, failed: 0 });

    expect(fs.readdirSync(root).toSorted()).toEqual([
      ".player-one-vault-materials-4242-1",
      ".player-one-vault-materials-4242-2",
    ]);
  });

  it("leaves another user's directory", async () => {
    const directory = launcherDir(DEAD);
    const someoneElse = (process.getuid?.() ?? 0) + 1;

    await expect(sweep({ uid: someoneElse })).resolves.toEqual({ removed: 0, kept: 0, skipped: 1, failed: 0 });

    expect(fs.readFileSync(path.join(directory, "material-1"), "utf8")).toBe(SECRET);
  });

  it("leaves a directory on another filesystem than the root", async () => {
    const directory = launcherDir(DEAD);
    const mounted = fs.statSync(directory).ino;

    const result = await sweep({ deviceOf: (stats) => (stats.ino === mounted ? stats.dev + 1 : stats.dev) });

    expect(result).toEqual({ removed: 0, kept: 0, skipped: 1, failed: 0 });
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

    await expect(sweep()).resolves.toEqual({ removed: 0, kept: 0, skipped: 0, failed: 0 });

    expect(fs.readdirSync(root).toSorted()).toEqual([...names, "subdir"].toSorted());
    expect(fs.existsSync(path.join(nested, DEAD))).toBe(true);
  });

  it("leaves a directory that holds anything but files, for a person to look at", async () => {
    const directory = launcherDir(DEAD);
    fs.mkdirSync(path.join(directory, "unexpected"));

    await expect(sweep()).resolves.toEqual({ removed: 0, kept: 0, skipped: 1, failed: 0 });

    expect(fs.existsSync(path.join(directory, "unexpected"))).toBe(true);
    // Whichever order the entries come in, the stray one does not keep the key file beside it.
    expect(fs.existsSync(path.join(directory, "material-1"))).toBe(false);
  });

  it("does not wait on a pipe swapped in for a key file", async () => {
    const directory = launcherDir(DEAD, {});
    const made = spawnSync("mkfifo", [path.join(directory, "material-1")]);
    expect(made.status).toBe(0);

    await expect(sweep()).resolves.toMatchObject({ removed: 1 });

    expect(fs.existsSync(directory)).toBe(false);
  });

  it("does nothing off Linux, where the helper does not run", async () => {
    const directory = launcherDir(DEAD);

    await expect(sweep({ platform: "darwin" })).resolves.toEqual({ removed: 0, kept: 0, skipped: 0, failed: 0 });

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
