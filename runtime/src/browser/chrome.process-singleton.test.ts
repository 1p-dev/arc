import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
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
  const files = new Map(
    Object.entries(entries).map(([name, value]) => [path.join(userDataDir, name), value]),
  );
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
  const userDataDir = path.join("browser", "openclaw", "user-data");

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
    expect(ownedFileSystem.deleted).toEqual([
      "SingletonSocket",
      "SingletonCookie",
      "SingletonLock",
    ]);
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
