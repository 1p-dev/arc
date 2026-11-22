/**
 * Give the harness agents an instance already has the new default AGENTS.md,
 * once, where theirs is still the old default byte for byte.
 *
 * WHY. Frank, 21 Nov 2026: "agents.md should just say 'you're working in Arc,
 * which is in control of the orchestration above you' ... it should be able to
 * be blanked and customised and not overwritten by any of our methods". A new
 * harness agent's AGENTS.md is that one line now (`DEFAULT_HARNESS_INSTRUCTIONS`,
 * `agents/agent-harness/home.ts`); what the old default told it about its home
 * and worktrees is the hand-over's. The homes made by the build before this
 * one hold the old default, headed by the agent's name.
 *
 * WHAT IT DOES. In each harness agent's home (`agent_harness` rows), an
 * AGENTS.md that is exactly the old default for the name on its first line is
 * replaced by the new line, through the held home: a link or a file another
 * name shares is never read, and the replacement is renamed over the name,
 * never written through it. One line says which (`evt=harness_home_default_instructions`).
 *
 * WHAT IT DOES NOT. Touch an AGENTS.md anybody changed, emptied or removed, a
 * ROLE.md, or an ordinary agent's workspace. Run again.
 */

import {
  readHarnessHomeFileSync,
  replaceHarnessHomeFileSync,
  visitHarnessHomesSync,
} from "../agents/agent-harness/home-files.js";
import { DEFAULT_HARNESS_INSTRUCTIONS, HARNESS_HOME_INSTRUCTIONS_FILE } from "../agents/agent-harness/home.js";
import { harnessAgentHome } from "../agents/agent-harness/start-target.js";
import { listAgentHarnesses } from "../agents/agent-harness/store.js";
import type { PlayerOneMigration } from "./types.js";

export const HARNESS_HOME_DEFAULT_INSTRUCTIONS_ID = "2026-11-21-harness-home-default-instructions";

/** The stable name of the line that says which homes were given the new default. */
export const HARNESS_HOME_DEFAULT_INSTRUCTIONS_EVENT = "harness_home_default_instructions";

/**
 * The AGENTS.md the build before this one wrote into a new harness agent's
 * home. Kept only to recognise an unchanged copy in a home it made; it goes
 * with this step.
 */
export function earlierDefaultHarnessInstructions(name: string): string {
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

/** More than the old default ever was, whatever the agent's name: a larger file is not it, and is not read. */
const EARLIER_DEFAULT_MAX_BYTES = 16 * 1024;

/** Whether the bytes are exactly the old default, for the name on their first line. */
function isEarlierDefault(bytes: Buffer): boolean {
  const text = bytes.toString("utf8");
  const name = /^# ([^\n]+)\n/u.exec(text)?.[1];
  return name !== undefined && text === earlierDefaultHarnessInstructions(name);
}

/** The harness agents whose AGENTS.md is still the old default, replaced when `replace` is set; and the homes skipped. */
function earlierDefaults(replace: boolean): { found: string[]; skipped: string[] } {
  const found: string[] = [];
  const homes = listAgentHarnesses().map((row) => ({ agentId: row.agentId, home: harnessAgentHome(row.agentId) }));
  const skipped = visitHarnessHomesSync(homes, (agentId, pinned) => {
    const held = readHarnessHomeFileSync(pinned, HARNESS_HOME_INSTRUCTIONS_FILE, EARLIER_DEFAULT_MAX_BYTES);
    if (held && isEarlierDefault(held)) {
      if (replace) {
        replaceHarnessHomeFileSync(pinned, HARNESS_HOME_INSTRUCTIONS_FILE, DEFAULT_HARNESS_INSTRUCTIONS);
      }
      found.push(agentId);
    }
  });
  return { found, skipped };
}

export const migration: PlayerOneMigration = {
  id: HARNESS_HOME_DEFAULT_INSTRUCTIONS_ID,
  introducedIn: "4.0.38",
  kind: "boot-once",
  run: ({ log }) => {
    const { found: replaced, skipped } = earlierDefaults(true);
    if (skipped.length > 0) {
      log.warn(
        `evt=${HARNESS_HOME_DEFAULT_INSTRUCTIONS_EVENT}_skipped homes=${skipped.join(",")}: a home that is a link or lies outside the workspaces folder was left alone`,
      );
    }
    log.info(
      `evt=${HARNESS_HOME_DEFAULT_INSTRUCTIONS_EVENT} replaced=${replaced.length}${replaced.length ? ` (${replaced.join(", ")})` : ""}: each unchanged old default AGENTS.md of a harness agent is the new one line`,
    );
  },
  verify: () => earlierDefaults(false).found.length === 0,
};
