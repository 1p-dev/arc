// Reading a tree without following a link, even one swapped in while it is read.
//
// lstat says what an entry is when it is listed, but the open that follows can
// meet something else in its place: a folder swapped for a link to the
// credentials folder, or to the live databases, between the two calls. So
// every folder is opened with O_NOFOLLOW | O_DIRECTORY and checked to be the
// folder that was listed (the same device and inode), then listed and its
// entries opened through the open handle itself (`/proc/self/fd/<fd>/<name>`,
// Linux's openat), so a later swap of its path changes nothing. Every file is
// opened with O_NOFOLLOW and checked the same way, and is read from that
// handle, never from its path again.
//
// Where the platform has no /proc/self/fd (macOS, Windows) the walk works on
// paths and checks each folder again after listing it. It cannot vouch for
// what it read there (`anchored` is false), so nothing read that way is ever
// treated as the customer's own content (`pack-instance.ts`).

import { constants, existsSync, type Dirent, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { relativeWithin } from "../canon/paths.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { skippedBySizing } from "./sizing-mounts.js";

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;

/** True where an open handle can stand for its path (Linux's /proc/self/fd) and links can be refused at open. */
export const HANDLE_PATHS = NOFOLLOW !== 0 && DIRECTORY !== 0 && existsSync("/proc/self/fd");

/** What identifies a file or folder on this machine. */
export interface Identity {
  dev: number;
  ino: number;
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** A folder opened and checked to be the one that was listed. Its entries are named through `path`. */
export interface OpenFolder {
  handle: FileHandle;
  /** `/proc/self/fd/<fd>` where the platform has it, else the folder's own path. */
  path: string;
  /** True when `path` is the handle itself, so nothing swapped in at the folder's path is read. */
  anchored: boolean;
  identity: Identity;
}

/**
 * Opens a folder without following a link and checks it is the one listed
 * (`listed`, from lstat). With `listed` null it opens a root the caller has
 * already resolved, whose own path may be a link (`~/.openclaw` to `~/.easy`).
 * Null when it is gone, is no longer a folder, or is not the folder listed.
 */
export async function openFolder(path: string, listed: Identity | null): Promise<OpenFolder | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | DIRECTORY | (listed ? NOFOLLOW : 0));
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isDirectory() || (listed !== null && !sameIdentity(info, listed))) {
      await handle.close();
      return null;
    }
    return {
      handle,
      path: HANDLE_PATHS ? `/proc/self/fd/${handle.fd}` : path,
      anchored: HANDLE_PATHS,
      identity: { dev: info.dev, ino: info.ino },
    };
  } catch {
    await handle.close();
    return null;
  }
}

/** One entry of a folder; `path` is valid while the folder is open. */
export interface FolderEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  /** What lstat saw: always for a folder (its identity is checked when it is opened), for a file only when asked. */
  info: Stats | null;
}

let listedHook: ((entries: readonly FolderEntry[]) => Promise<void> | void) | null = null;

/**
 * Tests: run `hook` with each folder's entries once they are listed and before
 * any of them is opened, to swap one for a link the way a race would.
 */
export function setFolderListedHookForTests(hook: typeof listedHook): void {
  listedHook = hook;
}

/**
 * A folder's files and folders, sorted by name; links, sockets and pipes are
 * left out. Each folder is lstat'ed, for its identity; each file only with
 * `statFiles`, the folder's own listing saying what it is otherwise. A folder
 * read by path is checked again after it is read, and reads as empty when it
 * was swapped meanwhile.
 */
export async function listFolder(folder: OpenFolder, options: { statFiles: boolean }): Promise<FolderEntry[]> {
  let listed: Dirent[];
  try {
    listed = (await readdir(folder.path, { withFileTypes: true })).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return [];
  }
  if (!folder.anchored) {
    try {
      if (!sameIdentity(await lstat(folder.path), folder.identity)) {
        return [];
      }
    } catch {
      return [];
    }
  }
  const entries: FolderEntry[] = [];
  for (const dirent of listed) {
    if (!dirent.isFile() && !dirent.isDirectory()) {
      continue;
    }
    const path = join(folder.path, dirent.name);
    if (dirent.isFile() && !options.statFiles) {
      entries.push({ name: dirent.name, path, isDirectory: false, info: null });
      continue;
    }
    let info: Stats;
    try {
      info = await lstat(path);
    } catch {
      continue;
    }
    if (!info.isFile() && !info.isDirectory()) {
      continue;
    }
    entries.push({ name: dirent.name, path, isDirectory: info.isDirectory(), info });
  }
  await listedHook?.(entries);
  return entries;
}

/** A file opened without following a link and checked to be the file that was listed. */
export interface OpenFile {
  handle: FileHandle;
  /** fstat of the handle: what is read is this file. */
  info: Stats;
  /** True when it was opened through an anchored folder, so its path could not be swapped. */
  anchored: boolean;
}

/** Opens a listed file without following a link; null when it is gone or is not the file listed. */
export async function openListedFile(path: string, listed: Identity): Promise<OpenFile | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || !sameIdentity(info, listed)) {
      await handle.close();
      return null;
    }
    return { handle, info, anchored: HANDLE_PATHS && path.startsWith("/proc/self/fd/") };
  } catch {
    await handle.close();
    return null;
  }
}

/** Where an open handle really is, or null where the platform cannot say. */
export async function realPathOf(handle: FileHandle): Promise<string | null> {
  if (!HANDLE_PATHS) {
    return null;
  }
  try {
    return await realpath(`/proc/self/fd/${handle.fd}`);
  } catch {
    return null;
  }
}

/** True when `path` lies strictly inside `folder`; both are real paths of open handles, so no link is resolved again. */
export function isInside(path: string, folder: string): boolean {
  const rel = relativeWithin(folder, path, { realpath: false });
  return rel !== null && rel !== "";
}

/** One file the walk reached; `path`, `file` and its handle are valid until the walk moves on. */
export interface WalkedFile {
  relPath: string;
  path: string;
  /** lstat of the file, or fstat once opened; null when the walk was asked for neither. */
  info: Stats | null;
  /** The open file, when the walk was asked to open them. */
  file: OpenFile | null;
}

/**
 * Every file under an open folder, relative to it, depth first and sorted,
 * each folder opened and checked before it is listed. With `openFiles`, each
 * file is opened and checked against what lstat saw, and closed once the
 * caller moves on; a file that is no longer the one listed is left out. With
 * `statFiles` alone, each comes with what lstat saw (its size).
 */
export async function* walkFolder(
  folder: OpenFolder,
  options: { openFiles: boolean; statFiles?: boolean },
  relDir = "",
): AsyncGenerator<WalkedFile> {
  // An estimate does not walk a network mount (sizing-mounts.ts); the backup does.
  if (await skippedBySizing(folder.path)) {
    return;
  }
  const statFiles = options.openFiles || options.statFiles === true;
  for (const entry of await listFolder(folder, { statFiles })) {
    // What the caller does with each file runs before the walk moves on, so
    // the walk gives the event loop its turns for both (`yieldTurnIfDue`).
    await yieldTurnIfDue();
    const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory && entry.info) {
      const child = await openFolder(entry.path, entry.info);
      if (!child) {
        continue;
      }
      try {
        yield* walkFolder(child, options, relPath);
      } finally {
        await child.handle.close();
      }
      continue;
    }
    if (!options.openFiles || !entry.info) {
      yield { relPath, path: entry.path, info: entry.info, file: null };
      continue;
    }
    const file = await openListedFile(entry.path, entry.info);
    if (!file) {
      continue;
    }
    try {
      yield { relPath, path: entry.path, info: file.info, file };
    } finally {
      await file.handle.close();
    }
  }
}
