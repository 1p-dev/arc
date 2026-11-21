/**
 * Write the practices every harness agent is handed, `HARNESS-AGENTS.md`
 * beside `ALL-AGENTS.md`, once (`agents/agent-harness/practices.ts`).
 *
 * WHY. Frank, 21 Nov 2026: one shared best-practices file for all harness
 * agents, which the operator edits or empties in one place, and which the
 * hand-over carries into every harness session. It starts with a short,
 * generic set, and nothing writes it after that.
 *
 * WHAT IT DOES. Where the file is not there, it is made with the default set,
 * only where nothing is (`wx`), so a file or a link that appeared meanwhile is
 * never written over or through. A fresh install runs it at its first boot.
 *
 * WHAT IT DOES NOT. Write over a file that is there, whatever it holds, an
 * empty one included. Run again: a file the operator removes stays removed.
 */

import fs from "node:fs";
import { DEFAULT_HARNESS_PRACTICES } from "../agents/agent-harness/practices.js";
import { resolveHarnessAgentsFilePath } from "../instructions/store.js";
import type { PlayerOneMigration } from "./types.js";

export const HARNESS_AGENTS_PRACTICES_ID = "2026-11-21-harness-agents-practices";

/** The stable name of the line that says the file was written. */
export const HARNESS_AGENTS_PRACTICES_EVENT = "harness_agents_practices";

/** Whether anything is at the file's name: a file, an empty one, or anything else the step must not touch. */
function present(): boolean {
  try {
    fs.lstatSync(resolveHarnessAgentsFilePath());
    return true;
  } catch (error) {
    // A link or a shared inode at the name is refused by the resolver: something is there.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export const migration: PlayerOneMigration = {
  id: HARNESS_AGENTS_PRACTICES_ID,
  introducedIn: "4.0.38",
  kind: "boot-once",
  run: ({ log }) => {
    let written = false;
    try {
      fs.writeFileSync(resolveHarnessAgentsFilePath(), DEFAULT_HARNESS_PRACTICES, { flag: "wx", mode: 0o644 });
      written = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    log.info(
      `evt=${HARNESS_AGENTS_PRACTICES_EVENT} written=${written}: the practices every harness agent is handed are in HARNESS-AGENTS.md`,
    );
  },
  verify: () => present(),
};
