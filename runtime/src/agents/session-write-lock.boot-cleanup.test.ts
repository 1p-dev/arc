import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  acquireSessionWriteLock,
  cleanStaleLockFiles,
  cleanStaleLockFilesAcrossDirs,
  resetSessionWriteLockStateForTest,
} from "./session-write-lock.js";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-lock-boot-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  resetSessionWriteLockStateForTest();
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("cleanStaleLockFilesAcrossDirs watermarked boot sweep", () => {
  it("skips readdir on unchanged clean dirs across boots and re-scans only a dir where a lock appears", async () => {
    const root = await makeTempDir();
    const dirs: string[] = [];
    for (let i = 0; i < 30; i++) {
      const dir = path.join(root, `agent-${i}`, "sessions");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, `s-${i}.jsonl`), "{}\n", "utf-8");
      dirs.push(dir);
    }
    // Seed 2 stale locks (dead PID / ancient createdAt).
    const stalePayload = JSON.stringify({ pid: 999_999_991, createdAt: "2020-01-01T00:00:00.000Z" });
    await fs.writeFile(path.join(dirs[3], "s-3.jsonl.lock"), stalePayload, "utf-8");
    await fs.writeFile(path.join(dirs[17], "s-17.jsonl.lock"), stalePayload, "utf-8");

    let cleanMap: Record<string, string> = {};
    const readCleanMap = () => ({ ...cleanMap });
    const writeCleanMap = (next: Record<string, string>) => {
      cleanMap = { ...next };
    };

    // Boot 1: scans all 30 dirs, removes the 2 stale locks, records clean signatures.
    const boot1 = await cleanStaleLockFilesAcrossDirs({
      sessionsDirs: dirs,
      staleMs: 60_000,
      readCleanMap,
      writeCleanMap,
    });
    expect(boot1).toEqual({ scannedDirs: 30, skippedDirs: 0, cleanedCount: 2 });

    // Boot 2: all 30 dirs unchanged -> 0 scanned, 30 skipped, 0 readdir calls.
    const readdirSpy = vi.spyOn(fs, "readdir");
    const boot2 = await cleanStaleLockFilesAcrossDirs({
      sessionsDirs: dirs,
      staleMs: 60_000,
      readCleanMap,
      writeCleanMap,
    });
    expect(boot2).toEqual({ scannedDirs: 0, skippedDirs: 30, cleanedCount: 0 });
    expect(readdirSpy).not.toHaveBeenCalled();

    // Crash leaves a stale lock in dir 11 -> its dir mtime advances; boot 3 scans only dir 11.
    const newLock = path.join(dirs[11], "s-11.jsonl.lock");
    await fs.writeFile(newLock, stalePayload, "utf-8");
    const future = new Date(Date.now() + 5_000);
    await fs.utimes(dirs[11], future, future);

    const boot3 = await cleanStaleLockFilesAcrossDirs({
      sessionsDirs: dirs,
      staleMs: 60_000,
      readCleanMap,
      writeCleanMap,
    });
    expect(boot3).toEqual({ scannedDirs: 1, skippedDirs: 29, cleanedCount: 1 });
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    await expect(fs.stat(newLock)).rejects.toThrow();
  });

  it("never removes an actively held lock or a 0-byte lock currently being created", async () => {
    const root = await makeTempDir();
    const sessionFile = path.join(root, "live.jsonl");
    const held = await acquireSessionWriteLock({ sessionFile });

    // Simulate a second lock currently mid-creation (0 bytes, recorded in CREATING_LOCKS).
    const creatingLockPath = path.join(root, "creating.jsonl.lock");
    await fs.writeFile(creatingLockPath, "", "utf-8");
    __testing.creatingLocks.set(creatingLockPath, true);
    try {
      const result = await cleanStaleLockFiles({ sessionsDir: root, staleMs: 1, removeStale: true });
      expect(result.cleaned).toHaveLength(0);
      expect(result.locks).toHaveLength(2);
      expect(result.locks.every((lock) => !lock.removed && !lock.stale)).toBe(true);
      await expect(fs.stat(`${sessionFile}.lock`)).resolves.toBeTruthy();
      await expect(fs.stat(creatingLockPath)).resolves.toBeTruthy();

      // A directory containing an active or creating lock must NOT be watermarked clean.
      let writtenMap: Record<string, string> = {};
      await cleanStaleLockFilesAcrossDirs({
        sessionsDirs: [root],
        staleMs: 1,
        readCleanMap: () => ({}),
        writeCleanMap: (next) => {
          writtenMap = next;
        },
      });
      expect(writtenMap[path.resolve(root)]).toBeUndefined();
    } finally {
      __testing.creatingLocks.delete(creatingLockPath);
      await held.release();
    }
  });
});
