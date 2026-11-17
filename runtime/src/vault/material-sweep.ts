import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { parseBooleanValue } from "../utils/boolean.js";
import { parseVaultMaterialDirName, vaultMaterialSweepRoots, type VaultMaterialDirName } from "./material-dirs.js";
import { tryLockDirectory, type DirectoryLockResult } from "./material-lock.js";
import { scanProcessesForMaterialDirs, type ProcessScan } from "./material-proc-scan.js";

/** How often the gateway looks, besides once at boot. A key file should not outlive its launcher by long. */
export const VAULT_MATERIAL_SWEEP_INTERVAL_MS = 10 * 60_000;

/**
 * The kill switch: `PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP=1` in the gateway's environment (or the config's
 * `env.vars`) makes every run do nothing. Read on each run. The job still shows on Background Tasks.
 */
export const VAULT_MATERIAL_SWEEP_DISABLE_ENV = "PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP";

/**
 * A directory made by a helper that did not yet put the launcher's pid in its name
 * is not judged by age alone: it must also be a day old, no process may use it
 * (see `material-proc-scan.ts`), and no `player-one-vault file` launcher may be
 * running that it could belong to. A key file is written once, at the start of the
 * run, so a day is well past the run of a normal command, and the process scan
 * is what keeps one that is still running. Dirs from a current helper never use this.
 */
export const VAULT_MATERIAL_PRE_PID_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * The most directories one run deletes. Stale ones are a handful at most (one per
 * killed launcher), so a run that finds more has found something it does not
 * understand, and the rest wait for the next run and a person's look at the warning.
 */
export const VAULT_MATERIAL_SWEEP_MAX_REMOVALS = 50;

/**
 * How long a run waits for the process table. Every read is of `/proc` and none
 * follows a link, so this is for a process that is stuck, not a slow one; a scan
 * that is not done by then proves nothing and the run deletes nothing.
 */
export const VAULT_MATERIAL_SWEEP_SCAN_DEADLINE_MS = 20_000;

/** What the helper calls its key files (`material-<n>`, at most 32 of them). Nothing else in the directory is the sweep's to delete. */
const HELPER_FILE_NAME = /^material-\d{1,3}$/;

/** A warning about something that stays true every ten minutes is said once an hour. */
const REPEAT_WARNING_MS = 60 * 60_000;

const log = createTaggedLogger(createSubsystemLogger("vault/material-sweep"), "vault-material-sweep");

export type VaultMaterialSweepResult = {
  /** Directories deleted, with every file in them. */
  removed: number;
  /** Directories left because the launcher is still running, a process still uses them, or they are not yet old enough to judge. */
  kept: number;
  /** Named like the helper's but not its own to delete: a symlink, a file, another user's, another filesystem, or one holding anything the helper never makes. */
  skipped: number;
  /** Directories that could not be deleted, or a root that could not be read. */
  failed: number;
  /** Left because the process table could not be read in full (no /proc, hidepid, a failed read, too slow), so nothing could be said about who uses them. */
  unverified: number;
  /** Left because this run had already removed, or taken on, the most it does in one run. */
  overCap: number;
};

export type VaultMaterialSweepDeps = {
  roots?: string[];
  uid?: number;
  platform?: NodeJS.Platform;
  nowMs?: number;
  prePidMaxAgeMs?: number;
  maxRemovals?: number;
  scanDeadlineMs?: number;
  env?: NodeJS.ProcessEnv;
  isPidAlive?: (pid: number) => boolean;
  /** The device a directory is on, so a test can put one on another filesystem. */
  deviceOf?: (stats: fs.Stats) => number;
  /** The process table, so a test can build a small one. */
  procRoot?: string;
  /** Tries the directory's lock on its open descriptor (see `material-lock.ts`), so a test can decide who holds it. */
  lockDirectory?: (fd: number) => Promise<DirectoryLockResult>;
};

type Context = {
  uid: number;
  nowMs: number;
  prePidMaxAgeMs: number;
  maxRemovals: number;
  scanDeadlineMs: number;
  isPidAlive: (pid: number) => boolean;
  deviceOf: (stats: fs.Stats) => number;
  procRoot: string | undefined;
  lockDirectory: (fd: number) => Promise<DirectoryLockResult>;
  /** Set once a try of the lock could not be made, so the rest of the run does not spend the tool's time limit on every directory. */
  lockToolFailed: boolean;
};

/**
 * A directory that is the helper's, ours, whose launcher is not running and whose lock nobody holds: what is left is
 * whether anything else uses it. The handle holds the lock the sweep took, until the run closes it after the removal.
 */
type Candidate = {
  entryName: string;
  name: VaultMaterialDirName;
  path: string;
  handle: FileHandle;
};

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/** The effective uid, which is what a file the launcher makes is owned by. */
function currentUid(): number | undefined {
  try {
    if (typeof process.geteuid === "function") {
      return process.geteuid();
    }
    return typeof process.getuid === "function" ? process.getuid() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Signal 0 only asks whether the pid exists in the gateway's pid namespace, which is the launcher's: it needs the
 * broker's socket and a capability only the gateway's own container or host has. A pid another user owns exists,
 * and only ESRCH says it does not. A reused pid reads as alive, which keeps the directory.
 */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

/** True while the launcher is known to run: its pid is alive, or an old-helper directory is too young to judge. */
function launcherIsRunning(name: VaultMaterialDirName, stats: fs.Stats, context: Context): boolean {
  if (name.kind === "launcher-pid") {
    return context.isPidAlive(name.pid);
  }
  return context.nowMs - Math.max(stats.mtimeMs, stats.ctimeMs) <= context.prePidMaxAgeMs;
}

const lastWarnedAtMs = new Map<string, number>();

/** One warning an hour for each thing that stays true, so one does not hide another. */
function warnOncePerHour(kind: string, fields: Record<string, unknown>, message: string): void {
  const now = Date.now();
  if (now - (lastWarnedAtMs.get(kind) ?? 0) < REPEAT_WARNING_MS) {
    return;
  }
  lastWarnedAtMs.set(kind, now);
  log.warn({ evt: "vault-material-sweep", ...fields }, message);
}

let disabledNoticeLogged = false;

/**
 * The scan of an earlier run that has not finished (a read stuck on a process that is itself stuck). The run
 * that gave up on it stopped it at its next step, but a read already waiting cannot be cancelled, so the next
 * run does not start another on top of it and use up the threads that every file read of the gateway shares.
 */
let scanInFlight: Promise<unknown> | undefined;

/** Resolves when no scan is still running from an earlier run. For a test that left one stuck on purpose. */
export function settleVaultMaterialScans(): Promise<unknown> {
  return scanInFlight ?? Promise.resolve();
}

/**
 * The names in the directory when every one is a regular file this user owns and
 * the helper's own name for a key file; undefined when there is anything else. The
 * sweep deletes only what the helper makes, so a directory that holds a subdirectory,
 * a link, a pipe, someone else's file or a file the helper never names is not the
 * helper's (or is not only the helper's) and is left, untouched, for a person.
 */
async function helperFilesOnly(directory: string, uid: number): Promise<string[] | undefined> {
  const names = await fsp.readdir(directory);
  for (const name of names) {
    const stats = await fsp.lstat(`${directory}/${name}`);
    if (!stats.isFile() || stats.uid !== uid || !HELPER_FILE_NAME.test(name)) {
      return undefined;
    }
  }
  return names;
}

/**
 * Unlinks each key file and removes the directory, the way the launcher's own cleanup does. The
 * bytes are not rewritten first: a process this sweep failed to see that still has the file open or
 * mapped keeps its key through an unlink, and would read zeros after a rewrite.
 */
async function removeCandidate(
  candidate: Candidate,
  context: Context,
): Promise<"removed" | "skipped" | "failed" | "gone"> {
  try {
    const directory = `/proc/self/fd/${candidate.handle.fd}`;
    const names = await helperFilesOnly(directory, context.uid);
    if (!names) {
      return "skipped";
    }
    for (const name of names) {
      await fsp.unlink(`${directory}/${name}`);
    }
    await fsp.rmdir(candidate.path);
    return "removed";
  } catch (error) {
    // "Gone" is a directory that vanished under us. An ENOENT from inside (no /proc, say) leaves it standing, and that is a failure.
    return errorCode(error) === "ENOENT" &&
      !(await fsp.lstat(candidate.path).then(
        () => true,
        () => false,
      ))
      ? "gone"
      : "failed";
  }
}

/**
 * Tries the directory's lock, which the helper holds for as long as the launcher or the command it started uses the
 * directory (see `material-lock.ts`). A held lock always means keep: it is the one signal that survives a launcher
 * killed in another pid namespace, and a command that hides what it holds. A lock this takes stays taken on the
 * candidate's handle, so the directory is the sweep's alone until the run closes it. A directory from a helper that
 * did not yet put the pid in its name has no lock to try, and one the lock cannot be tried on is judged as before,
 * by the process scan.
 */
async function lockIsHeld(handle: FileHandle, context: Context): Promise<boolean> {
  if (context.lockToolFailed) {
    return false;
  }
  const outcome = await context.lockDirectory(handle.fd);
  if (outcome === "unknown") {
    context.lockToolFailed = true;
    warnOncePerHour(
      "lock-unknown",
      {},
      "could not try the key-file directories' locks (the flock tool is missing or failed); the process scan alone decides",
    );
  }
  return outcome === "held";
}

/** Opens the directory and decides what can be decided without looking at other processes: whose it is, whether its launcher runs and whether its lock is held. */
async function openCandidate(
  root: string,
  entryName: string,
  name: VaultMaterialDirName,
  rootDevice: number,
  context: Context,
  result: VaultMaterialSweepResult,
): Promise<Candidate | undefined> {
  const candidate = path.join(root, entryName);
  let handle: FileHandle;
  try {
    // One open that refuses a symlink, a file or a pipe: what is read and deleted below is this directory, whatever the name is later made to point at.
    handle = await fsp.open(candidate, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return undefined;
    }
    // A symlink (ELOOP), a file or pipe (ENOTDIR) or a directory it may not open is not the helper's to delete; anything else (out of descriptors) is a failure.
    result[code === "ELOOP" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM" ? "skipped" : "failed"] += 1;
    return undefined;
  }
  let keep = false;
  try {
    const stats = await handle.stat();
    if (stats.uid !== context.uid || context.deviceOf(stats) !== rootDevice) {
      result.skipped += 1;
    } else if (launcherIsRunning(name, stats, context)) {
      result.kept += 1;
    } else if (name.kind === "launcher-pid" && (await lockIsHeld(handle, context))) {
      result.kept += 1;
    } else {
      keep = true;
      return { entryName, name, path: candidate, handle };
    }
  } catch {
    result.failed += 1;
  } finally {
    if (!keep) {
      await handle.close().catch(() => undefined);
    }
  }
  return undefined;
}

async function collectRoot(
  root: string,
  context: Context,
  result: VaultMaterialSweepResult,
  candidates: Candidate[],
): Promise<void> {
  let rootDevice: number;
  try {
    rootDevice = context.deviceOf(await fsp.stat(root));
  } catch (error) {
    result.failed += errorCode(error) === "ENOENT" ? 0 : 1;
    return;
  }
  try {
    for await (const entry of await fsp.opendir(root)) {
      const name = parseVaultMaterialDirName(entry.name);
      if (!name) {
        continue;
      }
      if (candidates.length >= context.maxRemovals * 2) {
        // Each candidate holds a descriptor until the run ends; a run this crowded is not one to hold hundreds of them for.
        result.overCap += 1;
        continue;
      }
      const opened = await openCandidate(root, entry.name, name, rootDevice, context, result);
      if (opened) {
        candidates.push(opened);
      }
    }
  } catch {
    result.failed += 1;
  }
}

/**
 * Every directory in `candidates` has a dead (or unknown, and old) launcher. The
 * last question is whether anything else uses it, and the answer is only trusted
 * when the whole process table was read. Returns how many of this user's own
 * processes it was not allowed to look into.
 */
async function judgeCandidates(
  candidates: Candidate[],
  context: Context,
  result: VaultMaterialSweepResult,
): Promise<number> {
  let scan: ProcessScan | undefined;
  if (!scanInFlight) {
    try {
      scan = await withTimeout(
        (signal) => {
          const work = scanProcessesForMaterialDirs(
            candidates.map((candidate) => ({
              name: candidate.entryName,
              launcherPid: candidate.name.kind === "launcher-pid" ? candidate.name.pid : undefined,
            })),
            { procRoot: context.procRoot, selfPid: process.pid, uid: context.uid, signal },
          );
          const inFlight = work.then(
            () => undefined,
            () => undefined,
          );
          scanInFlight = inFlight;
          void inFlight.then(() => {
            if (scanInFlight === inFlight) {
              scanInFlight = undefined;
            }
          });
          return work;
        },
        { timeoutMs: context.scanDeadlineMs, label: "vault key-file process scan" },
      );
    } catch {
      // Too slow, or a failure of the scan itself: either way nothing is known.
      scan = undefined;
    }
  }
  if (!scan?.complete) {
    result.unverified += candidates.length;
    warnOncePerHour(
      "unverified",
      { unverified: candidates.length },
      "left stale-looking key-file directories alone: the process table could not be read in full (no /proc, hidepid, a failed read, or too slow), so it cannot be said that nothing uses them",
    );
    return 0;
  }
  for (const candidate of candidates) {
    if (scan.inUse.has(candidate.entryName)) {
      result.kept += 1;
    } else if (candidate.name.kind === "pre-pid" && scan.fileLauncherRunning) {
      // The directory has no pid in its name, so it cannot be said which launcher is its.
      result.kept += 1;
    } else if (result.removed >= context.maxRemovals) {
      result.overCap += 1;
    } else {
      const outcome = await removeCandidate(candidate, context);
      if (outcome !== "gone") {
        result[outcome] += 1;
      }
    }
  }
  return scan.unseen;
}

/**
 * Deletes the key-file directories a killed `player-one-vault file` launcher left
 * behind. A normal exit removes its own, so what is found here is a launcher that
 * was killed (SIGKILL, the out-of-memory killer, a gateway or container restart).
 *
 * It deletes a directory only when no process it can read shows a use of it:
 *
 * - a direct child of a root, named exactly as the helper names it, a real
 *   directory (never a symlink) of this user on the root's own filesystem, holding
 *   nothing but the helper's own `material-<n>` files;
 * - whose launcher is not running: its pid in the name is dead, or a directory
 *   with no pid in its name is a day old and no `player-one-vault file` launcher
 *   is running at all;
 * - whose lock nobody holds: the helper holds an `flock` on its directory while the
 *   launcher or its command runs (see `material-lock.ts`), and a held lock keeps the
 *   directory before anything else is looked at. A free lock proves nothing on its own
 *   (an old helper never takes one), so the rest still has to pass;
 * - and no process it can see has a descriptor on it, a mapping of it, or its name
 *   in its environment or arguments, and none is in the launcher's process group or
 *   session (the command the launcher started outlives a launcher that was killed),
 *   on a process table it could read without a failure (see `material-proc-scan.ts`
 *   for what it cannot see).
 *
 * At most `VAULT_MATERIAL_SWEEP_MAX_REMOVALS` a run, and none when
 * `PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP` is set. Linux only, like the helper.
 * Counts, never names.
 */
export async function sweepStaleVaultMaterialDirs(
  deps: VaultMaterialSweepDeps = {},
): Promise<VaultMaterialSweepResult> {
  const result: VaultMaterialSweepResult = { removed: 0, kept: 0, skipped: 0, failed: 0, unverified: 0, overCap: 0 };
  if (parseBooleanValue((deps.env ?? process.env)[VAULT_MATERIAL_SWEEP_DISABLE_ENV]) === true) {
    if (!disabledNoticeLogged) {
      disabledNoticeLogged = true;
      log.info({ evt: "vault-material-sweep" }, `key-file sweep is off (${VAULT_MATERIAL_SWEEP_DISABLE_ENV})`);
    }
    return result;
  }
  const uid = deps.uid ?? currentUid();
  if ((deps.platform ?? process.platform) !== "linux" || uid === undefined) {
    return result;
  }
  const context: Context = {
    uid,
    nowMs: deps.nowMs ?? Date.now(),
    prePidMaxAgeMs: deps.prePidMaxAgeMs ?? VAULT_MATERIAL_PRE_PID_MAX_AGE_MS,
    maxRemovals: deps.maxRemovals ?? VAULT_MATERIAL_SWEEP_MAX_REMOVALS,
    scanDeadlineMs: deps.scanDeadlineMs ?? VAULT_MATERIAL_SWEEP_SCAN_DEADLINE_MS,
    isPidAlive: deps.isPidAlive ?? pidIsAlive,
    deviceOf: deps.deviceOf ?? ((stats) => stats.dev),
    procRoot: deps.procRoot,
    lockDirectory: deps.lockDirectory ?? ((fd) => tryLockDirectory(fd)),
    lockToolFailed: false,
  };
  const candidates: Candidate[] = [];
  let unseenProcesses = 0;
  try {
    for (const root of deps.roots ?? vaultMaterialSweepRoots()) {
      await collectRoot(root, context, result, candidates);
    }
    if (candidates.length > 0) {
      unseenProcesses = await judgeCandidates(candidates, context, result);
    }
  } finally {
    await Promise.all(candidates.map((candidate) => candidate.handle.close().catch(() => undefined)));
  }
  if (result.removed > 0) {
    log.info(
      { evt: "vault-material-sweep", ...result, unseenProcesses },
      "removed key-file directories a killed launcher left behind",
    );
  }
  if (result.overCap > 0) {
    log.warn(
      { evt: "vault-material-sweep", removed: result.removed, overCap: result.overCap },
      `more than ${context.maxRemovals} key-file directories to look at in one run; the rest wait for the next run. Look at what is making them`,
    );
  }
  return result;
}
