/**
 * A recursive copy out of, or into, an agent-writable folder that never follows a link (#151).
 *
 * The source is read and the destination made through held folders, the way
 * `pinned-tree.ts` removes: each folder opened without following a link and proven to be the one just looked at, each
 * file opened without following a link and proven to be the inode looked at, and each new folder, file and link made
 * through the folder that holds it, files with O_EXCL so nothing that exists is written over.
 *
 * - A link is copied as a link, its target bytes as they are, and is never followed.
 * - A file another name shares refuses, with `refuseSharedFiles` (the workspace copy's rule: a hard link reads a file
 *   outside the workspace through a name inside it), as a `CopyRefusedError` naming it, so the operator learns which
 *   file stopped the copy. With `skipSharedFiles` such a file is left out instead, and counted, so the rest of the tree
 *   still lands (an agent's "keep files" archive, where pnpm's linked `node_modules` would otherwise lose a whole folder).
 * - A folder this copy made, met again in the source, refuses (`invalid_destination`): the copy would be copying into
 *   itself. The callers also check that before they start.
 * - A socket, a pipe or a device refuses, named the same way: nothing a copy can carry.
 * - Modes are copied without the setuid, setgid and sticky bits, so a copy the gateway makes never hands an agent a
 *   file that runs with the gateway's user.
 *
 * A copy that fails once it has made anything removes what it made (`removePinnedTree`, through the same pinned
 * folder): its destination, then each folder it made on the way to it, deepest first, while that folder is still empty.
 * A cleanup that is itself refused is logged and left, and the copy's own failure is what the caller gets.
 */

import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { posix } from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { assertEntryName, type PinnedDirectory } from "./pinned-fs.js";
import { type FolderIdentity, look, loggingTreeChange, TREE_CHANGED, type TreeFolder } from "./pinned-tree-folders.js";
import { entryNames, holdPinnedFolder, openFolder, removePinnedTree, walkOf } from "./pinned-tree.js";

/** The workspace layer's refusal for a copy of something that is not a folder, with `folderOnly`. */
export const COPY_REFUSED = "invalid_workspace_path";
/** A regular file another name shares (a hard link), with `refuseSharedFiles`. */
export const COPY_SHARED_FILE = "workspace_copy_shared_file";
/** A socket, a pipe or a device. */
export const COPY_SPECIAL_FILE = "workspace_copy_special_file";

export type CopyRefusal = typeof COPY_SHARED_FILE | typeof COPY_SPECIAL_FILE;

/**
 * An entry a copy will not carry. The message is the refusal's code, as everywhere in this layer; `entryPath` is where
 * the entry is, from the folder the copied entry is in (`tree/child/hard.json`), never a host path.
 */
export class CopyRefusedError extends Error {
  constructor(
    readonly refusal: CopyRefusal,
    readonly entryPath: string,
  ) {
    super(refusal);
    this.name = "CopyRefusedError";
  }

  /** The same refusal with its path under `folder`: the caller's own path for the folder the copied entry is in. */
  under(folder: string): CopyRefusedError {
    return new CopyRefusedError(this.refusal, posix.join(folder, this.entryPath));
  }
}
const INTO_ITSELF = "invalid_destination";

/** Logged when a failed copy's cleanup is itself refused, and what the copy had made stays. */
export const COPY_CLEANUP_LEFT_EVENT = "workspace-copy-cleanup-left";

const log = createSubsystemLogger("workspace-tree");

const CHUNK_BYTES = 64 * 1024;

export type CopyOptions = {
  /** Refuse a regular file another name shares (`nlink > 1`). */
  refuseSharedFiles?: boolean;
  /** Leave out a regular file another name shares, and count it in `sharedFilesLeftOut`. */
  skipSharedFiles?: boolean;
  /** Refuse unless the entry copied is a folder (a link in its place is not copied as one). */
  folderOnly?: boolean;
  /** Called with each entry's path under the copied entry (`""` for the entry itself); false leaves it out. */
  filter?: (relativePath: string) => boolean;
};

type CopyContext = {
  options: CopyOptions;
  /** The copied entry's name, which a refusal's path starts with. */
  entry: string;
  /** The folders this copy made, by device and inode, to refuse a source folder that is one of them. */
  made: Set<string>;
  /** What the copy made at the top, once it has: its cleanup removes exactly that. */
  top?: { made: FolderIdentity };
  /** The folders on the way this copy made, by their place in the destination's segments. */
  madeOnTheWay: { index: number; identity: FolderIdentity }[];
  /** Shared files `skipSharedFiles` left out. */
  sharedFilesLeftOut: number;
};

/** What a copy that landed left out. */
export type CopiedTree = { sharedFilesLeftOut: number };

/** One entry to copy: `name` in `from`, which `seen` describes, made as `as` in `into`. */
type Step = {
  from: TreeFolder;
  name: Buffer;
  seen: Stats;
  into: TreeFolder;
  as: Buffer;
  depth: number;
  relative: string;
};

const identityKey = (identity: FolderIdentity) => `${identity.dev}:${identity.ino}`;

const refusal = (code: CopyRefusal, step: Step, context: CopyContext) =>
  new CopyRefusedError(code, posix.join(context.entry, step.relative));

/**
 * Copies the first `size` bytes of `from`: the size its `fstat` gave when it was opened. A file an agent keeps
 * appending to would otherwise keep the copy reading; `fs.cp` likewise copied the size it saw. One that shrank stops
 * at its end.
 */
async function copyBytes(from: FileHandle, to: FileHandle, size: number): Promise<void> {
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = 0;
  while (position < size) {
    const { bytesRead } = await from.read(chunk, 0, Math.min(CHUNK_BYTES, size - position), position);
    if (bytesRead === 0) {
      return;
    }
    let written = 0;
    while (written < bytesRead) {
      written += (await to.write(chunk, written, bytesRead - written)).bytesWritten;
    }
    position += bytesRead;
  }
}

async function copyFile(step: Step, context: CopyContext): Promise<void> {
  const { refuseSharedFiles, skipSharedFiles } = context.options;
  const shared = (stats: Stats) => (refuseSharedFiles === true || skipSharedFiles === true) && stats.nlink > 1;
  const leaveOut = () => {
    if (skipSharedFiles !== true) {
      throw refusal(COPY_SHARED_FILE, step, context);
    }
    context.sharedFilesLeftOut += 1;
  };
  if (shared(step.seen)) {
    return leaveOut();
  }
  const { handle, stats } = await step.from.openFile(step.name, step.seen);
  try {
    if (shared(stats)) {
      return leaveOut();
    }
    const out = await step.into.createFile(step.as, 0o600);
    try {
      context.top ??= { made: await out.stat() };
      await copyBytes(handle, out, stats.size);
      await out.chmod(stats.mode & 0o777);
    } finally {
      await out.close();
    }
  } finally {
    await handle.close();
  }
}

async function copyFolder(step: Step, context: CopyContext): Promise<void> {
  const folder = await openFolder(step.from, step.name, step.seen, step.depth);
  if (!folder) {
    // It was there at the look and went before the open.
    throw new Error(TREE_CHANGED);
  }
  try {
    if (context.made.has(identityKey(folder.identity()))) {
      throw new Error(INTO_ITSELF);
    }
    // Private while it fills; the source's mode is set once everything is in it.
    const copy = await step.into.makeFolder(step.as, 0o700);
    context.made.add(identityKey(copy.identity()));
    context.top ??= { made: copy.identity() };
    try {
      for (const child of await folder.list()) {
        const childSeen = await look(folder, child);
        if (childSeen) {
          const relative = posix.join(step.relative, child.toString());
          const depth = step.depth + 1;
          await copyEntry(
            { from: folder, name: child, seen: childSeen, into: copy, as: child, depth, relative },
            context,
          );
        }
      }
      await copy.chmod(step.seen.mode & 0o777);
    } finally {
      await copy.close();
    }
  } finally {
    await folder.close();
  }
}

async function copyEntry(step: Step, context: CopyContext): Promise<void> {
  if (context.options.filter && !context.options.filter(step.relative)) {
    return;
  }
  if (step.seen.isDirectory()) {
    return await copyFolder(step, context);
  }
  if (step.seen.isSymbolicLink()) {
    const target = await step.from.readlink(step.name);
    await step.into.symlink(target, step.as);
    context.top ??= { made: await step.into.lstat(step.as) };
    return;
  }
  if (step.seen.isFile()) {
    return await copyFile(step, context);
  }
  throw refusal(COPY_SPECIAL_FILE, step, context);
}

/** The destination folder `name` on the way: held when it is there, made when it is not, refused when it is not a folder. */
async function folderOnTheWay(
  into: TreeFolder,
  name: Buffer,
  depth: number,
  context: CopyContext,
): Promise<TreeFolder> {
  const seen = await look(into, name);
  if (!seen) {
    const made = await into.makeFolder(name, 0o777);
    context.madeOnTheWay.push({ index: depth, identity: made.identity() });
    return made;
  }
  const folder = seen.isDirectory() ? await openFolder(into, name, seen, depth) : null;
  if (!folder) {
    throw new Error(TREE_CHANGED);
  }
  return folder;
}

/**
 * Copies the entry `source.name` in the pinned folder `source.pin` to the path `destination.segments` names under the
 * pinned folder `destination.pin`, as its last segment (the folders before it are made when they are not there, and
 * stay once the copy lands). The destination must not exist: a name that does answers EEXIST and nothing is changed.
 */
export async function copyPinnedTree(
  source: { pin: PinnedDirectory; name: string },
  destination: { pin: PinnedDirectory; segments: readonly string[] },
  options: CopyOptions = {},
): Promise<CopiedTree> {
  const name = Buffer.from(assertEntryName(source.name));
  const targets = entryNames(destination.segments);
  const context: CopyContext = {
    options,
    entry: source.name,
    made: new Set(),
    madeOnTheWay: [],
    sharedFilesLeftOut: 0,
  };
  try {
    await loggingTreeChange("copy", walkOf(source.pin), async () => {
      const onTheWay: TreeFolder[] = [];
      try {
        const from = await holdPinnedFolder(source.pin);
        let into = await holdPinnedFolder(destination.pin);
        for (const segment of targets.slice(0, -1)) {
          into = await folderOnTheWay(into, segment, onTheWay.length, context);
          onTheWay.push(into);
        }
        const seen = await from.lstat(name);
        if (options.folderOnly && !seen.isDirectory()) {
          throw new Error(COPY_REFUSED);
        }
        // `entryNames` refuses an empty list, so there is a last name.
        const as = targets.at(-1) as Buffer;
        await copyEntry({ from, name, seen, into, as, depth: onTheWay.length, relative: "" }, context);
      } finally {
        for (const folder of onTheWay.toReversed()) {
          await folder.close();
        }
      }
    });
  } catch (error) {
    await undoCopy(destination, context);
    throw error;
  }
  return { sharedFilesLeftOut: context.sharedFilesLeftOut };
}

/** Removes what a failed copy made: its destination, then the folders it made on the way, deepest first, while empty. */
async function undoCopy(
  destination: { pin: PinnedDirectory; segments: readonly string[] },
  context: CopyContext,
): Promise<void> {
  try {
    if (context.top) {
      await removePinnedTree(destination.pin, destination.segments, { missingOk: true, expected: context.top.made });
    }
    for (const made of context.madeOnTheWay.toReversed()) {
      await removePinnedTree(destination.pin, destination.segments.slice(0, made.index + 1), {
        missingOk: true,
        expected: made.identity,
        emptyOnly: true,
      });
    }
  } catch (cleanupError) {
    log.warn(
      `evt=${COPY_CLEANUP_LEFT_EVENT} reason=${failureCode(cleanupError)}; the copy's partial destination stays`,
    );
  }
}

/** An errno or one of this layer's codes, for a log line: never a message, which can carry a path. */
export function failureCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code) {
    return code;
  }
  const message = error instanceof Error ? error.message : "";
  return /^[a-z_]+$/.test(message) ? message : "unknown";
}
