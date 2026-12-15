/**
 * The folders of a Memory Space that a write of one of its own files goes
 * through (`memory-space-contract-write.ts`): the Space's root and the folders
 * in it (`system/`, `memory/`, `memory/inbox/`, `memory/library/`). A Space is
 * agent-writable, so any of them may be a link out of it, or be swapped for one
 * between a check and the write.
 *
 * With the descriptor walk (Linux with /proc, where the runtime runs) the root
 * is opened from its parent without following it, and each folder in it from
 * the descriptor of the one above it with O_NOFOLLOW|O_DIRECTORY, made there
 * first when it is missing, so whatever is renamed afterwards the write lands
 * in the folder that was opened. Without the walk (macOS, Windows, a Linux
 * without /proc) each folder is checked by `lstat` and the write uses its real
 * path, which narrows the window to the gap between two calls. A link, or
 * anything but a folder, at any of them refuses the write with
 * `memory_space_file_unsafe` and the folder; links above the root are followed
 * (`memory-space-safe-open.ts` says why).
 *
 * `ensureSpaceFolders` makes a new Space's folders the same way, so a link at
 * the Space's folder, or at `memory/`, makes nothing where it points.
 */

import { closeSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { MemorySpaceRefusal } from "../memory-space-registry/refusal.js";
import { descriptorPath, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { DIRECTORY_OPEN_FLAGS, openDirectorySync } from "./memory-space-open-step.js";
import { openSafeExistingSync } from "./memory-space-safe-open.js";
import { resolveSafeExistingPath } from "./memory-space-safe-path.js";

/** A name in the Space this write would have gone through is a link, or not the plain file or folder it should be. */
export const MEMORY_SPACE_FILE_UNSAFE = "memory_space_file_unsafe";
/** A file this write reads could not be read: its OS error is the cause. */
export const MEMORY_SPACE_FILE_UNREADABLE = "memory_space_file_unreadable";

/** What the walk's helpers throw for a name they refuse, turned into the refusal for that name by `refusingAs`. */
export const REFUSED = "memory_space_contract_write_refused";

/** A folder of the Space this write holds: through its descriptor, or by its checked real path. */
export type SpaceFolder = { at(name: string): string; real?: string; close(): void };

export function errorCode(error: unknown): string | undefined {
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

/**
 * Why a write of a Space's files was skipped, for a caller that skips the
 * Space and carries on (the boot's recall backfill and core Spaces): its
 * report's line, and its log line's fields (a refusal's code and file, or any
 * other fault's message).
 */
export function spaceWriteSkip(error: unknown): { error: string; fields: string } {
  if (error instanceof MemorySpaceRefusal) {
    const file = typeof error.details?.file === "string" ? error.details.file : ".";
    return { error: `${error.code}:${file}`, fields: `reason=${error.code} file=${file}` };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { error: message, fields: `reason=${JSON.stringify(message)}` };
}

/** Runs one step of the walk, turning a name it refused into the refusal for that name. */
export function refusingAs<T>(name: string | null, kind: "file" | "folder", step: () => T): T {
  try {
    return step();
  } catch (error) {
    if ((error as Error | undefined)?.message === REFUSED) {
      throw refusal(name, kind);
    }
    throw error;
  }
}

function heldFolder(fd: number): SpaceFolder {
  return { at: (name) => descriptorPath(fd, name), close: () => closeSync(fd) };
}

function checkedFolder(real: string): SpaceFolder {
  return { real, at: (name) => join(real, name), close: () => undefined };
}

/** The Space's root, which may not itself be a link (nor any ancestor under `anchorRoot`); links above it are followed. */
export function openSpaceRoot(root: string, anchorRoot?: string | null): SpaceFolder {
  return refusingAs(null, "folder", () => {
    if (!descriptorWalkAvailable()) {
      const real = resolveSafeExistingPath(root, root, "directory", REFUSED, MEMORY_SPACE_FILE_UNREADABLE, anchorRoot);
      if (!real) {
        throw new Error("memory_space_folder_missing");
      }
      return checkedFolder(real);
    }
    const opened = openSafeExistingSync(root, root, "directory", REFUSED, MEMORY_SPACE_FILE_UNREADABLE, anchorRoot);
    if (!opened) {
      throw new Error("memory_space_folder_missing");
    }
    return heldFolder(opened.fd);
  });
}

/** The folder `name` in `parent`, made when it is missing; `shown` is its path in the Space, for the refusal. */
function openSubfolder(parent: SpaceFolder, name: string, shown: string): SpaceFolder {
  return refusingAs(`${shown}/`, "folder", () => {
    try {
      mkdirSync(parent.at(name));
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
    }
    if (parent.real !== undefined) {
      const entry = lstatSync(parent.at(name));
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new Error(REFUSED);
      }
      return checkedFolder(join(parent.real, name));
    }
    const opened = openDirectorySync(
      parent.at(name),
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

/**
 * The folder at `folder` (a path in the Space, `system` or `memory/inbox`) in
 * `root`, each folder on the way made when missing. The folders opened on the
 * way are closed; the caller closes the one returned.
 */
export function openSpaceFolder(root: SpaceFolder, folder: string): SpaceFolder {
  let current = root;
  let shown = "";
  try {
    for (const name of folder.split("/")) {
      shown = shown ? `${shown}/${name}` : name;
      const next = openSubfolder(current, name, shown);
      if (current !== root) {
        current.close();
      }
      current = next;
    }
  } catch (error) {
    if (current !== root) {
      current.close();
    }
    throw error;
  }
  return current;
}

/**
 * Makes `folders` (paths in the Space) in the Space at `root` where they are
 * missing, through no link: a link, or anything but a folder, at the root or
 * any of them refuses with `memory_space_file_unsafe` and the folder, and
 * nothing is made where it points. The root must be there.
 */
export function ensureSpaceFolders(root: string, folders: readonly string[]): void {
  const opened = openSpaceRoot(root);
  try {
    for (const folder of folders) {
      openSpaceFolder(opened, folder).close();
    }
  } finally {
    opened.close();
  }
}
