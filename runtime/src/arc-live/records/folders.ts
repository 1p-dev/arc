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

/**
 * Why a file that is there was not read: bigger than the cap, a second name for a file, swapped under the read, not
 * a plain file (a link, a pipe, a device, a folder), or one the host will not let the gateway look at or open.
 */
export type LeftOut = "too-large" | "hard-linked" | "changed" | "not-plain" | "unreadable";

export type PlainRead =
  | { kind: "text"; bytes: Buffer; mtimeMs: number; stats: Stats }
  | { kind: "reused"; size: number }
  | { kind: "left-out"; why: LeftOut }
  /** Not there: it was never there, or it was deleted since it was listed (`gone`: a pull removes files as this reads). */
  | { kind: "none"; gone: boolean };

const GONE: PlainRead = { kind: "none", gone: true };
const leftOut = (why: LeftOut): PlainRead => ({ kind: "left-out", why });

/** Errors that mean "the host will not let this be looked at or opened as it is", where a read leaves the entry out. */
const UNREADABLE = new Set(["EACCES", "EPERM", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);

function unreadable(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && UNREADABLE.has(code);
}

/**
 * The file `name` in `folder` when it is a regular file of one name only, not a link, at most `max` bytes. It is
 * looked at, opened without following a link and proven to be the inode looked at. A file deleted between the look
 * and the open (a pull removes files while this reads) is none, not a failure; one swapped for a link or another
 * file in that gap is left out as changed.
 */
export async function readPlain(
  folder: TreeFolder,
  name: string,
  max: number,
  canReuse?: (seen: Stats) => boolean,
): Promise<PlainRead> {
  let seen: Stats | null;
  try {
    seen = await look(folder, enc(name));
  } catch (error) {
    if (unreadable(error)) {
      return leftOut("unreadable");
    }
    throw error;
  }
  if (!seen) {
    return GONE;
  }
  if (!seen.isFile()) {
    return leftOut("not-plain");
  }
  if (seen.nlink > 1) {
    return leftOut("hard-linked");
  }
  if (seen.size > max) {
    return leftOut("too-large");
  }
  if (canReuse?.(seen)) {
    return { kind: "reused", size: seen.size };
  }
  let opened: Awaited<ReturnType<TreeFolder["openFile"]>>;
  try {
    opened = await folder.openFile(enc(name), seen);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return GONE;
    }
    if ((error as Error | undefined)?.message === TREE_CHANGED) {
      return leftOut("changed");
    }
    if (unreadable(error)) {
      return leftOut("unreadable");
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
    return { kind: "text", bytes: buffer.subarray(0, bytesRead), mtimeMs: stats.mtimeMs, stats };
  } finally {
    await handle.close();
  }
}

/**
 * What opening the subfolder `name` came to: the folder, held; or why there is none. `unread` is set when something
 * that may hold records was there and was not opened: a link (never followed), a folder the host will not open, or
 * one swapped under the open. A name that is not there, or is a plain file, left nothing unread.
 */
export type Subfolder = { folder: TreeFolder; unread: false } | { folder: null; unread: boolean };

const absent: Subfolder = { folder: null, unread: false };
const unread: Subfolder = { folder: null, unread: true };

function skippable(error: unknown): boolean {
  const code = errorCode(error);
  return (error as Error | undefined)?.message === TREE_CHANGED || code === "ENOENT" || unreadable(error);
}

/** The folder `name` in `folder`, held, or why not: a link to a folder is never opened. */
export async function openSubfolderReporting(folder: TreeFolder, name: string): Promise<Subfolder> {
  try {
    const stat = await look(folder, enc(name));
    if (!stat) {
      return absent;
    }
    if (stat.isSymbolicLink()) {
      return unread;
    }
    const sub = stat.isDirectory() ? await folder.open(enc(name), stat) : null;
    return sub ? { folder: sub, unread: false } : absent;
  } catch (error) {
    if (!skippable(error)) {
      throw error;
    }
    // Gone between the look and the open, or no permission, or swapped: the first is not an omission, the rest are.
    return errorCode(error) === "ENOENT" ? absent : unread;
  }
}

/** `openSubfolderReporting`, for a caller that only wants the folder (a search for a checkout). */
export async function openSubfolderOrSkip(folder: TreeFolder, name: string): Promise<TreeFolder | null> {
  return (await openSubfolderReporting(folder, name)).folder;
}

/**
 * Runs `use` on the subfolder `name`, closed afterwards; null when the folder cannot be opened, with `onUnread`
 * called first when something was there that was not opened (see `Subfolder`).
 */
export async function withSubfolder<T>(
  folder: TreeFolder,
  name: string,
  use: (sub: TreeFolder) => Promise<T>,
  onUnread?: () => void,
): Promise<T | null> {
  const opened = await openSubfolderReporting(folder, name);
  if (!opened.folder) {
    if (opened.unread) {
      onUnread?.();
    }
    return null;
  }
  try {
    return await use(opened.folder);
  } finally {
    await opened.folder.close();
  }
}
