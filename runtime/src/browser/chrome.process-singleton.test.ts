import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  hasLiveChromiumProcessGroupMember,
  isChromiumProcessAlive,
  parseChromiumProcessSingletonLockTarget,
  purgeStaleChromiumProcessSingleton,
  readLiveChromiumProcessSingletonOwner,
  removeOwnedChromiumProcessSingleton,
  type ChromiumProcessSingletonFileSystem,
} from "./chrome.process-singleton.js";

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function createFakeFileSystem(
  userDataDir: string,
  entries: Record<string, string> = {},
): ChromiumProcessSingletonFileSystem & { deleted: string[] } {
  const files = new Map(Object.entries(entries).map(([name, value]) => [path.join(userDataDir, name), value]));
  const deleted: string[] = [];
  return {
    deleted,
    readlinkSync(filePath) {
      const value = files.get(filePath);
      if (value === undefined) {
        throw fsError("ENOENT");
      }
      return value;
    },
    unlinkSync(filePath) {
      if (!files.delete(filePath)) {
        throw fsError("ENOENT");
      }
      deleted.push(path.basename(filePath));
    },
  };
}

describe("Chromium ProcessSingleton cleanup", () => {
  const userDataDir = path.join("browser", "player-one", "user-data");

  it("parses the PID after the final hostname delimiter", () => {
    expect(parseChromiumProcessSingletonLockTarget("tenant-browser-pod-16976")).toEqual({
      hostname: "tenant-browser-pod",
      pid: 16976,
    });
    expect(parseChromiumProcessSingletonLockTarget("missing-pid-")).toBeNull();
    expect(parseChromiumProcessSingletonLockTarget("missing-hostname-42")).toEqual({
      hostname: "missing-hostname",
      pid: 42,
    });
  });

  it("purges all singleton files when the lock belongs to another host", () => {
    const fileSystem = createFakeFileSystem(userDataDir, {
      SingletonLock: "deleted-pod-42",
      SingletonSocket: "socket",
      SingletonCookie: "cookie",
    });
    const isProcessAlive = vi.fn(() => true);

    const result = purgeStaleChromiumProcessSingleton(userDataDir, {
      hostname: "current-pod",
      isProcessAlive,
      fileSystem,
    });

    expect(result).toMatchObject({
      purged: true,
      reason: "hostname-mismatch",
      owner: { hostname: "deleted-pod", pid: 42 },
    });
    expect(isProcessAlive).not.toHaveBeenCalled();
    expect(fileSystem.deleted).toEqual(["SingletonSocket", "SingletonCookie", "SingletonLock"]);
  });

  it("purges a same-host lock only when its PID is dead", () => {
    const deadFileSystem = createFakeFileSystem(userDataDir, {
      SingletonLock: "current-pod-99",
    });
    const liveFileSystem = createFakeFileSystem(userDataDir, {
      SingletonLock: "current-pod-100",
    });

    expect(
      purgeStaleChromiumProcessSingleton(userDataDir, {
        hostname: "current-pod",
        isProcessAlive: () => false,
        fileSystem: deadFileSystem,
      }),
    ).toMatchObject({ purged: true, reason: "dead-pid" });
    expect(
      purgeStaleChromiumProcessSingleton(userDataDir, {
        hostname: "current-pod",
        isProcessAlive: () => true,
        fileSystem: liveFileSystem,
      }),
    ).toEqual({ purged: false });
    expect(liveFileSystem.deleted).toEqual([]);
  });

  it("returns an owner only for a live same-host process", () => {
    const liveFileSystem = createFakeFileSystem(userDataDir, {
      SingletonLock: "current-pod-100",
    });

    expect(
      readLiveChromiumProcessSingletonOwner(userDataDir, {
        hostname: "current-pod",
        isProcessAlive: () => true,
        fileSystem: liveFileSystem,
      }),
    ).toEqual({ hostname: "current-pod", pid: 100 });
    expect(
      readLiveChromiumProcessSingletonOwner(userDataDir, {
        hostname: "another-pod",
        isProcessAlive: () => true,
        fileSystem: liveFileSystem,
      }),
    ).toBeNull();
    expect(
      readLiveChromiumProcessSingletonOwner(userDataDir, {
        hostname: "current-pod",
        isProcessAlive: () => false,
        fileSystem: liveFileSystem,
      }),
    ).toBeNull();
  });

  it("does not delete a lock that changes during stale-lock inspection", () => {
    const deleted: string[] = [];
    const readlinkSync = vi
      .fn<ChromiumProcessSingletonFileSystem["readlinkSync"]>()
      .mockReturnValueOnce("deleted-pod-42")
      .mockReturnValueOnce("current-pod-77");
    const fileSystem: ChromiumProcessSingletonFileSystem = {
      readlinkSync,
      unlinkSync: (filePath) => deleted.push(filePath),
    };

    expect(
      purgeStaleChromiumProcessSingleton(userDataDir, {
        hostname: "current-pod",
        isProcessAlive: () => false,
        fileSystem,
      }),
    ).toEqual({ purged: false });
    expect(deleted).toEqual([]);
  });

  it("removes shutdown leftovers only when the lock still belongs to that browser", () => {
    const ownedFileSystem = createFakeFileSystem(userDataDir, {
      SingletonLock: "current-pod-123",
      SingletonSocket: "socket",
      SingletonCookie: "cookie",
    });
    const replacedFileSystem = createFakeFileSystem(userDataDir, {
      SingletonLock: "current-pod-456",
    });

    expect(
      removeOwnedChromiumProcessSingleton(userDataDir, {
        hostname: "current-pod",
        pid: 123,
        fileSystem: ownedFileSystem,
      }),
    ).toBe(true);
    expect(ownedFileSystem.deleted).toEqual(["SingletonSocket", "SingletonCookie", "SingletonLock"]);
    expect(
      removeOwnedChromiumProcessSingleton(userDataDir, {
        hostname: "current-pod",
        pid: 123,
        fileSystem: replacedFileSystem,
      }),
    ).toBe(false);
    expect(replacedFileSystem.deleted).toEqual([]);
  });
});

// old tracker #847: kill(pid, 0) and kill(-pgid, 0) both succeed for zombies,
// which is what Chromium's children become under a PID 1 that never reaps.
describe.runIf(process.platform === "linux")("zombie-aware process liveness", () => {
  function fakeProcRoot(entries: Record<number, { state: string; pgrp: number }>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-fake-proc-"));
    for (const [pid, entry] of Object.entries(entries)) {
      fs.mkdirSync(path.join(root, pid));
      // Field layout of /proc/<pid>/stat: pid (comm) state ppid pgrp ...
      fs.writeFileSync(
        path.join(root, pid, "stat"),
        `${pid} (chrome (renderer)) ${entry.state} 1 ${entry.pgrp} ${entry.pgrp} 0 -1 4194560`,
      );
    }
    fs.mkdirSync(path.join(root, "self"));
    return root;
  }

  it("counts a zombie as exited even though signal 0 still reaches it", () => {
    const procRoot = fakeProcRoot({ [process.pid]: { state: "Z", pgrp: process.pid } });
    try {
      expect(isChromiumProcessAlive(process.pid, { procRoot })).toBe(false);
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it("counts a running process as alive", () => {
    const procRoot = fakeProcRoot({ [process.pid]: { state: "S", pgrp: process.pid } });
    try {
      expect(isChromiumProcessAlive(process.pid, { procRoot })).toBe(true);
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it("sees a process group of zombies as having no live member", () => {
    const procRoot = fakeProcRoot({
      501: { state: "Z", pgrp: 500 },
      502: { state: "Z", pgrp: 500 },
      601: { state: "S", pgrp: 600 },
    });
    try {
      expect(hasLiveChromiumProcessGroupMember(500, { procRoot })).toBe(false);
      expect(hasLiveChromiumProcessGroupMember(600, { procRoot })).toBe(true);
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it("answers null when the process table cannot be read", () => {
    expect(hasLiveChromiumProcessGroupMember(500, { procRoot: "/nonexistent-proc-root" })).toBeNull();
  });
});
