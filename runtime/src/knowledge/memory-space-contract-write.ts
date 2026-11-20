/**
 * Writing one of a Memory Space's own files from the gateway: the README's
 * title (`setMemorySystemTitle`) and `system/access.json` (`updateAccessJson`),
 * each with the line it adds to `system/changelog.md`, and
 * `system/settings.json` (`writeSettings`) and the root RECALL.md and READ.md
 * the boot backfill adds (`backfillMemoryRecallContracts`), which add none. A
 * Space is agent-writable, so an agent's shell can put a link at any of these
 * names, or swap one in between a check and the write. The adversarial review
 * of 2026-11-20 found the rename wrote README.md by path after checking it,
 * and `system/` and its changelog by path with no check: a link at
 * `system/changelog.md` to the state dir's 1p.json would have appended to the
 * live config, which crash-loops the runtime. The settings write and the
 * backfill checked a path and wrote by it the same way: a link at
 * `system/settings.json`, or at READ.md swapped in after its check, would have
 * written over 1p.json.
 *
 * So nothing here follows a link. With the descriptor walk (Linux with /proc,
 * where the runtime runs) the root is opened from its parent without following
 * it, `system/` from the root's descriptor the same way, and every file is
 * read, made, replaced or appended to through `/proc/self/fd/<fd>/<name>` with
 * O_NOFOLLOW, so a swap of a name after its open redirects nothing. A file is
 * replaced by a new one renamed over its name, which replaces a link swapped
 * in rather than writing through it, and made new with O_EXCL, which a link at
 * the name fails rather than follows. A file read or appended to is refused
 * when another name shares its inode: a hard link reaches a file outside the
 * root through a name inside it. Without the walk (macOS, Windows, a Linux
 * without /proc) each folder is checked by `lstat` and the act uses its real
 * path, which narrows the window to the gap between two calls.
 *
 * Every name is opened before anything is written, so a link at any of them
 * refuses the whole write with `memory_space_file_unsafe`, the file and the
 * step that clears it. One walk, kept in one file so its steps and the order
 * they run in read together.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { MemorySpaceRefusal } from "../memory-space-registry/refusal.js";
import { MEMORY_SPACE_READ_MAX_BYTES, readOpenedSync } from "./memory-space-bounded-read.js";
import { descriptorPath, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { DIRECTORY_OPEN_FLAGS, openDirectorySync, openFileSync } from "./memory-space-open-step.js";
import { openSafeExistingSync } from "./memory-space-safe-open.js";
import { resolveSafeExistingPath } from "./memory-space-safe-path.js";

/** A name in the Space this write would have gone through is a link, or not the plain file or folder it should be. */
export const MEMORY_SPACE_FILE_UNSAFE = "memory_space_file_unsafe";
/** A file this write reads could not be read: its OS error is the cause. */
export const MEMORY_SPACE_FILE_UNREADABLE = "memory_space_file_unreadable";

/** What the walk's helpers throw for a name they refuse, turned into the refusal for that name. */
const REFUSED = "memory_space_contract_write_refused";

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
/** Appending to a file that is there: never through a link as its last segment, never waiting on a FIFO. */
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | NO_FOLLOW | NON_BLOCK;
/** Making a new file: never one that is there, a link included (O_EXCL does not follow one). */
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;

const SYSTEM = "system";
const CHANGELOG = "changelog.md";
const CHANGELOG_PATH = `${SYSTEM}/${CHANGELOG}`;

/** The files this writes, by their path in the Space: the folder each is in and its name there. */
const SPACE_FILES = {
  "README.md": { inSystem: false, name: "README.md" },
  "READ.md": { inSystem: false, name: "READ.md" },
  "RECALL.md": { inSystem: false, name: "RECALL.md" },
  "system/access.json": { inSystem: true, name: "access.json" },
  "system/settings.json": { inSystem: true, name: "settings.json" },
} as const;

/** A folder of the Space this write holds: through its descriptor, or by its checked real path. */
type Folder = { at(name: string): string; real?: string; close(): void };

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
  /** The file written, by its path in the Space. */
  file: keyof typeof SPACE_FILES;
  /** The line added to `system/changelog.md` once the file is written; none for a write nobody asked for by name. */
  changelog?: string;
};

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** `name` is the path in the Space, or null for the Space's folder itself. */
function refusal(name: string | null, kind: "file" | "folder"): MemorySpaceRefusal {
  const what = name === null ? "This memory space's folder" : `"${name}" in this memory space`;
  return new MemorySpaceRefusal(
    MEMORY_SPACE_FILE_UNSAFE,
    `${what} is a link, or not a plain ${kind}, so nothing was written through it. Make it a plain ${kind} of the space's own, or remove it, then try again.`,
    { file: name ?? "." },
  );
}

/** Runs one step of the walk, turning a name it refused into the refusal for that name. */
function refusingAs<T>(name: string | null, kind: "file" | "folder", step: () => T): T {
  try {
    return step();
  } catch (error) {
    if ((error as Error | undefined)?.message === REFUSED) {
      throw refusal(name, kind);
    }
    throw error;
  }
}

function heldFolder(fd: number): Folder {
  return { at: (name) => descriptorPath(fd, name), close: () => closeSync(fd) };
}

function checkedFolder(real: string): Folder {
  return { real, at: (name) => join(real, name), close: () => undefined };
}

/** The Space's root, which may not itself be a link (`memory-space-safe-open.ts` says why); links above it are followed. */
function openRoot(root: string): Folder {
  return refusingAs(null, "folder", () => {
    if (!descriptorWalkAvailable()) {
      const real = resolveSafeExistingPath(root, root, "directory", REFUSED, MEMORY_SPACE_FILE_UNREADABLE);
      if (!real) {
        throw new Error("memory_space_folder_missing");
      }
      return checkedFolder(real);
    }
    const opened = openSafeExistingSync(root, root, "directory", REFUSED, MEMORY_SPACE_FILE_UNREADABLE);
    if (!opened) {
      throw new Error("memory_space_folder_missing");
    }
    return heldFolder(opened.fd);
  });
}

/** `system/` in the root, made when it is missing (an older Space may have none). */
function openSystemFolder(root: Folder): Folder {
  return refusingAs(`${SYSTEM}/`, "folder", () => {
    try {
      mkdirSync(root.at(SYSTEM));
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
    }
    if (root.real !== undefined) {
      const entry = lstatSync(root.at(SYSTEM));
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new Error(REFUSED);
      }
      return checkedFolder(join(root.real, SYSTEM));
    }
    const opened = openDirectorySync(
      root.at(SYSTEM),
      DIRECTORY_OPEN_FLAGS,
      true,
      REFUSED,
      MEMORY_SPACE_FILE_UNREADABLE,
    );
    // Gone, or something else in its place, since it was made: changed under the write.
    if (typeof opened === "string") {
      throw new Error(REFUSED);
    }
    return heldFolder(opened.fd);
  });
}

/** A plain file another name does not share: a hard link reaches a file outside the root through a name inside it. */
function refuseUnlessOwnFile(fd: number, stats: Stats): void {
  if (!stats.isFile() || stats.nlink > 1) {
    closeSync(fd);
    throw new Error(REFUSED);
  }
}

/** The text of `name` in `folder` now, or null when it is not there. */
function readCurrent(folder: Folder, name: string): string | null {
  const opened = openFileSync(folder.at(name), REFUSED, MEMORY_SPACE_FILE_UNREADABLE);
  if (opened === "missing") {
    return null;
  }
  refuseUnlessOwnFile(opened.fd, opened.stats);
  return readOpenedSync(opened, MEMORY_SPACE_FILE_UNREADABLE, MEMORY_SPACE_READ_MAX_BYTES).toString("utf8");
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
  const { inSystem, name } = SPACE_FILES[write.file];
  const reads = "change" in write;
  const entry = write.changelog;
  const release: Array<() => void> = [];
  try {
    const root = openRoot(write.root);
    release.push(() => root.close());
    // A root file is read before `system/` is made, so a link at it leaves an older Space without one as it was.
    const rootCurrent = reads && !inSystem ? refusingAs(write.file, "file", () => readCurrent(root, name)) : null;
    const system = inSystem || entry !== undefined ? openSystemFolder(root) : null;
    if (system) {
      release.push(() => system.close());
    }
    const changelog =
      system && entry !== undefined ? refusingAs(CHANGELOG_PATH, "file", () => openChangelog(system)) : null;
    if (changelog !== null) {
      release.push(() => closeSync(changelog));
    }
    const folder = inSystem && system ? system : root;
    const current = reads && inSystem ? refusingAs(write.file, "file", () => readCurrent(folder, name)) : rootCurrent;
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
