import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHROMIUM_PROCESS_SINGLETON_FILES = [
  "SingletonSocket",
  "SingletonCookie",
  "SingletonLock",
] as const;

export type ChromiumProcessSingletonOwner = {
  hostname: string;
  pid: number;
};

export type ChromiumProcessSingletonFileSystem = {
  readlinkSync: (filePath: string) => string;
  unlinkSync: (filePath: string) => void;
};

type ChromiumProcessSingletonPurgeReason = "hostname-mismatch" | "dead-pid" | "invalid-lock";

type ChromiumProcessSingletonPurgeResult =
  | { purged: false }
  | {
      purged: true;
      reason: ChromiumProcessSingletonPurgeReason;
      owner: ChromiumProcessSingletonOwner | null;
      lockTarget: string;
    };

const defaultFileSystem: ChromiumProcessSingletonFileSystem = {
  readlinkSync: (filePath) => fs.readlinkSync(filePath, "utf8"),
  unlinkSync: (filePath) => fs.unlinkSync(filePath),
};

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function readLockTarget(
  userDataDir: string,
  fileSystem: ChromiumProcessSingletonFileSystem,
): string | null {
  try {
    return fileSystem.readlinkSync(path.join(userDataDir, "SingletonLock"));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "EINVAL") {
      return null;
    }
    throw error;
  }
}

export function isChromiumProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM still proves that a process owns the PID. Only ESRCH proves it is gone.
    return errorCode(error) !== "ESRCH";
  }
}

export function readLiveChromiumProcessSingletonOwner(
  userDataDir: string,
  options: {
    hostname?: string;
    isProcessAlive?: (pid: number) => boolean;
    fileSystem?: ChromiumProcessSingletonFileSystem;
  } = {},
): ChromiumProcessSingletonOwner | null {
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const lockTarget = readLockTarget(userDataDir, fileSystem);
  if (!lockTarget) {
    return null;
  }
  const owner = parseChromiumProcessSingletonLockTarget(lockTarget);
  if (!owner || owner.hostname !== (options.hostname ?? os.hostname())) {
    return null;
  }
  if (!(options.isProcessAlive ?? isChromiumProcessAlive)(owner.pid)) {
    return null;
  }
  return owner;
}

function removeSingletonFilesIfLockMatches(params: {
  userDataDir: string;
  expectedLockTarget: string;
  fileSystem: ChromiumProcessSingletonFileSystem;
}): boolean {
  const currentTarget = readLockTarget(params.userDataDir, params.fileSystem);
  if (currentTarget !== params.expectedLockTarget) {
    return false;
  }

  let firstFailure: { name: string; error: unknown } | null = null;
  for (const name of CHROMIUM_PROCESS_SINGLETON_FILES) {
    try {
      params.fileSystem.unlinkSync(path.join(params.userDataDir, name));
    } catch (error) {
      if (errorCode(error) !== "ENOENT" && !firstFailure) {
        firstFailure = { name, error };
      }
    }
  }
  if (firstFailure) {
    throw new Error(
      `Failed to remove Chromium ${firstFailure.name}: ${String(firstFailure.error)}`,
    );
  }
  return true;
}

export function parseChromiumProcessSingletonLockTarget(
  lockTarget: string,
): ChromiumProcessSingletonOwner | null {
  const delimiterIndex = lockTarget.lastIndexOf("-");
  if (delimiterIndex <= 0 || delimiterIndex === lockTarget.length - 1) {
    return null;
  }

  const hostname = lockTarget.slice(0, delimiterIndex);
  const pidText = lockTarget.slice(delimiterIndex + 1);
  if (!/^\d+$/.test(pidText)) {
    return null;
  }
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  return { hostname, pid };
}

export function purgeStaleChromiumProcessSingleton(
  userDataDir: string,
  options: {
    hostname?: string;
    isProcessAlive?: (pid: number) => boolean;
    fileSystem?: ChromiumProcessSingletonFileSystem;
  } = {},
): ChromiumProcessSingletonPurgeResult {
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const lockTarget = readLockTarget(userDataDir, fileSystem);
  if (!lockTarget) {
    return { purged: false };
  }

  const owner = parseChromiumProcessSingletonLockTarget(lockTarget);
  const hostname = options.hostname ?? os.hostname();
  let reason: ChromiumProcessSingletonPurgeReason | null = null;
  if (!owner) {
    reason = "invalid-lock";
  } else if (owner.hostname !== hostname) {
    reason = "hostname-mismatch";
  } else if (!(options.isProcessAlive ?? isChromiumProcessAlive)(owner.pid)) {
    reason = "dead-pid";
  }

  if (!reason) {
    return { purged: false };
  }
  if (
    !removeSingletonFilesIfLockMatches({ userDataDir, expectedLockTarget: lockTarget, fileSystem })
  ) {
    return { purged: false };
  }
  return { purged: true, reason, owner, lockTarget };
}

export function removeOwnedChromiumProcessSingleton(
  userDataDir: string,
  options: {
    hostname?: string;
    pid: number;
    fileSystem?: ChromiumProcessSingletonFileSystem;
  },
): boolean {
  if (!Number.isSafeInteger(options.pid) || options.pid <= 0) {
    return false;
  }
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const lockTarget = readLockTarget(userDataDir, fileSystem);
  if (!lockTarget) {
    return false;
  }
  const owner = parseChromiumProcessSingletonLockTarget(lockTarget);
  if (owner?.hostname !== (options.hostname ?? os.hostname()) || owner.pid !== options.pid) {
    return false;
  }
  return removeSingletonFilesIfLockMatches({
    userDataDir,
    expectedLockTarget: lockTarget,
    fileSystem,
  });
}
