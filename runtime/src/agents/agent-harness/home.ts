/**
 * A harness agent's home: its workspace, where every session starts (plan
 * `harness-agents`, decision 4). It holds the agent's own `AGENTS.md` and an
 * optional `ROLE.md`, which people and agents edit and the hand-over reads
 * fresh at every session start (`hand-over.ts`). Arc never writes either file
 * into a repository (decision 5); it writes them here once, when the agent is
 * made (for the seeded `claude` and `codex`, when first seeded), and never
 * again: no boot step, turn (`agents/workspace.ts`) or repair writes into a
 * home, so a file somebody emptied or removed stays so.
 *
 * The home is under the instance's workspaces folder, which agents can write.
 * So the folder is held open and proved to be inside that root before a file
 * is made in it, and each file is made only where nothing is (`wx`): a home
 * swapped for a link out of the root is refused, and a link left where a file
 * would go is never followed.
 */

import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isSamePath, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { openContainedFileSync, pinContainedDirectorySync, type PinnedDirectory } from "../../workspaces/pinned-fs.js";

export const HARNESS_HOME_INSTRUCTIONS_FILE = "AGENTS.md";
export const HARNESS_HOME_ROLE_FILE = "ROLE.md";

/**
 * The AGENTS.md a new harness agent starts with: one line and nothing else
 * (Frank, 21 Nov 2026: "it should basically be empty - agents.md should just
 * say 'you're working in Arc, which is in control of the orchestration above
 * you' ... it should be able to be blanked and customised and not overwritten
 * by any of our methods"). What Arc tells it about its home, worktrees and a
 * repository's own instruction files is the hand-over's (`hand-over.ts`).
 */
export const DEFAULT_HARNESS_INSTRUCTIONS =
  "You're working in Arc, which is in control of the orchestration above you.\n";

export type SeededHarnessHome = { written: string[] };

/**
 * Make the home and write the files it does not have yet. `role` is written as
 * ROLE.md only when given. Safe to repeat: a file already there is kept.
 */
export async function seedHarnessHome(params: {
  home: string;
  instructions: string;
  role?: string;
}): Promise<SeededHarnessHome> {
  const root = resolvePlayerOneWorkspacesDir();
  await fs.mkdir(root, { recursive: true });
  const rootReal = await fs.realpath(root);
  const home = assertHarnessHomePath(params.home, root);
  await fs.mkdir(home, { recursive: true });
  const pinned = pinContainedDirectorySync(rootReal, home);
  try {
    const files: Array<[string, string]> = [[HARNESS_HOME_INSTRUCTIONS_FILE, params.instructions]];
    if (params.role?.trim()) {
      files.push([HARNESS_HOME_ROLE_FILE, params.role]);
    }
    const written: string[] = [];
    for (const [name, content] of files) {
      try {
        await fs.writeFile(pinned.entry(name), content, { flag: "wx", mode: 0o644 });
        written.push(name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
    }
    return { written };
  } finally {
    pinned.close();
  }
}

/** A home is a folder of its own directly in the workspaces folder; anything else is refused. */
function assertHarnessHomePath(home: string, root: string): string {
  const resolved = path.resolve(home);
  if (!isSamePath(path.dirname(resolved), root, { realpath: false }) || !path.basename(resolved)) {
    throw new Error(`a harness agent's home is a folder of its own in the workspaces folder, not ${resolved}`);
  }
  return resolved;
}

/**
 * Hold a harness agent's existing home open, proved to be inside the
 * workspaces folder, for a one-time step that changes a file in it; undefined
 * when there is no such folder. The caller closes it.
 */
export function pinHarnessHomeSync(home: string): PinnedDirectory | undefined {
  const root = resolvePlayerOneWorkspacesDir();
  const resolved = assertHarnessHomePath(home, root);
  let rootReal: string;
  try {
    rootReal = fsSync.realpathSync(root);
    if (!fsSync.statSync(resolved).isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return pinContainedDirectorySync(rootReal, resolved);
}

/**
 * A file's bytes in a held home, or undefined when it is missing or is not a
 * regular file of its own: a link, a folder, or a file another name shares (a
 * hard link) is never read, so a step deciding by content decides on nothing
 * outside the home.
 */
export function readHarnessHomeFileSync(pinned: PinnedDirectory, name: string): Buffer | undefined {
  let held: ReturnType<typeof openContainedFileSync>;
  try {
    held = openContainedFileSync(pinned.real, pinned.entry(name), { noFollow: true, rejectHardlinks: true });
  } catch {
    return undefined;
  }
  try {
    return fsSync.readFileSync(held.fd);
  } finally {
    fsSync.closeSync(held.fd);
  }
}

/**
 * Remove a file from a held home when it still holds exactly `content`, as Arc
 * wrote it; true when it was removed. A file anybody changed is kept. Removing
 * a name never follows it, so a link swapped in after the read is what goes.
 */
export function removeHarnessHomeFileIfUnchangedSync(pinned: PinnedDirectory, name: string, content: string): boolean {
  const held = readHarnessHomeFileSync(pinned, name);
  if (!held?.equals(Buffer.from(content, "utf8"))) {
    return false;
  }
  fsSync.unlinkSync(pinned.entry(name));
  return true;
}

/**
 * Put `content` in place of a file in a held home, for a one-time step that
 * has just read the file through `readHarnessHomeFileSync` and decided by its
 * bytes. Written beside it and renamed over it, so a name swapped for a link
 * in between is replaced, never followed.
 */
export function replaceHarnessHomeFileSync(pinned: PinnedDirectory, name: string, content: string): void {
  const temporary = `.${name}.${process.pid}.tmp`;
  fsSync.writeFileSync(pinned.entry(temporary), content, { flag: "wx", mode: 0o644 });
  try {
    fsSync.renameSync(pinned.entry(temporary), pinned.entry(name));
  } catch (error) {
    fsSync.rmSync(pinned.entry(temporary), { force: true });
    throw error;
  }
}
