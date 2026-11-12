/**
 * A Sidekick computer's access mode, as it reaches the gateway.
 *
 * The connect frame is closed to extra fields (`ConnectParamsSchema`,
 * `additionalProperties: false`) and there is no node metadata method, so the
 * companion reports its mode as a capability alongside `vault.substitute`:
 * `sidekick.mode:full-access`. That makes the mode a fact `node.list` already
 * carries, with no new wire shape, and `sidekick.mode.changed` keeps it current
 * while the node stays connected.
 *
 * The mode read here is never a boundary. The local gate on the computer is,
 * and it refuses with `SIDEKICK_MODE_REFUSED` whatever this says; knowing the mode
 * only lets the gateway refuse in the same words without a round trip, and lets
 * the agent see what a computer will accept before it tries.
 *
 * The vocabulary itself -- the modes, the tools and the capability prefixes --
 * belongs to `sidekick-contract.ts`, which the companion's own copy is pinned
 * against. This file is the reading of it.
 */

import {
  SIDEKICK_FILE_ACCESS,
  SIDEKICK_FILES_ALL_CAP_PREFIX,
  SIDEKICK_FILES_CAP_PREFIX,
  SIDEKICK_LEGACY_MODE_ALIASES,
  SIDEKICK_MODE_CAP_PREFIX,
  SIDEKICK_MODES,
  SIDEKICK_TOOL_CAP_PREFIX,
  SIDEKICK_TOOLS,
  SIDEKICK_DEFAULT_SURFACE,
  SIDEKICK_TOOLS_BY_SURFACE,
  readSidekickSurfaceFromCaps,
  sidekickLowestModeForVerb,
  sidekickModeOffersTool,
  type SidekickFileAccess,
  type SidekickBrowserTool,
  type SidekickMode,
  type SidekickSurface,
  type SidekickSurfaceTool,
  type SidekickTool,
} from "./sidekick-contract.js";
import { oneLine } from "./sidekick-line-text.js";
import { isSidekickLinuxPlatform, SIDEKICK_LINUX_SHELL_NEEDS } from "./sidekick-linux-wording.js";

export {
  SIDEKICK_MODE_CAP_PREFIX,
  SIDEKICK_MODES,
  type SidekickFileAccess,
  type SidekickMode,
  type SidekickSurface,
  type SidekickSurfaceTool,
  type SidekickTool,
};

export const SIDEKICK_FULL_ACCESS: SidekickMode = "full-access";

/**
 * What the connection page calls each mode (operator ruling 2026-09-07).
 *
 * These are the words the person chose from, so a refusal, a standing line and
 * a mode-change notice all name the control they will look for. "Change things"
 * rather than "Control": the wire spelling stayed `control` because both sides
 * were already built to it, and only the label moved.
 */
const MODE_LABELS: Record<SidekickMode, string> = {
  off: "Off",
  observe: "Observe only",
  control: "Change things",
  "full-access": "Full access",
};

/** The mode a node declares, or undefined when it declares none. */
export function readSidekickModeFromCaps(caps: readonly string[] | undefined): SidekickMode | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(SIDEKICK_MODE_CAP_PREFIX)) {
      continue;
    }
    const mode = parseSidekickMode(cap.slice(SIDEKICK_MODE_CAP_PREFIX.length));
    if (mode) {
      return mode;
    }
  }
  return undefined;
}

/** Replace whatever mode a capability list carries with this one. */
export function withSidekickModeCap(caps: readonly string[] | undefined, mode: SidekickMode): string[] {
  const rest = (caps ?? []).filter((cap) => typeof cap === "string" && !cap.startsWith(SIDEKICK_MODE_CAP_PREFIX));
  return [...rest, `${SIDEKICK_MODE_CAP_PREFIX}${mode}`];
}

/**
 * Replace a capability list's whole access statement: the mode, and the ticks
 * under it.
 *
 * `sidekick.mode.changed` is the only thing that keeps the registry's copy true
 * while a computer stays connected, and since the ruling of 2026-09-07 the mode
 * word does not say what a connection admits -- the ticks do. A change that
 * keeps the word (Change things to Change things, one box ticked) is exactly a
 * tick change, so writing the mode alone leaves every reader of `node.caps`
 * describing and gating on the set the computer connected with (#740).
 *
 * `tools` undefined means the event did not say, which is a companion older
 * than the `tools` field: its ticks are left alone rather than cleared, since
 * clearing them would refuse a shell nobody unticked. An empty array is a
 * statement -- nothing is ticked -- and clears them.
 *
 * Written in the contract's order, like `readSidekickToolsFromCaps` reads them, so
 * a registry entry cannot come to hold the same ticks in two orders. Every
 * other capability is kept: the shell name and the folder grants are separate
 * facts and this event carries neither.
 */
export function withSidekickAccessCaps(
  caps: readonly string[] | undefined,
  mode: SidekickMode,
  tools?: readonly SidekickSurfaceTool[],
): string[] {
  const withMode = withSidekickModeCap(caps, mode);
  if (!tools) {
    return withMode;
  }
  const rest = withMode.filter((cap) => !cap.startsWith(SIDEKICK_TOOL_CAP_PREFIX));
  // The surface decides which ticks exist, so a tick this connection's surface
  // does not have is dropped here as well as when caps are read: a browser
  // cannot come to carry `sidekick.tool:shell` by way of a mode-change event.
  const ticked = SIDEKICK_TOOLS_BY_SURFACE[readSidekickSurfaceFromCaps(caps)].filter((tool) => tools.includes(tool));
  return [...rest, ...ticked.map((tool) => `${SIDEKICK_TOOL_CAP_PREFIX}${tool}`)];
}

/**
 * The ticked tools a `sidekick.mode.changed` payload reports, or undefined when it
 * reports none at all.
 *
 * Strict against the contract and quiet about the rest: a companion newer than
 * this gateway may tick something it has never heard of, and a name the gateway
 * cannot place is dropped rather than thrown, because a whole access change
 * refused over one unknown word would leave the registry stale -- which is the
 * defect this reading exists to fix. Undefined and `[]` are different answers:
 * nothing said versus nothing ticked.
 *
 * Read against the ticks of the surface that sent it, in that surface's own
 * order. A browser reports `page` and `act`; read against the desktop list the
 * first live mode change would drop `page` and leave the standing line saying
 * the agent can act on a page it cannot see, which is #740 again one surface
 * over. The order matters as much as the membership: `sameSidekickTools` compares
 * by position against what `readSidekickToolsFromCaps` returned.
 */
export function parseSidekickTools(
  value: unknown,
  surface: SidekickSurface = SIDEKICK_DEFAULT_SURFACE,
): SidekickSurfaceTool[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const named = new Set(
    value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim().toLowerCase()),
  );
  return SIDEKICK_TOOLS_BY_SURFACE[surface].filter((tool) => named.has(tool));
}

/** `screen, files`, or `none` -- the ticked set as a log line names it. */
export function sidekickToolList(tools: readonly SidekickSurfaceTool[]): string {
  return tools.length > 0 ? tools.join(", ") : "none";
}

/** Do two tick sets say the same thing? Both are in the contract's order. */
export function sameSidekickTools(a: readonly SidekickSurfaceTool[], b: readonly SidekickSurfaceTool[]): boolean {
  return a.length === b.length && a.every((tool, index) => tool === b[index]);
}

export function sidekickModeLabel(mode: SidekickMode): string {
  return MODE_LABELS[mode];
}

/**
 * The mode a refusal names as the lowest one that can admit a verb.
 *
 * Built from the contract rather than written out per family, so the day
 * `ui.verify` moves between the seeing set and the acting set the sentence
 * moves with it. A verb no companion serves has no answer here, and the caller
 * falls back to its own.
 */
export function sidekickModeNeededFor(verbs: readonly string[]): Record<string, string> {
  const needed: Record<string, string> = {};
  for (const verb of verbs) {
    const mode = sidekickLowestModeForVerb(verb);
    if (mode) {
      needed[verb] = sidekickModeLabel(mode);
    }
  }
  return needed;
}

/**
 * What the connection page calls each tool.
 *
 * A refusal telling somebody to tick a box has to name the box they will see,
 * not the wire spelling: `act` is "Act on the screen" on the connection page.
 * An unknown name is passed through rather than guessed at, since a companion
 * newer than this gateway may tick something it has never heard of.
 */
const TOOL_LABELS: Record<SidekickTool, string> = {
  screen: "See the screen",
  act: "Act on the screen",
  shell: "Run commands",
  files: "Files",
};

/** The browser panel's three boxes, as the person sees them there. */
const BROWSER_TOOL_LABELS: Record<SidekickBrowserTool, string> = {
  page: "See the page",
  act: "Act on the page",
  tabs: "Open and close tabs",
};

export function sidekickToolLabel(tool: string, surface: SidekickSurface = SIDEKICK_DEFAULT_SURFACE): string {
  const named = tool.trim().toLowerCase();
  if (surface === "browser") {
    const known = SIDEKICK_TOOLS_BY_SURFACE.browser.find((candidate) => candidate === named);
    return known ? BROWSER_TOOL_LABELS[known] : tool.trim();
  }
  const known = SIDEKICK_TOOLS.find((candidate) => candidate === named);
  return known ? TOOL_LABELS[known] : tool.trim();
}

/**
 * Will this computer run a shell command, from its caps alone?
 *
 * Two answers admit it since the ruling of 2026-09-07: Full access, where
 * everything is on and there are no ticks to read, and Change things with Run
 * commands ticked. Silence is not a denial -- a companion that reports no mode
 * is older than the capability, and its own gate answers -- so the call goes
 * out and comes back refused in the computer's own words.
 */
export function sidekickCapsAdmitShell(caps: readonly string[] | undefined): boolean {
  const mode = readSidekickModeFromCaps(caps);
  if (mode === undefined) {
    return true;
  }
  if (mode === SIDEKICK_FULL_ACCESS) {
    return true;
  }
  if (!sidekickModeOffersTool(mode, "shell")) {
    return false;
  }
  return readSidekickToolsFromCaps(caps).includes("shell");
}

/**
 * The words the companion's own gate uses, so both refusals read the same.
 *
 * It names both routes to a shell, because either one is a remedy the person
 * can take: tick Run commands where they are, or move to Full access. Naming
 * only the second sends somebody who is already in Change things to a switch
 * they do not need.
 *
 * A Linux node has no ticks and no connection page, so it gets the sentence its
 * own service says instead (`sidekick-linux-wording.ts`). Any other platform,
 * or none declared, keeps the desktop words.
 */
export function sidekickModeRefusalMessage(computer: string, mode: SidekickMode, platform?: string): string {
  const needs = isSidekickLinuxPlatform(platform)
    ? SIDEKICK_LINUX_SHELL_NEEDS
    : "shell commands need Run commands ticked or Full access";
  return `Sidekick on ${computer} is in ${sidekickModeLabel(mode)}; ${needs}`;
}

/** One granted folder: the name the person gave it and what they granted on it. */
export type SidekickFileGrant = { name: string; access: SidekickFileAccess };

/** A folder name on one line, so a companion cannot break or forge the line it sits in. */
function grantName(value: string): string {
  return oneLine(value, 40);
}

/**
 * The folders a computer says it has granted, in the order its connection page
 * lists them.
 *
 * Advertised order is kept rather than sorted: it is the person's own list, and
 * it changes only when they change the grants, which changes every line reading
 * it anyway. A malformed cap is dropped rather than guessed at, because a grant
 * the gateway invented would have the model plan work on a folder nobody
 * opened, and learn otherwise only from a refusal.
 */
export function readSidekickFileGrantsFromCaps(caps: readonly string[] | undefined): SidekickFileGrant[] {
  if (!Array.isArray(caps)) {
    return [];
  }
  const grants: SidekickFileGrant[] = [];
  const seen = new Set<string>();
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(SIDEKICK_FILES_CAP_PREFIX)) {
      continue;
    }
    const rest = cap.slice(SIDEKICK_FILES_CAP_PREFIX.length);
    const split = rest.indexOf(":");
    if (split < 0) {
      continue;
    }
    const access = SIDEKICK_FILE_ACCESS.find((candidate) => candidate === rest.slice(0, split).trim().toLowerCase());
    const name = grantName(rest.slice(split + 1));
    if (!access || !name || seen.has(name)) {
      continue;
    }
    seen.add(name);
    grants.push({ name, access });
  }
  return grants;
}

/** `Documents rw, Projects r` -- the granted folders as one clause. */
export function sidekickFileGrantList(grants: readonly SidekickFileGrant[]): string {
  return grants.map((grant) => `${grant.name} ${grant.access}`).join(", ");
}

/**
 * Does this computer reach everything, and with what access?
 *
 * Full access advertises `sidekick.files.all:rw` and no folder token, so the
 * folder list is empty there and means "not limited" -- the opposite of what
 * the same empty list means under every other mode, where it means nothing was
 * granted. Undefined is the ordinary answer and says the grants are the reach.
 *
 * `rw` is the only value a companion sends today. `r` is read because the
 * access vocabulary has two members and a read-only whole machine is a
 * coherent thing for a later mode to advertise. Anything else is dropped, on
 * the same reasoning as a malformed grant: a reach the gateway invented has
 * the model plan work the computer will refuse.
 */
export function readSidekickAllFilesAccessFromCaps(
  caps: readonly string[] | undefined,
): SidekickFileAccess | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(SIDEKICK_FILES_ALL_CAP_PREFIX)) {
      continue;
    }
    const access = SIDEKICK_FILE_ACCESS.find(
      (candidate) => candidate === cap.slice(SIDEKICK_FILES_ALL_CAP_PREFIX.length).trim().toLowerCase(),
    );
    if (access) {
      return access;
    }
  }
  return undefined;
}

/** `everything rw` -- the whole-machine reach, where a folder list would go. */
export function sidekickAllFilesList(access: SidekickFileAccess): string {
  return `everything ${access}`;
}

/**
 * How far the file verbs reach on this computer, as the one clause a refusal
 * or a listing names: `everything rw`, else the granted folders, else "".
 *
 * One function rather than each caller reading the grants, because the empty
 * string is the right answer for a computer that granted nothing and the wrong
 * one for a computer that reaches everything, and a caller holding only the
 * grants cannot tell those apart.
 */
export function sidekickFileReachFromCaps(caps: readonly string[] | undefined): string {
  const all = readSidekickAllFilesAccessFromCaps(caps);
  return all ? sidekickAllFilesList(all) : sidekickFileGrantList(readSidekickFileGrantsFromCaps(caps));
}

/**
 * The tools a connection has ticked, in the contract's order.
 *
 * Contract order rather than the order the caps arrived, so a companion that
 * rebuilds its capability list cannot rewrite every session's cached prompt
 * prefix by sending the same ticks in a different sequence.
 */
export function readSidekickToolsFromCaps(caps: readonly string[] | undefined): SidekickSurfaceTool[] {
  if (!Array.isArray(caps)) {
    return [];
  }
  const ticked = new Set<string>();
  for (const cap of caps) {
    if (typeof cap === "string" && cap.startsWith(SIDEKICK_TOOL_CAP_PREFIX)) {
      ticked.add(cap.slice(SIDEKICK_TOOL_CAP_PREFIX.length).trim().toLowerCase());
    }
  }
  // Read against the ticks THIS surface has, taken from the same caps: a
  // browser offering `shell` and a desktop offering `page` are both dropped,
  // and a companion that reports no surface is a desktop, which is what every
  // Sidekick node has been until the browser existed.
  return SIDEKICK_TOOLS_BY_SURFACE[readSidekickSurfaceFromCaps(caps)].filter((tool) => ticked.has(tool));
}

/**
 * The mode a wire value means, `sidekick.mode:<mode>` and the `sidekick.mode.changed`
 * event alike.
 *
 * A companion from before the four-choice picker still sends `advanced`, and it
 * is read as `control` carrying the same ticks -- which is what Advanced access
 * always was. Drop the alias once the installed app is past this change.
 */
export function parseSidekickMode(value: unknown): SidekickMode | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  const legacy = (SIDEKICK_LEGACY_MODE_ALIASES as Record<string, SidekickMode>)[normalized];
  return legacy ?? SIDEKICK_MODES.find((candidate) => candidate === normalized);
}
