// The hold marker: does a restored instance still wait for Go live?
//
// A full restore writes `state/.restore/hold.json` before its restart and Go
// live removes it (restore-hold.ts, restore-golive.ts). While it is there no
// channel account starts, no hosted app starts and no secret provider runs a
// program, and each of those asks here. A leaf on purpose: the secret
// resolver, which runs programs, reads it, so it costs that graph one file.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvePlayerOneStateDir } from "../canon/paths.js";

/** The directory every restore's staging and journal live in, relative to a root: never backed up, never moved. */
export const RESTORE_DIRNAME = ".restore";

/**
 * The hold marker, relative to the state root: present from the moment a full
 * restore is staged until Go live, and while it is there no channel account
 * starts, no hosted app starts and no secret provider runs a program.
 */
export const RESTORE_HOLD_MARKER_PATH = `${RESTORE_DIRNAME}/hold.json`;

/** True while a restored instance waits for Go live. One `existsSync`: cheap enough for every channel start. */
export function isRestoreHoldActive(roots: { state: string } = { state: resolvePlayerOneStateDir() }): boolean {
  return existsSync(join(roots.state, RESTORE_HOLD_MARKER_PATH));
}
