import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { parseVaultMaterialDirName, vaultMaterialSweepRoots, type VaultMaterialDirName } from "./material-dirs.js";

/** How often the gateway looks, besides once at boot. A key file should not outlive its launcher by long. */
export const VAULT_MATERIAL_SWEEP_INTERVAL_MS = 10 * 60_000;

/**
 * The only evidence of use for a directory a helper made before its name carried
 * the launcher's pid: when it was last touched. A key file is written once, at
 * the start of the run, so a longer-lived command is rare and a day is well past
 * it. Dirs from a current helper never use this.
 */
export const VAULT_MATERIAL_PRE_PID_MAX_AGE_MS = 24 * 60 * 60_000;

/** A key is small. Anything larger is not one, and is removed without being rewritten. */
const MAX_OVERWRITE_BYTES = 1024 * 1024;

const log = createTaggedLogger(createSubsystemLogger("vault/material-sweep"), "vault-material-sweep");

export type VaultMaterialSweepResult = {
  /** Stale directories deleted, with every file in them. */
  removed: number;
  /** Directories whose launcher is still running. */
  kept: number;
  /** Named like the helper's but not its own to delete: a symlink, a file, another user's, another filesystem, or one holding something the helper never makes. */
  skipped: number;
  /** Directories that could not be deleted, or a root that could not be read. */
  failed: number;
};

export type VaultMaterialSweepDeps = {
  roots?: string[];
  uid?: number;
  platform?: NodeJS.Platform;
  nowMs?: number;
  prePidMaxAgeMs?: number;
  isPidAlive?: (pid: number) => boolean;
  /** The device a directory is on, so a test can put one on another filesystem. */
  deviceOf?: (stats: fs.Stats) => number;
};

type Context = {
  uid: number;
  nowMs: number;
  prePidMaxAgeMs: number;
  isPidAlive: (pid: number) => boolean;
  deviceOf: (stats: fs.Stats) => number;
};

type Outcome = keyof VaultMaterialSweepResult | "gone";

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

function currentUid(): number | undefined {
  try {
    return typeof process.getuid === "function" ? process.getuid() : undefined;
  } catch {
    return undefined;
  }
}

/** Signal 0 only asks whether the pid exists. A pid another user owns exists, and only ESRCH says it does not. */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function launcherIsRunning(name: VaultMaterialDirName, stats: fs.Stats, context: Context): boolean {
  if (name.kind === "launcher-pid") {
    return context.isPidAlive(name.pid);
  }
  return context.nowMs - Math.max(stats.mtimeMs, stats.ctimeMs) <= context.prePidMaxAgeMs;
}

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
 * Wipes everything in the directory that is not a directory: files, links, and a pipe or socket someone put
 * there. False when it also found a subdirectory, which is left for a person. The helper makes only files,
 * but a stray entry must not keep the key files beside it.
 */
async function removeContents(directory: string, uid: number): Promise<boolean> {
  let onlyFiles = true;
  for (const name of await fsp.readdir(directory)) {
    const child = `${directory}/${name}`;
    if ((await fsp.lstat(child)).isDirectory()) {
      onlyFiles = false;
    } else {
      await overwriteThenUnlink(child, uid);
    }
  }
  return onlyFiles;
}

async function sweepCandidate(
  root: string,
  entryName: string,
  name: VaultMaterialDirName,
  rootDevice: number,
  context: Context,
): Promise<Outcome> {
  const candidate = path.join(root, entryName);
  let handle: FileHandle;
  try {
    // One open that refuses a symlink, a file or a pipe: what is read and deleted below is this directory, whatever the name is later made to point at.
    handle = await fsp.open(candidate, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "gone" : "skipped";
  }
  try {
    const stats = await handle.stat();
    if (stats.uid !== context.uid || context.deviceOf(stats) !== rootDevice) {
      return "skipped";
    }
    if (launcherIsRunning(name, stats, context)) {
      return "kept";
    }
    if (!(await removeContents(`/proc/self/fd/${handle.fd}`, context.uid))) {
      return "skipped";
    }
    await fsp.rmdir(candidate);
    return "removed";
  } catch (error) {
    // "Gone" is a directory that vanished under us. An ENOENT from inside (no /proc, say) leaves it standing, and that is a failure.
    return errorCode(error) === "ENOENT" &&
      !(await fsp.lstat(candidate).then(
        () => true,
        () => false,
      ))
      ? "gone"
      : "failed";
  } finally {
    await handle.close();
  }
}

async function sweepRoot(root: string, context: Context, result: VaultMaterialSweepResult): Promise<void> {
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
      const outcome = await sweepCandidate(root, entry.name, name, rootDevice, context);
      if (outcome !== "gone") {
        result[outcome] += 1;
      }
    }
  } catch {
    result.failed += 1;
  }
}

/**
 * Deletes the key-file directories a killed `player-one-vault file` launcher left
 * behind. A normal exit removes its own, so what is found here is a launcher that
 * was killed (SIGKILL, the out-of-memory killer, a gateway or container restart).
 *
 * Only a direct child of a root whose name is the helper's, that is a real
 * directory (never a symlink) of this user on the root's own filesystem, and
 * whose launcher is not running. Linux only, like the helper. Counts, never names.
 */
export async function sweepStaleVaultMaterialDirs(
  deps: VaultMaterialSweepDeps = {},
): Promise<VaultMaterialSweepResult> {
  const result: VaultMaterialSweepResult = { removed: 0, kept: 0, skipped: 0, failed: 0 };
  const uid = deps.uid ?? currentUid();
  if ((deps.platform ?? process.platform) !== "linux" || uid === undefined) {
    return result;
  }
  const context: Context = {
    uid,
    nowMs: deps.nowMs ?? Date.now(),
    prePidMaxAgeMs: deps.prePidMaxAgeMs ?? VAULT_MATERIAL_PRE_PID_MAX_AGE_MS,
    isPidAlive: deps.isPidAlive ?? pidIsAlive,
    deviceOf: deps.deviceOf ?? ((stats) => stats.dev),
  };
  for (const root of deps.roots ?? vaultMaterialSweepRoots()) {
    await sweepRoot(root, context, result);
  }
  if (result.removed > 0) {
    log.info({ evt: "vault-material-sweep", ...result }, "removed key-file directories a killed launcher left behind");
  }
  return result;
}
