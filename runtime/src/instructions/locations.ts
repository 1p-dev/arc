/**
 * The shared instruction files' names, and whether a path an agent names is
 * one of the files themselves.
 *
 * Three files are loaded by every agent in a scope: the site's `ALL-AGENTS.md`
 * and the harness agents' `HARNESS-AGENTS.md` in the state dir, and each
 * project's `PROJECT-AGENTS.md` in `projects/<projectId>/` under it
 * (`store.ts` owns the guarded reads and writes). An agent changes them only
 * with the operator's yes on a card (Frank, 22 Nov 2026;
 * `canon/permission-requests-instructions.ts`), so every file tool asks
 * `sharedInstructionFileAt` before a change: the path policy
 * (`infra/agent-protected-path.ts`), the Workspace tools' shared guard
 * (`workspaces/tools/shared.ts`) and the tool-deny hook.
 *
 * REAL LOCATIONS ONLY. A path counts after `..`, links and case are resolved:
 * `x/../ALL-AGENTS.md` in the state dir, a link anywhere that leads to the
 * file (a dangling one too) and `all-agents.md` are the file. A file of the
 * same name anywhere else, such as a repository's own `PROJECT-AGENTS.md`, is
 * not, and stays an ordinary file (the orchestrator's ruling, 22 Nov 2026).
 * Case and Unicode form are folded on every platform, so the answer is the
 * same on a filesystem that folds them and on one that does not.
 *
 * A leaf, with the state dir passed in, so the path policy asks it without the
 * project store.
 */

import fs from "node:fs";
import path from "node:path";
import { isWithin } from "../canon/paths.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { PROJECT_CONTENT_DIRNAME } from "../projects/content-dirname.js";

export const ALL_AGENTS_FILENAME = "ALL-AGENTS.md";
export const PROJECT_AGENTS_FILENAME = "PROJECT-AGENTS.md";
/** The practices every harness agent is handed, beside ALL-AGENTS.md (`agents/agent-harness/practices.ts`). */
export const HARNESS_AGENTS_FILENAME = "HARNESS-AGENTS.md";
export const AGENT_INSTRUCTIONS_FILENAME = "AGENTS.md";

export type SharedInstructionFile =
  | { scope: "site"; fileName: typeof ALL_AGENTS_FILENAME }
  | { scope: "harness"; fileName: typeof HARNESS_AGENTS_FILENAME }
  | { scope: "project"; fileName: typeof PROJECT_AGENTS_FILENAME; projectId: string };

/** More links than this in a row is a loop, which no write gets through. */
const MAX_LINK_HOPS = 40;

function fold(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/**
 * Where a path really leads: its folder through links and `..`, then a link at
 * its name followed, a dangling one too, since a write through a dangling link
 * creates the file it names. A tail that does not exist yet is kept as written.
 */
export function realLocationOf(target: string): string {
  let current = path.resolve(target);
  for (let hop = 0; hop < MAX_LINK_HOPS; hop += 1) {
    const located = path.join(resolvePathViaExistingAncestorSync(path.dirname(current)), path.basename(current));
    try {
      if (!fs.lstatSync(located).isSymbolicLink()) {
        return located;
      }
      current = path.resolve(path.dirname(located), fs.readlinkSync(located));
    } catch {
      return located;
    }
  }
  return path.resolve(target);
}

function folders(stateDir: string): { state: string; projects: string } {
  const state = resolvePathViaExistingAncestorSync(stateDir);
  return { state: fold(state), projects: fold(path.join(state, PROJECT_CONTENT_DIRNAME)) };
}

/** Which shared instruction file `target` really is, or null for any other path. */
export function sharedInstructionFileAt(target: string, stateDir: string): SharedInstructionFile | null {
  const located = realLocationOf(target);
  const name = fold(path.basename(located));
  const folder = path.dirname(located);
  const roots = folders(stateDir);
  if (fold(folder) === roots.state) {
    if (name === fold(ALL_AGENTS_FILENAME)) {
      return { scope: "site", fileName: ALL_AGENTS_FILENAME };
    }
    return name === fold(HARNESS_AGENTS_FILENAME) ? { scope: "harness", fileName: HARNESS_AGENTS_FILENAME } : null;
  }
  if (name === fold(PROJECT_AGENTS_FILENAME) && fold(path.dirname(folder)) === roots.projects) {
    return { scope: "project", fileName: PROJECT_AGENTS_FILENAME, projectId: path.basename(folder) };
  }
  return null;
}

/**
 * Whether moving or deleting `folder` as a whole would take one of the files
 * with it: the state dir or a folder above it, the projects folder, or one
 * project's folder.
 */
export function holdsSharedInstructionFile(folder: string, stateDir: string): boolean {
  const located = fold(realLocationOf(folder));
  const roots = folders(stateDir);
  // Both sides are real and folded already, so the comparison is on the strings alone.
  const above = isWithin(located, roots.state, { realpath: false });
  return above || located === roots.projects || fold(path.dirname(located)) === roots.projects;
}
