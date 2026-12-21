/**
 * Reading and changing a file in a harness agent's home without trusting a
 * name in it. The home is agent-writable (its harness works there), so any
 * name may be a link or a hard link to a file elsewhere, and a home itself may
 * have been swapped for a link. Every read here goes through the held home and
 * a no-follow, unshared handle, and every change is a rename inside the held
 * home, never a write through a name (security review of lane H, M3, L5, L6).
 *
 * Used by the hand-over, which reads AGENTS.md and ROLE.md at every session
 * start (`hand-over.ts`), by the home's seeding (`home.ts`) and by the one-time
 * steps that change a home (`migrations/2026-11-21-harness-home-*.ts`).
 */

import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { isSamePath, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import type { HeldInstructionRead } from "../../instructions/store.js";
import {
  openContainedFileSync,
  pinContainedDirectorySync,
  readDescriptorRangeSync,
  type PinnedDirectory,
} from "../../workspaces/pinned-fs.js";

/** A home is a folder of its own directly in the workspaces folder; anything else is refused. */
export function assertHarnessHomePath(home: string, root: string): string {
  const resolved = path.resolve(home);
  if (!isSamePath(path.dirname(resolved), root, { realpath: false }) || !path.basename(resolved)) {
    throw new Error(`a harness agent's home is a folder of its own in the workspaces folder, not ${resolved}`);
  }
  return resolved;
}

/**
 * Hold a home open as the folder of its own name in the workspaces folder: a
 * home that is a link is refused, even to another folder inside the root,
 * since it would be another agent's workspace. The caller closes it.
 */
export function pinHarnessHomeAtSync(rootReal: string, home: string): PinnedDirectory {
  return pinContainedDirectorySync(rootReal, home, undefined, path.join(rootReal, path.basename(home)));
}

/**
 * Hold a harness agent's existing home open, for a step that reads or changes
 * a file in it; undefined when there is no such folder. Throws for a home that
 * is a link or lies outside the workspaces folder. The caller closes it.
 */
export function pinHarnessHomeSync(home: string): PinnedDirectory | undefined {
  const root = resolvePlayerOneWorkspacesDir();
  const resolved = assertHarnessHomePath(home, root);
  let rootReal: string;
  try {
    rootReal = fsSync.realpathSync(root);
    const stat = fsSync.lstatSync(resolved);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return pinHarnessHomeAtSync(rootReal, resolved);
}

/**
 * A file's bytes in a held home, or undefined when it is missing or is not a
 * regular file of its own: a link, a folder, or a file another name shares (a
 * hard link) is never read, so nothing outside the home is read or decided on.
 * A file larger than `maxBytes` is not read either: every caller compares it
 * with a text of known length, so a larger file is not that text (security
 * review of lane H item 6, L3).
 */
export function readHarnessHomeFileSync(pinned: PinnedDirectory, name: string, maxBytes: number): Buffer | undefined {
  let held: ReturnType<typeof openContainedFileSync>;
  try {
    held = openContainedFileSync(pinned.real, pinned.entry(name), { noFollow: true, rejectHardlinks: true });
  } catch {
    return undefined;
  }
  try {
    return held.stat.size > maxBytes ? undefined : readDescriptorRangeSync(held.fd, 0, held.stat.size);
  } finally {
    fsSync.closeSync(held.fd);
  }
}

/**
 * A home file for the hand-over, through one handle: none when the home or the
 * file is missing, the home is a link, or the file is a link or a hard link
 * (refused, never followed), not read at all when it is over `maxBytes`, and
 * read no further than the size it was measured at.
 */
export function readHarnessHomeHeldSync(home: string, name: string, maxBytes: number): HeldInstructionRead {
  let pinned: PinnedDirectory | undefined;
  try {
    pinned = pinHarnessHomeSync(home);
  } catch {
    return { kind: "none" };
  }
  if (!pinned) {
    return { kind: "none" };
  }
  try {
    let held: ReturnType<typeof openContainedFileSync>;
    try {
      held = openContainedFileSync(pinned.real, pinned.entry(name), { noFollow: true, rejectHardlinks: true });
    } catch {
      return { kind: "none" };
    }
    try {
      if (held.stat.size > maxBytes) {
        return { kind: "too_large", bytes: held.stat.size };
      }
      // At most the size just checked: a file still growing is read only as far as it was measured, never past the
      // cap (security re-read of lane H, 22 Nov 2026).
      return { kind: "text", text: readDescriptorRangeSync(held.fd, 0, held.stat.size).toString("utf8") };
    } finally {
      fsSync.closeSync(held.fd);
    }
  } finally {
    pinned.close();
  }
}

/**
 * Symlink- and hardlink-safe file read inside an ordinary agent's workspace
 * directory (which may live outside the harness homes directory).
 */
export function readWorkspaceFileHeldSync(workspaceDir: string, name: string, maxBytes: number): HeldInstructionRead {
  let rootReal: string;
  try {
    const resolved = path.resolve(workspaceDir);
    const stat = fsSync.lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { kind: "none" };
    }
    rootReal = fsSync.realpathSync(resolved);
  } catch {
    return { kind: "none" };
  }
  let held: ReturnType<typeof openContainedFileSync>;
  try {
    held = openContainedFileSync(rootReal, path.join(rootReal, name), { noFollow: true, rejectHardlinks: true });
  } catch {
    return { kind: "none" };
  }
  try {
    if (held.stat.size > maxBytes) {
      return { kind: "too_large", bytes: held.stat.size };
    }
    return { kind: "text", text: readDescriptorRangeSync(held.fd, 0, held.stat.size).toString("utf8") };
  } finally {
    fsSync.closeSync(held.fd);
  }
}

/** A name in the home no file has: random, so a file planted at a known name cannot stop a step. */
function asideName(name: string, purpose: string): string {
  return `.${name}.${randomUUID()}.${purpose}`;
}

/**
 * Remove a file from a held home when it still holds exactly `content`, as Arc
 * wrote it; true when it was removed. It is first moved aside under a random
 * name in the held home and read again there, so what goes is the file that
 * was read: a file anybody changed, or a link swapped in, is put back.
 */
export function removeHarnessHomeFileIfUnchangedSync(pinned: PinnedDirectory, name: string, content: string): boolean {
  const expected = Buffer.from(content, "utf8");
  if (!readHarnessHomeFileSync(pinned, name, expected.length)?.equals(expected)) {
    return false;
  }
  const aside = asideName(name, "removing");
  fsSync.renameSync(pinned.entry(name), pinned.entry(aside));
  if (readHarnessHomeFileSync(pinned, aside, expected.length)?.equals(expected)) {
    fsSync.unlinkSync(pinned.entry(aside));
    return true;
  }
  fsSync.renameSync(pinned.entry(aside), pinned.entry(name));
  return false;
}

/**
 * Put `content` in place of a file in a held home, for a one-time step that
 * has just read the file through `readHarnessHomeFileSync` and decided by its
 * bytes. Written beside it under a random name and renamed over it, so a name
 * swapped for a link in between is replaced, never followed.
 */
export function replaceHarnessHomeFileSync(pinned: PinnedDirectory, name: string, content: string): void {
  const temporary = asideName(name, "tmp");
  fsSync.writeFileSync(pinned.entry(temporary), content, { flag: "wx", mode: 0o644 });
  try {
    fsSync.renameSync(pinned.entry(temporary), pinned.entry(name));
  } catch (error) {
    fsSync.rmSync(pinned.entry(temporary), { force: true });
    throw error;
  }
}

/**
 * Visit each home that is there, held, for a one-time step; a home that cannot
 * be held (a link, or outside the workspaces folder) is skipped and its agent
 * returned, so one bad home never fails the step for every other (review L5).
 */
export function visitHarnessHomesSync(
  homes: ReadonlyArray<{ agentId: string; home: string }>,
  visit: (agentId: string, pinned: PinnedDirectory) => void,
): string[] {
  const skipped: string[] = [];
  for (const { agentId, home } of homes) {
    let pinned: PinnedDirectory | undefined;
    try {
      pinned = pinHarnessHomeSync(home);
    } catch {
      skipped.push(agentId);
      continue;
    }
    if (!pinned) {
      continue;
    }
    try {
      visit(agentId, pinned);
    } finally {
      pinned.close();
    }
  }
  return skipped;
}
