/**
 * Writing one of a Memory Space's own files from the gateway: the README's
 * title (`setMemorySystemTitle`) and `system/access.json` (`updateAccessJson`),
 * each with the line it adds to `system/changelog.md`; `system/settings.json`
 * (`writeSettings`, `createSettings`), the legacy inbox ledger
 * `system/legacy-inbox.json` (`admitLegacyInboxContent`) and the root RECALL.md
 * and READ.md the boot backfill adds (`backfillMemoryRecallContracts`), which
 * add none; and a
 * new or repaired Space's starter files and the notes handed to it in
 * `memory/inbox/` (`memory_system_create`, and the core agents' Spaces made at
 * boot, `agents/memory/core-provision.ts`). A Space is agent-writable, so an
 * agent's shell can put a link at any of these names, or swap one in between
 * a check and the write. The adversarial review of 2026-11-20 found the rename
 * wrote README.md by path after checking it, and `system/` and its changelog
 * by path with no check: a link at `system/changelog.md` to the state dir's
 * 1p.json would have appended to the live config, which crash-loops the
 * runtime. The settings write, the backfill, the create tool and the boot's
 * core Spaces checked a path and wrote by it the same way: a link at
 * `system/settings.json`, at a WRITE.md the create tool marks for cleanup, or
 * at a starter file swapped in after its check, would have written over
 * 1p.json.
 *
 * So nothing here follows a link. The folders the write goes through are
 * opened without following one (`memory-space-contract-folder.ts`), and with
 * the descriptor walk (Linux with /proc, where the runtime runs) every file is
 * read, made, replaced or appended to through `/proc/self/fd/<fd>/<name>` with
 * O_NOFOLLOW, so a swap of a name after its open redirects nothing. A file is
 * replaced by a new one renamed over its name, which replaces a link swapped
 * in rather than writing through it, and made new with O_EXCL, which a link at
 * the name fails rather than follows. A file read or appended to is refused
 * when another name shares its inode: a hard link reaches a file outside the
 * root through a name inside it. Without the walk (macOS, Windows, a Linux
 * without /proc) the act uses each folder's checked real path, which narrows
 * the window to the gap between two calls.
 *
 * Every name is opened before anything is written, so a link at any of them
 * refuses the whole write with `memory_space_file_unsafe`, the file and the
 * step that clears it. The file's steps and the order they run in are kept in
 * this one file so they read together.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { decodeUtf8ForEdit } from "../infra/utf8-text-edit.js";
import { MEMORY_SPACE_READ_MAX_BYTES, readOpenedSync } from "./memory-space-bounded-read.js";
import {
  MEMORY_SPACE_FILE_UNREADABLE,
  REFUSED,
  errorCode,
  openSpaceFolder,
  openSpaceRoot,
  refusingAs,
  type SpaceFolder as Folder,
} from "./memory-space-contract-folder.js";
import { openFileSync } from "./memory-space-open-step.js";

export { MEMORY_SPACE_FILE_UNREADABLE, MEMORY_SPACE_FILE_UNSAFE } from "./memory-space-contract-folder.js";

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
/** Appending to a file that is there: never through a link as its last segment, never waiting on a FIFO. */
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | NO_FOLLOW | NON_BLOCK;
/** Making a new file: never one that is there, a link included (O_EXCL does not follow one). */
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;

const SYSTEM = "system";
const CHANGELOG = "changelog.md";
const CHANGELOG_PATH = `${SYSTEM}/${CHANGELOG}`;
/** The folder a note handed to a new Space is made in (`memory_system_create`'s `seed_files`). */
const INBOX = "memory/inbox";

/** The Space's own files this writes, by their path in the Space: the folder each is in ("" for the root) and its name. */
const SPACE_FILES = {
  "README.md": { folder: "", name: "README.md" },
  "SUMMARY.md": { folder: "", name: "SUMMARY.md" },
  "READ.md": { folder: "", name: "READ.md" },
  "WRITE.md": { folder: "", name: "WRITE.md" },
  "RECALL.md": { folder: "", name: "RECALL.md" },
  "system/access.json": { folder: SYSTEM, name: "access.json" },
  "system/settings.json": { folder: SYSTEM, name: "settings.json" },
  "system/legacy-inbox.json": { folder: SYSTEM, name: "legacy-inbox.json" },
} as const;

/** A file this writes, by its path in the Space: one of its own, or a note in its inbox. */
export type SpaceFilePath = keyof typeof SPACE_FILES | `${typeof INBOX}/${string}`;

/** What is written to the file. */
type SpaceFileContent =
  /** Its new text, whatever it has now. */
  | { text: string }
  /** Its new text made from the text it has now (null when it has none yet); null leaves it as it is. */
  | { change: (current: string | null) => string | null }
  /** Its text when it has none: one that is there, or made since the look, is kept as it is. */
  | { create: string };

export type SpaceFileWrite = SpaceFileContent & {
  /** The Space's root (`system_root`). */
  root: string;
  /** Optional workspace root (`workspace_path`) to refuse ancestor symlinks between it and `root`. */
  workspaceRoot?: string | null;
  /** The file written, by its path in the Space. */
  file: SpaceFilePath;
  /** The line added to `system/changelog.md` once the file is written; none for a write nobody asked for by name. */
  changelog?: string;
};

/** The folder `file` is in and its name there; an inbox note's name must be one plain name. */
function placeOf(file: SpaceFilePath): { folder: string; name: string } {
  if (Object.hasOwn(SPACE_FILES, file)) {
    return SPACE_FILES[file as keyof typeof SPACE_FILES];
  }
  // path-comparison-allow: a file named in the writer's own vocabulary, not a path from outside the Space.
  const name = file.startsWith(`${INBOX}/`) ? file.slice(INBOX.length + 1) : "";
  // oxlint-disable-next-line no-control-regex -- a NUL or a separator in the name is what this rejects.
  if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) {
    throw new Error(`memory_space_file_name_invalid:${JSON.stringify(file)}`);
  }
  return { folder: INBOX, name };
}

/** A plain file another name does not share: a hard link reaches a file outside the root through a name inside it. */
function refuseUnlessOwnFile(fd: number, stats: Stats): void {
  if (!stats.isFile() || stats.nlink > 1) {
    closeSync(fd);
    throw new Error(REFUSED);
  }
}

/** The text of `name` in `folder` now, to be changed and written back, or null when it is not there. */
function readCurrent(folder: Folder, name: string): string | null {
  const opened = openFileSync(folder.at(name), REFUSED, MEMORY_SPACE_FILE_UNREADABLE);
  if (opened === "missing") {
    return null;
  }
  refuseUnlessOwnFile(opened.fd, opened.stats);
  return decodeUtf8ForEdit(readOpenedSync(opened, MEMORY_SPACE_FILE_UNREADABLE, MEMORY_SPACE_READ_MAX_BYTES), name);
}

/** The changelog, open to append to, or null when there is none yet. */
function openChangelog(system: Folder): number | null {
  let fd: number;
  try {
    fd = openSync(system.at(CHANGELOG), APPEND_FLAGS);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return null;
    }
    // A link (ELOOP), a FIFO or a device (ENXIO, ENODEV) or a folder (EISDIR) in the file's place.
    if (code === "ELOOP" || code === "ENXIO" || code === "ENODEV" || code === "EISDIR") {
      throw new Error(REFUSED, { cause: error });
    }
    throw error;
  }
  let stats: Stats;
  try {
    stats = fstatSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  refuseUnlessOwnFile(fd, stats);
  return fd;
}

function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  let written = 0;
  while (written < bytes.length) {
    written += writeSync(fd, bytes, written, bytes.length - written);
  }
}

function writeAndClose(fd: number, text: string): void {
  try {
    writeAll(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * `name` in `folder` replaced with `text`: a new file written beside it, then
 * renamed over the name, which never writes through what has the name. A link
 * or anything but a plain file at the name now is refused, so the person hears
 * of it; one swapped in after this look is replaced, never followed.
 */
function replaceFile(folder: Folder, name: string, text: string): void {
  let seen: Stats | null = null;
  try {
    seen = lstatSync(folder.at(name));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
  if (seen && !seen.isFile()) {
    throw new Error(REFUSED);
  }
  const temp = folder.at(`.${name}.${randomUUID()}.writing`);
  try {
    writeAndClose(openSync(temp, CREATE_FLAGS, 0o666), text);
    renameSync(temp, folder.at(name));
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Not made, or not removable: the first error is the one to report.
    }
    // A folder in the file's place since the look.
    if (errorCode(error) === "EISDIR" || errorCode(error) === "ENOTEMPTY") {
      throw new Error(REFUSED, { cause: error });
    }
    throw error;
  }
}

/**
 * `name` in `folder` made with `text` when there is none, true when it was
 * made. A plain file there, or made since the look, is kept as it is; a link
 * or anything else at the name is refused, never followed (O_EXCL fails on one).
 */
function createFile(folder: Folder, name: string, text: string): boolean {
  let fd: number;
  try {
    fd = openSync(folder.at(name), CREATE_FLAGS, 0o666);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
    const entry = lstatSync(folder.at(name));
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(REFUSED, { cause: error });
    }
    return false;
  }
  writeAndClose(fd, text);
  return true;
}

/** Adds `entry` to the changelog: through the descriptor held, or as a new changelog made without following a link. */
function addChangelogEntry(system: Folder, held: number | null, entry: string): void {
  if (held !== null) {
    writeAll(held, entry);
    return;
  }
  let fd: number;
  try {
    fd = openSync(system.at(CHANGELOG), CREATE_FLAGS, 0o666);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw error;
    }
    // Made since the look: appended to as it is found, never through a link.
    const found = openChangelog(system);
    // Gone again as soon as it was there: changing under the write.
    if (found === null) {
      throw new Error(REFUSED, { cause: error });
    }
    writeAndClose(found, entry);
    return;
  }
  writeAndClose(fd, `# Changelog\n\n${entry}`);
}

/** The file written as `write` asks, true when it was: a change to null, or a create that finds one there, writes nothing. */
function writeContent(write: SpaceFileContent, folder: Folder, name: string, current: string | null): boolean {
  if ("create" in write) {
    return createFile(folder, name, write.create);
  }
  const text = "change" in write ? write.change(current) : write.text;
  if (text === null) {
    return false;
  }
  replaceFile(folder, name, text);
  return true;
}

/**
 * Writes one of the Space's own files, and its changelog line when it has one,
 * through no link (the file comment says how). True when the file was written:
 * a change that leaves it as it is, or a create that finds one there, writes
 * nothing, the changelog included.
 */
export function writeSpaceFile(write: SpaceFileWrite): boolean {
  const { folder: folderPath, name } = placeOf(write.file);
  const reads = "change" in write;
  const entry = write.changelog;
  const release: Array<() => void> = [];
  const hold = (folder: Folder): Folder => {
    release.push(() => folder.close());
    return folder;
  };
  try {
    const root = hold(openSpaceRoot(write.root, write.workspaceRoot));
    // A root file is read before `system/` is made, so a link at it leaves an older Space without one as it was.
    const rootCurrent = reads && !folderPath ? refusingAs(write.file, "file", () => readCurrent(root, name)) : null;
    const system = folderPath === SYSTEM || entry !== undefined ? hold(openSpaceFolder(root, SYSTEM)) : null;
    const changelog =
      system && entry !== undefined ? refusingAs(CHANGELOG_PATH, "file", () => openChangelog(system)) : null;
    if (changelog !== null) {
      release.push(() => closeSync(changelog));
    }
    const folder = !folderPath
      ? root
      : folderPath === SYSTEM && system
        ? system
        : hold(openSpaceFolder(root, folderPath));
    const current = reads && folderPath ? refusingAs(write.file, "file", () => readCurrent(folder, name)) : rootCurrent;
    const wrote = refusingAs(write.file, "file", () => writeContent(write, folder, name, current));
    if (wrote && system && entry !== undefined) {
      refusingAs(CHANGELOG_PATH, "file", () => addChangelogEntry(system, changelog, entry));
    }
    return wrote;
  } finally {
    for (const close of release.toReversed()) {
      close();
    }
  }
}
