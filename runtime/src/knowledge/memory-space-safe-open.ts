/**
 * Opening a path inside a Memory Space so that its check and its open are one
 * look at the file system.
 *
 * `memory-space-safe-path.ts` checks a path and hands back a path, and the
 * caller's read resolves that path again. In between, an agent with a shell in
 * its own Space can swap a checked directory for a link out of the Space, for
 * example with `renameat2(RENAME_EXCHANGE)` in a loop from another process. A
 * review probe that did that got file names from outside the Space out of the
 * pending-work walk in about 4% of walks: a recheck before each read only
 * narrows the window, and the walk has one at every level (#13).
 *
 * On Linux each segment is opened relative to its parent's open descriptor,
 * through `/proc/self/fd/<fd>/<name>`, with O_NOFOLLOW, so no link is followed
 * anywhere on the way and what is read is the object that was opened. A
 * directory is listed through its own descriptor path, which keeps naming the
 * directory that was opened whatever is renamed afterwards. Every directory
 * (each segment on the way, a directory target, a subdirectory a listing
 * named) is opened with O_DIRECTORY as well, so the kernel refuses anything
 * else with ENOTDIR before it would fail a socket with ENXIO or break a lease
 * on a file. O_DIRECTORY with O_NOFOLLOW reports a link as ENOTDIR, not ELOOP,
 * so that entry is then `lstat`ed in its parent, without opening it, to refuse
 * a link. Elsewhere (`descriptorWalkAvailable()` is false) the readers go by
 * checked path (`memory-space-safe-read.ts`) and a directory walk rechecks
 * what it reports (`memory-space-zone-walk.ts`).
 *
 * The walk starts at the boundary root's parent, which is opened following
 * links (a home-directory alias or a symlinked config home lies above a Space),
 * and opens the root itself like any other segment, so a root that is itself a
 * link is refused. An agent's own Space root (`<agent-ws>/memory`) is an entry
 * of the workspace its shell runs in: a review probe renamed it and linked it
 * to a Space-shaped folder outside it, a trashed or unregistered Space, and the
 * pending-work check named that folder's inbox files and the contract readers
 * returned its README (#13).
 *
 * The answers are `resolveSafeExistingPath`'s: a link on the way throws the
 * caller's unsafe code; a path that is not there, or that runs through
 * something that is not a directory, is null; a final entry of the wrong kind
 * (a socket or a device node included, which cannot be opened as a file) is
 * unsafe; any other failure throws the unreadable code with the OS error as
 * its cause. What is there when each segment is opened decides, so a reader
 * whose path is removed or turned into a directory under it gets the answer a
 * check at that moment would give, never an unclassified read error.
 */

import { closeSync, type Stats } from "node:fs";
import { basename, dirname } from "node:path";
import { descriptorPath } from "./memory-space-descriptor-walk.js";
import {
  DIRECTORY_OPEN_FLAGS,
  openDirectoryAsync,
  openDirectorySync,
  openFileAsync,
  openFileSync,
  ROOT_PARENT_OPEN_FLAGS,
  type OpenedEntry,
  type OpenedEntrySync,
  type Step,
} from "./memory-space-open-step.js";
import { planWalk, workspaceAncestorWalk, type SafePathKind } from "./memory-space-safe-path.js";

/**
 * Open the subdirectory `name` that a listing of the directory open as
 * `parentFd` named, without following it. A link in its place is refused, like
 * a link the listing showed; a file, a socket or nothing in its place is null,
 * since it was renamed under the walk and what is there now is read on the next
 * scan. Linux only.
 */
export async function openListedDirectoryAsync(
  parentFd: number,
  name: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<OpenedEntry | null> {
  const opened = await openDirectoryAsync(
    descriptorPath(parentFd, name),
    DIRECTORY_OPEN_FLAGS,
    true,
    unsafeCode,
    unreadableCode,
  );
  return typeof opened === "string" ? null : opened;
}

/**
 * The boundary root, opened from its parent's descriptor without following it,
 * so a root that is itself a link is refused with `unsafeCode`; when
 * `anchorRoot` (the workspace root) strictly contains `lexicalRoot`, every
 * segment between `anchorRoot` and `lexicalRoot` is walked with `O_NOFOLLOW`
 * from `anchorRoot` so an agent-writable ancestor link is refused too, while
 * links at or above `anchorRoot` (a home alias) are still followed.
 */
async function openRootAsync(
  lexicalRoot: string,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): Promise<Step<OpenedEntry>> {
  const ancestors = workspaceAncestorWalk(lexicalRoot, anchorRoot);
  if (ancestors) {
    let current = await openDirectoryAsync(
      ancestors.lexicalAnchor,
      ROOT_PARENT_OPEN_FLAGS,
      false,
      unsafeCode,
      unreadableCode,
    );
    try {
      for (const segment of ancestors.segments) {
        if (typeof current === "string") {
          return current;
        }
        const parent = current;
        current = "missing";
        try {
          current = await openDirectoryAsync(
            descriptorPath(parent.handle.fd, segment),
            DIRECTORY_OPEN_FLAGS,
            true,
            unsafeCode,
            unreadableCode,
          );
        } finally {
          await parent.handle.close();
        }
      }
      const opened = current;
      current = "missing";
      return opened;
    } finally {
      if (typeof current !== "string") {
        await current.handle.close();
      }
    }
  }
  const name = basename(lexicalRoot);
  if (!name) {
    return await openDirectoryAsync(lexicalRoot, ROOT_PARENT_OPEN_FLAGS, false, unsafeCode, unreadableCode);
  }
  const parent = await openDirectoryAsync(
    dirname(lexicalRoot),
    ROOT_PARENT_OPEN_FLAGS,
    false,
    unsafeCode,
    unreadableCode,
  );
  if (typeof parent === "string") {
    return parent;
  }
  try {
    return await openDirectoryAsync(
      descriptorPath(parent.handle.fd, name),
      DIRECTORY_OPEN_FLAGS,
      true,
      unsafeCode,
      unreadableCode,
    );
  } finally {
    await parent.handle.close();
  }
}

function openRootSync(
  lexicalRoot: string,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): Step<OpenedEntrySync> {
  const ancestors = workspaceAncestorWalk(lexicalRoot, anchorRoot);
  if (ancestors) {
    let current = openDirectorySync(
      ancestors.lexicalAnchor,
      ROOT_PARENT_OPEN_FLAGS,
      false,
      unsafeCode,
      unreadableCode,
    );
    try {
      for (const segment of ancestors.segments) {
        if (typeof current === "string") {
          return current;
        }
        const parent = current;
        current = "missing";
        try {
          current = openDirectorySync(
            descriptorPath(parent.fd, segment),
            DIRECTORY_OPEN_FLAGS,
            true,
            unsafeCode,
            unreadableCode,
          );
        } finally {
          closeSync(parent.fd);
        }
      }
      const opened = current;
      current = "missing";
      return opened;
    } finally {
      if (typeof current !== "string") {
        closeSync(current.fd);
      }
    }
  }
  const name = basename(lexicalRoot);
  if (!name) {
    return openDirectorySync(lexicalRoot, ROOT_PARENT_OPEN_FLAGS, false, unsafeCode, unreadableCode);
  }
  const parent = openDirectorySync(dirname(lexicalRoot), ROOT_PARENT_OPEN_FLAGS, false, unsafeCode, unreadableCode);
  if (typeof parent === "string") {
    return parent;
  }
  try {
    return openDirectorySync(descriptorPath(parent.fd, name), DIRECTORY_OPEN_FLAGS, true, unsafeCode, unreadableCode);
  } finally {
    closeSync(parent.fd);
  }
}

/** The last step's answer: the entry of the expected kind, null when it is not there, or the unsafe code. */
function settleLast<T extends { stats: Stats }>(
  last: Step<T>,
  expectedType: SafePathKind,
  unsafeCode: string,
): T | null {
  if (last === "missing") {
    return null;
  }
  if (last === "not_directory") {
    throw new Error(unsafeCode);
  }
  const ofKind = expectedType === "file" ? last.stats.isFile() : last.stats.isDirectory();
  if (!ofKind) {
    throw new Error(unsafeCode);
  }
  return last;
}

/**
 * Open `candidatePath` inside `boundaryRoot` one segment at a time from the
 * root's descriptor, as the file comment describes. Linux only: callers check
 * `descriptorWalkAvailable()` first. The caller closes what is returned.
 */
export async function openSafeExistingAsync(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: SafePathKind,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): Promise<OpenedEntry | null> {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  let current = await openRootAsync(walk.lexicalRoot, unsafeCode, unreadableCode, anchorRoot);
  try {
    for (const [index, segment] of walk.segments.entries()) {
      if (typeof current === "string") {
        // Not there, or under something that is not a directory.
        return null;
      }
      const parent = current;
      current = "missing";
      const path = descriptorPath(parent.handle.fd, segment);
      try {
        current =
          index === walk.segments.length - 1 && expectedType === "file"
            ? await openFileAsync(path, unsafeCode, unreadableCode)
            : await openDirectoryAsync(path, DIRECTORY_OPEN_FLAGS, true, unsafeCode, unreadableCode);
      } finally {
        await parent.handle.close();
      }
    }
    const opened = settleLast(current, expectedType, unsafeCode);
    current = "missing";
    return opened;
  } finally {
    if (typeof current !== "string") {
      await current.handle.close();
    }
  }
}

/** `openSafeExistingAsync` through the synchronous calls, for the synchronous readers. */
export function openSafeExistingSync(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: SafePathKind,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): OpenedEntrySync | null {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  let current = openRootSync(walk.lexicalRoot, unsafeCode, unreadableCode, anchorRoot);
  try {
    for (const [index, segment] of walk.segments.entries()) {
      if (typeof current === "string") {
        return null;
      }
      const parent = current;
      current = "missing";
      const path = descriptorPath(parent.fd, segment);
      try {
        current =
          index === walk.segments.length - 1 && expectedType === "file"
            ? openFileSync(path, unsafeCode, unreadableCode)
            : openDirectorySync(path, DIRECTORY_OPEN_FLAGS, true, unsafeCode, unreadableCode);
      } finally {
        closeSync(parent.fd);
      }
    }
    const opened = settleLast(current, expectedType, unsafeCode);
    current = "missing";
    return opened;
  } finally {
    if (typeof current !== "string") {
      closeSync(current.fd);
    }
  }
}
