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

import { SIDEKICK_DESKTOP_PLATFORM_WIRE_NAMES, type SidekickMode } from "./sidekick-contract.js";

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

/** The word `sidekick access` takes for each mode. */
export const SIDEKICK_LINUX_ACCESS_CHOICE: Record<SidekickMode, string> = {
  off: "off",
  observe: "observe",
  control: "change",
  "full-access": "full",
};

/**
 * Who changes access on a Linux node, and the command that does it. With no choice named it
 * gives the two that admit a shell and files, since those are the only verbs a service has.
 */
function linuxAccessRemedy(choice?: string): string {
  return choice
    ? `ask whoever administers this computer to run "sudo sidekick access ${choice}"`
    : 'ask whoever administers this computer to run "sudo sidekick access change" (or "sudo sidekick access full")';
}

/**
 * `SIDEKICK_MODE_REFUSED` as the generic reading words it, on Linux: the mode the node is in,
 * what the verb needs, and the command that raises it. `choice` is the word for the mode the
 * verb needs, when the caller can name one.
 */
export function sidekickLinuxModeRefusedText(params: { mode: string; needs: string; choice?: string }): string {
  return `the user's Sidekick is in ${params.mode}; this needs ${params.needs} or higher; ${linuxAccessRemedy(params.choice)}, do not retry`;
}

/**
 * `SIDEKICK_TOOL_NOT_GRANTED` on Linux, where there are no ticks: the shell and the files verbs
 * come with Change things, and no choice gives a service a screen.
 */
export function sidekickLinuxToolNotGrantedText(params: { tool?: string; detail: string }): string {
  const tool = params.tool?.trim().toLowerCase();
  if (tool === "screen" || tool === "act") {
    return `Sidekick on this computer is a service with no screen, so the ${tool === "act" ? "acting" : "seeing"} verbs are not available${params.detail}; nothing the user changes will help, do not retry`;
  }
  if (tool === "shell" || tool === "files") {
    const what = tool === "shell" ? "shell commands" : "file access";
    return `Sidekick on this computer does not allow ${what}${params.detail}; ${linuxAccessRemedy("change")}, do not retry`;
  }
  return `Sidekick on this computer does not allow this${params.detail}; ${linuxAccessRemedy()}, do not retry`;
}

const DESKTOP_RUN_COMMANDS = "with Run commands ticked or in Full access";
const LINUX_RUN_COMMANDS = 'with access set to Change things or Full access ("sudo sidekick access change")';

/**
 * The "no attached node can run commands" requirement, in the words of the platforms present.
 *
 * Only a Linux node changes it: all Linux says the sudo command, a Linux node beside any other
 * (or one that declares no platform) says both ways briefly, and with no Linux node it is the
 * desktop sentence it always was.
 */
export function sidekickRunCommandsRequirement(platforms: ReadonlyArray<string | undefined>): string {
  const linux = platforms.filter((platform) => isSidekickLinuxPlatform(platform)).length;
  if (linux === 0) {
    return DESKTOP_RUN_COMMANDS;
  }
  if (linux === platforms.length) {
    return LINUX_RUN_COMMANDS;
  }
  return `${DESKTOP_RUN_COMMANDS} (on Linux, with access set to Change things or Full access: "sudo sidekick access change")`;
}
