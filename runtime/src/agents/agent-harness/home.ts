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

import fs from "node:fs/promises";
import { resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { assertHarnessHomePath, pinHarnessHomeAtSync } from "./home-files.js";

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
  // A home that is a link, even to another folder in the root, is refused (review L5).
  const pinned = pinHarnessHomeAtSync(rootReal, home);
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
