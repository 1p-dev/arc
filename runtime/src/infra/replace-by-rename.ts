import fs from "node:fs";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";

/**
 * Replace the config by renaming a finished temp file over it, and leave
 * nothing of the old config under any other name (#95).
 *
 * A rename takes only the store's name off the old file. A hard link made to
 * it earlier (`ln ~/.1p/1p.json drafts/notes.json`) keeps the old bytes, and
 * once the store's own name is gone that link has a link count of 1 and sits
 * at an ordinary path, so the readers' "more than one link" refusal no longer
 * sees it, and a send or a read hands out the old config, tokens included.
 *
 * So the replaced file is held open across the rename and, if anything still
 * names it afterwards, truncated: the stray link survives, empty. The
 * truncation comes after the rename, never before, so a reader of the store's
 * own path always sees a whole document.
 *
 * Emptying the old file empties every name it has, so this is only for a
 * target the agent cannot put a link at through the file tools: the live
 * config, which the file tools refuse to write and whose shell guard asks to
 * confirm once on a plain direct write (`exec-permission-files.ts`). At a path
 * the shell can write (an auth or pairing store, a workspace file, a skill's
 * notes) a planted link (`cp -l ~/.1p/exec-approvals.json <that path>`) would
 * make the gateway empty the file it points at, a permission file included
 * (#95 review). A hard link to the config is never legitimate (the readers
 * refuse hard-linked files, and a `cp -al` snapshot of the state directory
 * broke host.example.com on 2026-10-14), so emptying one loses nothing that was meant to
 * be kept.
 *
 * Not covered: the backup ring's pruning still unlinks its oldest copy
 * plainly, so a link made to `1p.json.bak` keeps that old config once the copy
 * leaves the ring. Emptying there first needs the shell guard to refuse a link
 * planted at the ring's names, which it does not guard today.
 *
 * The hold is a few metadata calls on a local file, done synchronously in both
 * variants so there is one implementation. A failure to hold or to empty never
 * fails the write itself, and is logged.
 */

export const STRAY_HARD_LINK_EMPTIED_EVENT = "stray-hard-link-emptied";
export const STRAY_HARD_LINK_KEPT_EVENT = "stray-hard-link-kept";

type ReplacedFileHold = {
  fd: number;
  writable: boolean;
  dev: number;
  ino: number;
  /** Another name already held the file before the rename. */
  linkedBefore: boolean;
};

let taggedLog: TaggedLogger | undefined;
function log(): TaggedLogger {
  taggedLog ??= createTaggedLogger(createSubsystemLogger("infra/replace-by-rename"), "replace-by-rename");
  return taggedLog;
}

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Nothing more to release.
  }
}

function openOrNull(target: string, access: number): number | null {
  try {
    return fs.openSync(target, access | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
}

/** Open the file `target` names now, so it can be found again once the rename has taken its name. */
function holdReplacedFile(target: string): ReplacedFileHold | null {
  if (process.platform === "win32") {
    return null;
  }
  let named: fs.Stats;
  try {
    named = fs.lstatSync(target);
  } catch {
    return null;
  }
  // A symlink is replaced as a name; what it points at keeps its own name.
  if (!named.isFile()) {
    return null;
  }
  // Read-only is enough to see a link made later: emptying then reopens it
  // for writing through the descriptor (a mode of 444 set through the link).
  let fd = openOrNull(target, fs.constants.O_RDWR);
  let writable = fd !== null;
  fd ??= openOrNull(target, fs.constants.O_RDONLY);
  if (fd === null && named.nlink > 1) {
    // A mode of 000 set through the link leaves no descriptor to change it by,
    // so the mode is changed by name. The opened file is checked against the
    // name's below, so a name swapped for a symlink in between is let go.
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // Then the file cannot be held, and the kept event below says so.
    }
    fd = openOrNull(target, fs.constants.O_RDWR);
    writable = fd !== null;
  }
  if (fd === null) {
    if (named.nlink > 1) {
      log().warn(
        { evt: STRAY_HARD_LINK_KEPT_EVENT, path: target, links: named.nlink },
        "the replaced file has another hard link and could not be opened to empty it",
      );
    }
    return null;
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
      closeQuietly(fd);
      return null;
    }
    return { fd, writable, dev: opened.dev, ino: opened.ino, linkedBefore: opened.nlink > 1 };
  } catch {
    closeQuietly(fd);
    return null;
  }
}

/** Truncate the held file, reopening it for writing when it was held read-only (chmod 444 through the link). */
function emptyHeldFile(hold: ReplacedFileHold): boolean {
  if (hold.writable) {
    fs.ftruncateSync(hold.fd, 0);
    return true;
  }
  if (process.platform !== "linux") {
    return false;
  }
  fs.fchmodSync(hold.fd, 0o600);
  const writable = fs.openSync(`/proc/self/fd/${hold.fd}`, fs.constants.O_RDWR);
  try {
    const reopened = fs.fstatSync(writable);
    if (reopened.dev !== hold.dev || reopened.ino !== hold.ino) {
      return false;
    }
    fs.ftruncateSync(writable, 0);
    return true;
  } finally {
    closeQuietly(writable);
  }
}

/** After the rename: empty the old file if any name still holds it, then let it go. */
function releaseReplacedFile(hold: ReplacedFileHold, target: string): void {
  try {
    const links = fs.fstatSync(hold.fd).nlink;
    if (links === 0) {
      return;
    }
    // A rename onto a name of the same file does nothing (POSIX): the store is
    // still this file, so it must not be emptied.
    const now = fs.lstatSync(target, { throwIfNoEntry: false });
    if (now && now.dev === hold.dev && now.ino === hold.ino) {
      return;
    }
    if (emptyHeldFile(hold)) {
      log().warn(
        { evt: STRAY_HARD_LINK_EMPTIED_EVENT, path: target, links },
        "the replaced file had another hard link; it was emptied so the link holds nothing",
      );
    } else {
      log().warn(
        { evt: STRAY_HARD_LINK_KEPT_EVENT, path: target, links },
        "a hard link to the replaced file remains and the file could not be reopened to empty it",
      );
    }
  } catch (error) {
    log().warn(
      { evt: STRAY_HARD_LINK_KEPT_EVENT, path: target, error: String(error) },
      "could not check or empty the replaced file",
    );
  } finally {
    closeQuietly(hold.fd);
  }
}

type RenameSync = (from: string, to: string) => void;

/** `rename(from, to)` over the config, then empty what `to` named before if a hard link still holds it. */
export function replaceByRenameSync(from: string, to: string, rename: RenameSync = fs.renameSync): void {
  const hold = holdReplacedFile(to);
  try {
    rename(from, to);
  } catch (error) {
    if (hold) {
      closeQuietly(hold.fd);
    }
    throw error;
  }
  if (hold) {
    releaseReplacedFile(hold, to);
  }
}

/**
 * The async form of `replaceByRenameSync`, for writers whose rename is a promise.
 *
 * When another name already holds the config, the rename is the caller's
 * synchronous one (`renameSync`), so no other callback can run (an in-process
 * send of the link among them) between the rename leaving the link as the old
 * file's only name and the truncation. A link made after the hold, in the
 * moment before an async rename, is still emptied, a callback later.
 */
export async function replaceByRename(
  from: string,
  to: string,
  rename: (from: string, to: string) => Promise<void> = (a, b) => fs.promises.rename(a, b),
  renameSync: RenameSync = fs.renameSync,
): Promise<void> {
  const hold = holdReplacedFile(to);
  if (hold?.linkedBefore) {
    replaceByRenameHeld(hold, from, to, renameSync);
    return;
  }
  try {
    await rename(from, to);
  } catch (error) {
    if (hold) {
      closeQuietly(hold.fd);
    }
    throw error;
  }
  if (hold) {
    releaseReplacedFile(hold, to);
  }
}

function replaceByRenameHeld(hold: ReplacedFileHold, from: string, to: string, renameSync: RenameSync): void {
  try {
    renameSync(from, to);
  } catch (error) {
    closeQuietly(hold.fd);
    throw error;
  }
  releaseReplacedFile(hold, to);
}
