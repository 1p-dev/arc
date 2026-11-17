import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { parseBooleanValue } from "../utils/boolean.js";
import { parseVaultMaterialDirName, vaultMaterialSweepRoots, type VaultMaterialDirName } from "./material-dirs.js";
import { scanProcessesForMaterialDirs, type ProcessScan, type ScanTarget } from "./material-proc-scan.js";

/** How often the gateway looks, besides once at boot. A key file should not outlive its launcher by long. */
export const VAULT_MATERIAL_SWEEP_INTERVAL_MS = 10 * 60_000;

/**
 * The kill switch: `PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP=1` in the gateway's environment (or the config's
 * `env.vars`) makes every run do nothing. Read on each run. The job still shows on Background Tasks.
 */
export const VAULT_MATERIAL_SWEEP_DISABLE_ENV = "PLAYER_ONE_DISABLE_VAULT_MATERIAL_SWEEP";

/**
 * A directory made by a helper that did not yet put the launcher's pid in its name
 * is not judged by age alone: it must also be a day old, and no process may use it
 * (see `material-proc-scan.ts`) and no `player-one-vault file` launcher may be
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

/** A key is small. Anything larger is not one, and is removed without being rewritten. */
const MAX_OVERWRITE_BYTES = 1024 * 1024;

/** What the helper calls its key files (`material-<n>`, at most 32 of them). Nothing else in the directory is the sweep's to delete. */
const HELPER_FILE_NAME = /^material-\d{1,3}$/;

/** A warning about something that stays true every ten minutes is said once an hour. */
const REPEAT_WARNING_MS = 60 * 60_000;

const log = createTaggedLogger(createSubsystemLogger("vault/material-sweep"), "vault-material-sweep");

export type VaultMaterialSweepResult = {
  /** Stale directories deleted, with every file in them. */
  removed: number;
  /** Directories left because the launcher is still running, a process still uses them, or they are not yet old enough to judge. */
  kept: number;
  /** Named like the helper's but not its own to delete: a symlink, a file, another user's, another filesystem, or one holding anything the helper never makes. */
  skipped: number;
  /** Directories that could not be deleted, or a root that could not be read. */
  failed: number;
  /** Stale by name and age, left because the process table could not be read in full (no /proc, or hidepid), so no one could say nothing uses them. */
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
  env?: NodeJS.ProcessEnv;
  isPidAlive?: (pid: number) => boolean;
  /** The device a directory is on, so a test can put one on another filesystem. */
  deviceOf?: (stats: fs.Stats) => number;
  /** The process table, so a test can build a small one. */
  procRoot?: string;
};

type Context = {
  uid: number;
  nowMs: number;
  prePidMaxAgeMs: number;
  maxRemovals: number;
  isPidAlive: (pid: number) => boolean;
  deviceOf: (stats: fs.Stats) => number;
  procRoot: string | undefined;
};

/** A directory that is the helper's, ours, and whose launcher is not running: what is left is whether anything else uses it. */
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

/** Signal 0 only asks whether the pid exists. A pid another user owns exists, and only ESRCH says it does not. A reused pid reads as alive, which keeps the directory. */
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

let lastWarnedAtMs = 0;

function warnOncePerHour(fields: Record<string, unknown>, message: string): void {
  const now = Date.now();
  if (now - lastWarnedAtMs < REPEAT_WARNING_MS) {
    return;
  }
  lastWarnedAtMs = now;
  log.warn({ evt: "vault-material-sweep", ...fields }, message);
}

let disabledNoticeLogged = false;

/** Zeros over the bytes first, on the file the descriptor names and never through a link, then the unlink that matters. */
async function overwriteThenUnlink(file: string, uid: number): Promise<void> {
  try {
    // O_NONBLOCK: a pipe swapped in for the file since the lstat would otherwise hold this open until something reads it, and the sweep with it.
    const handle = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stats = await handle.stat();
      // A second link to the inode would put the zeros in a file that is not ours to change.
      if (
        stats.isFile() &&
        stats.uid === uid &&
        stats.nlink === 1 &&
        stats.size > 0 &&
        stats.size <= MAX_OVERWRITE_BYTES
      ) {
        await handle.write(Buffer.alloc(stats.size));
        await handle.datasync();
      }
    } finally {
      await handle.close();
    }
  } catch {
    // The overwrite is a courtesy on top of the unlink. A file that cannot be opened for writing still gets unlinked.
  }
  await fsp.unlink(file);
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

/** `device:inode` for the directory and each file in it: how a process holding one open is recognised under any path. */
async function identitiesOf(candidate: Candidate): Promise<Set<string>> {
  const identities = new Set<string>();
  try {
    const stats = await candidate.handle.stat();
    identities.add(`${stats.dev}:${stats.ino}`);
    const directory = `/proc/self/fd/${candidate.handle.fd}`;
    for (const name of await fsp.readdir(directory)) {
      const file = await fsp.lstat(`${directory}/${name}`);
      identities.add(`${file.dev}:${file.ino}`);
    }
  } catch {
    // What could not be read is not matched by inode; the name is still looked for.
  }
  return identities;
}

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
      await overwriteThenUnlink(`${directory}/${name}`, context.uid);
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

/** Opens the directory and decides what can be decided without looking at other processes: whose it is and whether its launcher runs. */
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
    if (errorCode(error) !== "ENOENT") {
      result.skipped += 1;
    }
    return undefined;
  }
  let keep = false;
  try {
    const stats = await handle.stat();
    if (stats.uid !== context.uid || context.deviceOf(stats) !== rootDevice) {
      result.skipped += 1;
    } else if (launcherIsRunning(name, stats, context)) {
      result.kept += 1;
    } else {
      keep = true;
      return { entryName, name, path: candidate, handle };
    }
  } catch {
    result.failed += 1;
  } finally {
    if (!keep) {
      await handle.close();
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
 * when the whole process table was readable.
 */
async function judgeCandidates(
  candidates: Candidate[],
  context: Context,
  result: VaultMaterialSweepResult,
): Promise<number> {
  const targets: ScanTarget[] = [];
  for (const candidate of candidates) {
    targets.push({ name: candidate.entryName, identities: await identitiesOf(candidate) });
  }
  const scan: ProcessScan = await scanProcessesForMaterialDirs(targets, {
    procRoot: context.procRoot,
    selfPid: process.pid,
  });
  if (!scan.complete) {
    result.unverified += candidates.length;
    warnOncePerHour(
      { unverified: candidates.length },
      "left stale-looking key-file directories alone: the process table could not be read in full (no /proc, or hidepid), so it cannot be known that nothing uses them",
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
 * It deletes only when it is certain that nothing uses the directory:
 *
 * - a direct child of a root, named exactly as the helper names it, a real
 *   directory (never a symlink) of this user on the root's own filesystem, holding
 *   nothing but the helper's own `material-<n>` files;
 * - whose launcher is not running: its pid in the name is dead, or a directory
 *   with no pid in its name is a day old and no `player-one-vault file` launcher
 *   is running at all;
 * - and no process has a descriptor on it, a mapping of it, or its name in its
 *   environment or arguments (the command the launcher started outlives a launcher
 *   that was killed), judged on a process table that was read in full.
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
    isPidAlive: deps.isPidAlive ?? pidIsAlive,
    deviceOf: deps.deviceOf ?? ((stats) => stats.dev),
    procRoot: deps.procRoot,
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
      `more than ${context.maxRemovals} stale key-file directories in one run; the rest wait for the next run. Look at what is making them`,
    );
  }
  return result;
}
