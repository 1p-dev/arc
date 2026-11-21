/**
 * A harness agent's home: its workspace, where every session starts (plan
 * `harness-agents`, decision 4). It holds the agent's own `AGENTS.md` and an
 * optional `ROLE.md`, which people and agents edit and the hand-over reads
 * fresh at every session start (`hand-over.ts`). Arc never writes either file
 * into a repository (decision 5); it writes them here once, when the agent is
 * made, and never again, so a file somebody emptied or removed stays so.
 *
 * The home is under the instance's workspaces folder, which agents can write.
 * So the folder is held open and proved to be inside that root before a file
 * is made in it, and each file is made only where nothing is (`wx`): a home
 * swapped for a link out of the root is refused, and a link left where a file
 * would go is never followed.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { isSamePath, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";

export const HARNESS_HOME_INSTRUCTIONS_FILE = "AGENTS.md";
export const HARNESS_HOME_ROLE_FILE = "ROLE.md";

/** The instructions a new harness agent starts with, when its creator writes none. */
export function defaultHarnessInstructions(name: string): string {
  return [
    `# ${name}`,
    "",
    "This folder is your home. Every session starts here, and this file and ROLE.md, when there is one, are read into your instructions at the start of each session.",
    "",
    "Do your work from here: clone a repository or make a worktree inside this folder, and read that repository's own instruction files when you move into it.",
    "",
    "Edit this file to change your standing instructions.",
    "",
  ].join("\n");
}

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
  const home = path.resolve(params.home);
  if (!isSamePath(path.dirname(home), root, { realpath: false }) || !path.basename(home)) {
    throw new Error(`a harness agent's home is a folder of its own in the workspaces folder, not ${home}`);
  }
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
