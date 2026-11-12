/**
 * What a refusal says on a Linux Sidekick node.
 *
 * The desktop app has a connection page with a picker and ticks, and the
 * refusals the runtime builds itself name them ("Run commands ticked", "add it
 * on the connection page"). A Linux node is a service with no screen and no
 * page: the person changes access with `sudo sidekick access <choice>` and
 * grants folders as `[[folder]]` entries in `/etc/sidekick/access.toml`. These
 * are the same sentences the Sidekick service's own gate says
 * (`core/crates/mode/src/wording.rs`, `Wording::Linux`), so a refusal reads
 * the same whichever side raises it.
 *
 * Only the sentence changes. The refusal codes and their details are the
 * contract's, and a node that does not declare `linux` keeps the desktop words.
 *
 * Never use a phrase here that an older runtime reads as a transient fault
 * (`agents/tools/tool-error-context.ts`: "timeout", "try again", "connection
 * reset" and the rest). It retries on a match, and a refusal is final.
 * `sidekick-linux-wording.test.ts` holds every sentence to that.
 */

import { SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES } from "./sidekick-contract.js";

/** Does the node declare the Linux platform, in the connect frame's spelling? */
export function isSidekickLinuxPlatform(platform: string | undefined): boolean {
  return platform?.trim().toLowerCase() === SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES.linux;
}

/** The clause after "Sidekick on <computer> is in <mode>; " when a shell is refused. */
export const SIDEKICK_LINUX_SHELL_NEEDS =
  'shell commands need Change things or Full access. Ask whoever administers this computer to run "sudo sidekick access change"; "sidekick status" shows where access stands';

/** What to do about a path outside the granted folders. */
export const SIDEKICK_LINUX_GRANT_FOLDER =
  'ask whoever administers this computer to grant a folder with a [[folder]] entry in /etc/sidekick/access.toml (a path and an access of "r" or "rw"), or to set Full access with "sudo sidekick access full"';

/** What to do about a write into a folder granted read only. */
export const SIDEKICK_LINUX_FOLDER_READ_WRITE =
  'ask whoever administers this computer to set access = "rw" on its [[folder]] entry in /etc/sidekick/access.toml';
