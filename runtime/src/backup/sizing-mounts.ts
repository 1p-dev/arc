// Network mounts an estimate does not measure. A folder the backup reads may
// sit on a network share (a workspace on a NAS, an `sshfs` or `rclone`
// mount): walking it to size it means a listing and a `stat` per file over
// the network, which can take far longer than the rest of the instance or
// never return. A sizing therefore skips every network mount except the ones
// holding the instance's own folders (on a host whose state itself lives on
// NFS, that is the instance) and names what it skipped; the estimate says the
// backup is larger by what they hold and plans the rolling window. The backup
// itself reads them as always.
//
// A folder is placed by its real path against `/proc/self/mountinfo`, only
// while a sizing runs (`withSizingMounts`) and only when there is a network
// mount to skip, so a host without one pays nothing.

import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { relativeWithin } from "../canon/paths.js";

/** File system types reached over a network. */
const NETWORK_TYPES = new Set([
  "nfs",
  "nfs4",
  "cifs",
  "smb3",
  "smbfs",
  "ncpfs",
  "afs",
  "ceph",
  "glusterfs",
  "lustre",
  "gpfs",
  "beegfs",
  "davfs",
  "sshfs",
  "fuse.sshfs",
  "fuse.rclone",
  "fuse.s3fs",
  "fuse.gcsfuse",
  "fuse.goofys",
  "fuse.juicefs",
  "fuse.davfs",
  "fuse.glusterfs",
  "fuse.cephfs",
]);

/** One mount: where it is, and its file system type. */
export interface MountEntry {
  point: string;
  type: string;
}

let mountInfoForTests: string | null = null;

/** Tests: the mount table to read instead of `/proc/self/mountinfo` (null reads it again). */
export function setMountInfoForTests(text: string | null): void {
  mountInfoForTests = text;
}

/** `\040` and the other octal escapes the kernel writes for spaces, tabs, newlines and backslashes. */
function unescapeMountPath(path: string): string {
  return path.replaceAll(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCodePoint(Number.parseInt(octal, 8)));
}

/** The mounts of a `mountinfo` table: field 5 is the mount point, the first field after ` - ` its type. */
export function parseMountInfo(text: string): MountEntry[] {
  const mounts: MountEntry[] = [];
  for (const line of text.split("\n")) {
    const [head, tail] = line.split(" - ");
    const fields = head?.split(" ") ?? [];
    const type = tail?.split(" ")[0];
    if (fields.length >= 5 && type) {
      mounts.push({ point: unescapeMountPath(fields[4]), type });
    }
  }
  return mounts;
}

function readMounts(): MountEntry[] {
  if (mountInfoForTests !== null) {
    return parseMountInfo(mountInfoForTests);
  }
  try {
    return parseMountInfo(readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    // No mount table (not Linux): nothing is known to be remote.
    return [];
  }
}

/**
 * The mount a real `path` is on: the longest mount point it is inside.
 * `mounts` is longest first. Compared by spelling only: resolving a path on a
 * network mount is what this avoids.
 */
function mountOf(mounts: readonly MountEntry[], path: string): MountEntry | null {
  return mounts.find((mount) => relativeWithin(mount.point, path, { realpath: false }) !== null) ?? null;
}

/** What one sizing skips, and what it skipped. */
export interface SizingMounts {
  /** Every mount, longest mount point first. */
  mounts: MountEntry[];
  /** Mount points of the network mounts it skips. */
  skip: Set<string>;
  /** The mount points it skipped a folder on, in the order met. */
  notMeasured: Set<string>;
}

/** The network mounts a sizing skips: all of them, but those holding any of `ownFolders` (the instance's roots). */
export function sizingMounts(ownFolders: readonly string[]): SizingMounts {
  const mounts = readMounts().toSorted((a, b) => b.point.length - a.point.length);
  const own = new Set<string>();
  for (const folder of ownFolders) {
    let real = folder;
    try {
      real = realpathSync(folder);
    } catch {
      // Not there yet: placed by its own path.
    }
    const mount = mountOf(mounts, real);
    if (mount) {
      own.add(mount.point);
    }
  }
  const skip = new Set(
    mounts.filter((mount) => NETWORK_TYPES.has(mount.type) && !own.has(mount.point)).map((mount) => mount.point),
  );
  return { mounts, skip, notMeasured: new Set() };
}

const current = new AsyncLocalStorage<SizingMounts>();

/** Runs a sizing with its mounts: the walkers it calls skip the network mounts in them. */
export async function withSizingMounts<T>(mounts: SizingMounts, run: () => Promise<T>): Promise<T> {
  return await current.run(mounts, run);
}

/**
 * During a sizing, true when the open folder at `folderPath` (its path or
 * `/proc/self/fd/<fd>`) is on a network mount the sizing skips, which is then
 * named as not measured. Always false outside a sizing.
 */
export async function skippedBySizing(folderPath: string): Promise<boolean> {
  const mounts = current.getStore();
  if (!mounts || mounts.skip.size === 0) {
    return false;
  }
  let real: string;
  try {
    real = await realpath(folderPath);
  } catch {
    return false;
  }
  const mount = mountOf(mounts.mounts, real);
  if (!mount || !mounts.skip.has(mount.point)) {
    return false;
  }
  mounts.notMeasured.add(mount.point);
  return true;
}
