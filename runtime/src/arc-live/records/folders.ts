/**
 * The held-folder reads the record walk and the checkout search share
 * (`walk.ts`): a name as bytes, a plain file read through the folder that holds
 * it, and a subfolder opened without following a link. Every read says what it
 * left out, so the walk can answer `truncated` rather than drop a file quietly.
 */

import type { Stats } from "node:fs";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { errorCode, look, TREE_CHANGED } from "../../workspaces/pinned-tree-folders.js";

export const enc = (name: string) => Buffer.from(name);

/** A listed name as text, or null when it is not valid UTF-8 (such a name is no record's). */
export function nameText(name: Buffer): string | null {
  const text = name.toString("utf8");
  return Buffer.from(text).equals(name) ? text : null;
}

/** Why a file that is there was not read: bigger than the cap, a second name for a file, or swapped under the read. */
export type LeftOut = "too-large" | "hard-linked" | "changed";

export type PlainRead =
  | { kind: "text"; bytes: Buffer; mtimeMs: number }
  | { kind: "left-out"; why: LeftOut }
  /** Not there (or deleted since it was listed), or not a plain file at all (a link, a folder, a device). */
  | { kind: "none" };

const NONE: PlainRead = { kind: "none" };
const leftOut = (why: LeftOut): PlainRead => ({ kind: "left-out", why });

/**
 * The file `name` in `folder` when it is a regular file of one name only, not a link, at most `max` bytes. It is
 * looked at, opened without following a link and proven to be the inode looked at. A file deleted between the look
 * and the open (a pull removes files while this reads) is none, not a failure; one swapped for a link or another
 * file in that gap is left out as changed.
 */
export async function readPlain(folder: TreeFolder, name: string, max: number): Promise<PlainRead> {
  const seen = await look(folder, enc(name));
  if (!seen || !seen.isFile()) {
    return NONE;
  }
  if (seen.nlink > 1) {
    return leftOut("hard-linked");
  }
  if (seen.size > max) {
    return leftOut("too-large");
  }
  let opened: Awaited<ReturnType<TreeFolder["openFile"]>>;
  try {
    opened = await folder.openFile(enc(name), seen);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return NONE;
    }
    if ((error as Error | undefined)?.message === TREE_CHANGED) {
      return leftOut("changed");
    }
    throw error;
  }
  const { handle, stats } = opened;
  try {
    if (stats.nlink > 1 || stats.size > max) {
      return leftOut(stats.nlink > 1 ? "hard-linked" : "too-large");
    }
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
    return { kind: "text", bytes: buffer.subarray(0, bytesRead), mtimeMs: stats.mtimeMs };
  } finally {
    await handle.close();
  }
}

/** The folder `name` in `folder`, held, or null when it is not a folder (a link to one included). */
async function openSubfolder(folder: TreeFolder, name: string, seen?: Stats | null): Promise<TreeFolder | null> {
  const stat = seen === undefined ? await look(folder, enc(name)) : seen;
  return stat?.isDirectory() ? await folder.open(enc(name), stat) : null;
}

/** Errors that mean "this folder cannot be read as it is", where the walk skips the folder rather than failing. */
const SKIPPABLE = new Set(["EACCES", "EPERM", "ENOTDIR", "ELOOP", "ENOENT"]);

function skippable(error: unknown): boolean {
  const code = errorCode(error);
  return (error as Error | undefined)?.message === TREE_CHANGED || (code !== undefined && SKIPPABLE.has(code));
}

/** `openSubfolder`, with a folder that cannot be opened (no permission, gone, or changed under the walk) as none. */
export async function openSubfolderOrSkip(folder: TreeFolder, name: string): Promise<TreeFolder | null> {
  try {
    return await openSubfolder(folder, name);
  } catch (error) {
    if (skippable(error)) {
      return null;
    }
    throw error;
  }
}

/** Runs `use` on the subfolder `name`, closed afterwards; null when the folder cannot be opened. */
export async function withSubfolder<T>(
  folder: TreeFolder,
  name: string,
  use: (sub: TreeFolder) => Promise<T>,
): Promise<T | null> {
  const sub = await openSubfolderOrSkip(folder, name);
  if (!sub) {
    return null;
  }
  try {
    return await use(sub);
  } finally {
    await sub.close();
  }
}
