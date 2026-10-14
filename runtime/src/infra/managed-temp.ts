import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolvePreferredPlayerOneTmpDir } from "./tmp-player-one-dir.js";

export const MANAGED_PLAYER_ONE_TMP_SUBDIRECTORY = "managed";
export const MANAGED_PLAYER_ONE_TMP_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const MANAGED_PLAYER_ONE_TMP_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;

const PRIVATE_DIRECTORY_MODE = 0o700;

type DirectoryIdentity = {
  dev: number;
  ino: number;
  mode: number;
  uid: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

type ManagedRootAnchor = {
  accessRoot: string;
  assertIdentity(): Promise<void>;
  close(): Promise<void>;
};

type ManagedTempReapOptions = {
  nowMs?: number;
  maxAgeMs?: number;
  beforeDeleteForTest?: (candidate: string) => Promise<void>;
};

export type ManagedTempReapResult = {
  removed: number;
  skipped: number;
  failed: number;
};

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === code;
}

function currentUid(): number | undefined {
  try {
    return typeof process.getuid === "function" ? process.getuid() : undefined;
  } catch {
    return undefined;
  }
}

function assertPrivateOwnedDirectory(stats: DirectoryIdentity, label: string): void {
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} is not a real directory`);
  }
  const uid = currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error(`${label} is not owned by the gateway user`);
  }
  if (uid !== undefined && (stats.mode & 0o022) !== 0) {
    throw new Error(`${label} is writable by another user`);
  }
}

function sameIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sanitizePrefix(prefix: string): string {
  const normalized = prefix.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${normalized || "tmp"}-`;
}

export function resolveManagedPlayerOneTmpDir(): string {
  const preferredRoot = resolvePreferredPlayerOneTmpDir();
  const preferredStats = fs.lstatSync(preferredRoot);
  assertPrivateOwnedDirectory(preferredStats, "Player One temp root");
  const canonicalPreferredRoot = fs.realpathSync(preferredRoot);
  const canonicalPreferredStats = fs.lstatSync(canonicalPreferredRoot);
  assertPrivateOwnedDirectory(canonicalPreferredStats, "Canonical Player One temp root");
  if (!sameIdentity(preferredStats, canonicalPreferredStats)) {
    throw new Error("Player One temp root identity changed during validation");
  }

  const managedRoot = path.join(canonicalPreferredRoot, MANAGED_PLAYER_ONE_TMP_SUBDIRECTORY);
  try {
    fs.mkdirSync(managedRoot, { mode: PRIVATE_DIRECTORY_MODE });
    fs.chmodSync(managedRoot, PRIVATE_DIRECTORY_MODE);
  } catch (error) {
    if (!isNodeErrorWithCode(error, "EEXIST")) {
      throw error;
    }
  }

  let managedStats = fs.lstatSync(managedRoot);
  if (
    managedStats.isDirectory() &&
    !managedStats.isSymbolicLink() &&
    (currentUid() === undefined || managedStats.uid === currentUid()) &&
    (managedStats.mode & 0o022) !== 0
  ) {
    fs.chmodSync(managedRoot, PRIVATE_DIRECTORY_MODE);
    managedStats = fs.lstatSync(managedRoot);
  }
  assertPrivateOwnedDirectory(managedStats, "Managed Player One temp root");

  const canonicalManagedRoot = fs.realpathSync(managedRoot);
  if (path.dirname(canonicalManagedRoot) !== canonicalPreferredRoot) {
    throw new Error("Managed Player One temp root escaped its parent");
  }
  const canonicalManagedStats = fs.lstatSync(canonicalManagedRoot);
  assertPrivateOwnedDirectory(canonicalManagedStats, "Canonical managed Player One temp root");
  if (!sameIdentity(managedStats, canonicalManagedStats)) {
    throw new Error("Managed Player One temp root identity changed during validation");
  }
  return canonicalManagedRoot;
}

export async function createManagedTempDir(prefix: string): Promise<string> {
  const directory = await fsp.mkdtemp(path.join(resolveManagedPlayerOneTmpDir(), sanitizePrefix(prefix)));
  await fsp.chmod(directory, PRIVATE_DIRECTORY_MODE);
  return directory;
}

export function createManagedTempDirSync(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(resolveManagedPlayerOneTmpDir(), sanitizePrefix(prefix)));
  fs.chmodSync(directory, PRIVATE_DIRECTORY_MODE);
  return directory;
}

async function validateManagedRoot(rootDir: string): Promise<{
  canonicalRoot: string;
  identity: DirectoryIdentity;
}> {
  const resolvedRoot = path.resolve(rootDir);
  const rootStats = await fsp.lstat(resolvedRoot);
  assertPrivateOwnedDirectory(rootStats, "Managed Player One temp reaper root");
  const canonicalRoot = await fsp.realpath(resolvedRoot);
  const canonicalStats = await fsp.lstat(canonicalRoot);
  assertPrivateOwnedDirectory(canonicalStats, "Canonical managed Player One temp reaper root");
  if (!sameIdentity(rootStats, canonicalStats)) {
    throw new Error("Managed Player One temp reaper root identity changed during validation");
  }
  return { canonicalRoot, identity: rootStats };
}

function newestIdentityTime(stats: fs.Stats): number {
  return Math.max(stats.birthtimeMs, stats.ctimeMs, stats.mtimeMs);
}

function isDirectChild(root: string, candidate: string, name: string): boolean {
  return path.dirname(candidate) === root && path.basename(candidate) === name;
}

async function assertRootIdentity(root: string, expected: DirectoryIdentity): Promise<void> {
  const current = await fsp.lstat(root);
  assertPrivateOwnedDirectory(current, "Managed Player One temp reaper root");
  if (!sameIdentity(current, expected)) {
    throw new Error("Managed Player One temp reaper root changed during cleanup");
  }
}

async function openManagedRootAnchor(canonicalRoot: string, expected: DirectoryIdentity): Promise<ManagedRootAnchor> {
  if (process.platform !== "linux") {
    return {
      accessRoot: canonicalRoot,
      assertIdentity: async () => await assertRootIdentity(canonicalRoot, expected),
      close: async () => {},
    };
  }

  const handle = await fsp.open(
    canonicalRoot,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    const handleStats = await handle.stat();
    assertPrivateOwnedDirectory(handleStats, "Managed Player One temp reaper root handle");
    if (!sameIdentity(handleStats, expected)) {
      throw new Error("Managed Player One temp reaper root changed before opening its handle");
    }

    const accessRoot = `/proc/self/fd/${handle.fd}`;
    const anchoredRoot = await fsp.realpath(accessRoot);
    const anchoredStats = await fsp.lstat(anchoredRoot);
    assertPrivateOwnedDirectory(anchoredStats, "Anchored managed Player One temp reaper root");
    if (!sameIdentity(anchoredStats, expected)) {
      throw new Error("Managed Player One temp reaper root handle resolved to another directory");
    }

    return {
      accessRoot,
      assertIdentity: async () => {
        const current = await handle.stat();
        assertPrivateOwnedDirectory(current, "Managed Player One temp reaper root handle");
        if (!sameIdentity(current, expected)) {
          throw new Error("Managed Player One temp reaper root handle changed during cleanup");
        }
      },
      close: async () => await handle.close(),
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function reapStaleManagedTempEntriesInRoot(
  rootDir: string,
  options: ManagedTempReapOptions = {},
): Promise<ManagedTempReapResult> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? MANAGED_PLAYER_ONE_TMP_MAX_AGE_MS;
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error("Invalid managed Player One temp reaper time boundary");
  }

  const { canonicalRoot, identity: rootIdentity } = await validateManagedRoot(rootDir);
  const result: ManagedTempReapResult = { removed: 0, skipped: 0, failed: 0 };
  const anchor = await openManagedRootAnchor(canonicalRoot, rootIdentity);
  try {
    const directory = await fsp.opendir(anchor.accessRoot);
    for await (const entry of directory) {
      const candidate = path.resolve(anchor.accessRoot, entry.name);
      if (!isDirectChild(anchor.accessRoot, candidate, entry.name)) {
        result.skipped += 1;
        continue;
      }

      try {
        const initialStats = await fsp.lstat(candidate);
        if (nowMs - newestIdentityTime(initialStats) <= maxAgeMs) {
          result.skipped += 1;
          continue;
        }
        if (!initialStats.isDirectory() && !initialStats.isFile() && !initialStats.isSymbolicLink()) {
          result.skipped += 1;
          continue;
        }

        await anchor.assertIdentity();
        if (initialStats.isDirectory()) {
          const canonicalCandidate = await fsp.realpath(candidate);
          const canonicalAnchor = await fsp.realpath(anchor.accessRoot);
          if (path.dirname(canonicalCandidate) !== canonicalAnchor) {
            result.skipped += 1;
            continue;
          }
          const canonicalStats = await fsp.lstat(canonicalCandidate);
          if (!sameIdentity(initialStats, canonicalStats)) {
            result.skipped += 1;
            continue;
          }
        }

        const finalStats = await fsp.lstat(candidate);
        if (!sameIdentity(initialStats, finalStats) || nowMs - newestIdentityTime(finalStats) <= maxAgeMs) {
          result.skipped += 1;
          continue;
        }

        await options.beforeDeleteForTest?.(candidate);
        await anchor.assertIdentity();

        if (finalStats.isDirectory()) {
          await fsp.rm(candidate, {
            recursive: true,
            force: false,
            maxRetries: 2,
            retryDelay: 50,
          });
        } else {
          await fsp.unlink(candidate);
        }
        result.removed += 1;
      } catch (error) {
        if (isNodeErrorWithCode(error, "ENOENT")) {
          result.skipped += 1;
        } else {
          result.failed += 1;
        }
      }
    }
  } finally {
    await anchor.close();
  }
  return result;
}

export async function reapStaleManagedTempEntries(
  options: {
    nowMs?: number;
    maxAgeMs?: number;
  } = {},
): Promise<ManagedTempReapResult> {
  return await reapStaleManagedTempEntriesInRoot(resolveManagedPlayerOneTmpDir(), options);
}

export const managedTempTesting = {
  reapStaleManagedTempEntriesInRoot,
};
