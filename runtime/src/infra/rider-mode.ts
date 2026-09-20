/**
 * An Easy Rider computer's access mode, as it reaches the gateway.
 *
 * The connect frame is closed to extra fields (`ConnectParamsSchema`,
 * `additionalProperties: false`) and there is no node metadata method, so the
 * companion reports its mode as a capability alongside `vault.substitute`:
 * `rider.mode:full-access`. That makes the mode a fact `node.list` already
 * carries, with no new wire shape, and `rider.mode.changed` keeps it current
 * while the node stays connected.
 *
 * The mode read here is never a boundary. The local gate on the computer is,
 * and it refuses with `RIDER_MODE_REFUSED` whatever this says; knowing the mode
 * only lets the gateway refuse in the same words without a round trip, and lets
 * the agent see what a computer will accept before it tries.
 *
 * The vocabulary itself -- the modes, the tools and the capability prefixes --
 * belongs to `rider-contract.ts`, which the companion's own copy is pinned
 * against. This file is the reading of it.
 */

import {
  RIDER_FILE_ACCESS,
  RIDER_FILES_ALL_CAP_PREFIX,
  RIDER_FILES_CAP_PREFIX,
  RIDER_LEGACY_MODE_ALIASES,
  RIDER_MODE_CAP_PREFIX,
  RIDER_MODES,
  RIDER_TOOL_CAP_PREFIX,
  RIDER_TOOLS,
  RIDER_DEFAULT_SURFACE,
  RIDER_TOOLS_BY_SURFACE,
  readRiderSurfaceFromCaps,
  riderLowestModeForVerb,
  riderModeOffersTool,
  type RiderFileAccess,
  type RiderBrowserTool,
  type RiderMode,
  type RiderSurface,
  type RiderSurfaceTool,
  type RiderTool,
} from "./rider-contract.js";

export {
  RIDER_MODE_CAP_PREFIX,
  RIDER_MODES,
  type RiderFileAccess,
  type RiderMode,
  type RiderSurface,
  type RiderSurfaceTool,
  type RiderTool,
};

export const RIDER_FULL_ACCESS: RiderMode = "full-access";

/**
 * What the connection page calls each mode (operator ruling 2026-09-07).
 *
 * These are the words the person chose from, so a refusal, a standing line and
 * a mode-change notice all name the control they will look for. "Change things"
 * rather than "Control": the wire spelling stayed `control` because both sides
 * were already built to it, and only the label moved.
 */
const MODE_LABELS: Record<RiderMode, string> = {
  off: "Off",
  observe: "Observe only",
  control: "Change things",
  "full-access": "Full access",
};

/** The mode a node declares, or undefined when it declares none. */
export function readRiderModeFromCaps(caps: readonly string[] | undefined): RiderMode | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(RIDER_MODE_CAP_PREFIX)) {
      continue;
    }
    const mode = parseRiderMode(cap.slice(RIDER_MODE_CAP_PREFIX.length));
    if (mode) {
      return mode;
    }
  }
  return undefined;
}

/** Replace whatever mode a capability list carries with this one. */
export function withRiderModeCap(caps: readonly string[] | undefined, mode: RiderMode): string[] {
  const rest = (caps ?? []).filter((cap) => typeof cap === "string" && !cap.startsWith(RIDER_MODE_CAP_PREFIX));
  return [...rest, `${RIDER_MODE_CAP_PREFIX}${mode}`];
}

/**
 * Replace a capability list's whole access statement: the mode, and the ticks
 * under it.
 *
 * `rider.mode.changed` is the only thing that keeps the registry's copy true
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
 * Written in the contract's order, like `readRiderToolsFromCaps` reads them, so
 * a registry entry cannot come to hold the same ticks in two orders. Every
 * other capability is kept: the shell name and the folder grants are separate
 * facts and this event carries neither.
 */
export function withRiderAccessCaps(
  caps: readonly string[] | undefined,
  mode: RiderMode,
  tools?: readonly RiderSurfaceTool[],
): string[] {
  const withMode = withRiderModeCap(caps, mode);
  if (!tools) {
    return withMode;
  }
  const rest = withMode.filter((cap) => !cap.startsWith(RIDER_TOOL_CAP_PREFIX));
  // The surface decides which ticks exist, so a tick this connection's surface
  // does not have is dropped here as well as when caps are read: a browser
  // cannot come to carry `rider.tool:shell` by way of a mode-change event.
  const ticked = RIDER_TOOLS_BY_SURFACE[readRiderSurfaceFromCaps(caps)].filter((tool) => tools.includes(tool));
  return [...rest, ...ticked.map((tool) => `${RIDER_TOOL_CAP_PREFIX}${tool}`)];
}

/**
 * The ticked tools a `rider.mode.changed` payload reports, or undefined when it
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
 * over. The order matters as much as the membership: `sameRiderTools` compares
 * by position against what `readRiderToolsFromCaps` returned.
 */
export function parseRiderTools(
  value: unknown,
  surface: RiderSurface = RIDER_DEFAULT_SURFACE,
): RiderSurfaceTool[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const named = new Set(
    value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim().toLowerCase()),
  );
  return RIDER_TOOLS_BY_SURFACE[surface].filter((tool) => named.has(tool));
}

/** `screen, files`, or `none` -- the ticked set as a log line names it. */
export function riderToolList(tools: readonly RiderSurfaceTool[]): string {
  return tools.length > 0 ? tools.join(", ") : "none";
}

/** Do two tick sets say the same thing? Both are in the contract's order. */
export function sameRiderTools(a: readonly RiderSurfaceTool[], b: readonly RiderSurfaceTool[]): boolean {
  return a.length === b.length && a.every((tool, index) => tool === b[index]);
}

export function riderModeLabel(mode: RiderMode): string {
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
export function riderModeNeededFor(verbs: readonly string[]): Record<string, string> {
  const needed: Record<string, string> = {};
  for (const verb of verbs) {
    const mode = riderLowestModeForVerb(verb);
    if (mode) {
      needed[verb] = riderModeLabel(mode);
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
const TOOL_LABELS: Record<RiderTool, string> = {
  screen: "See the screen",
  act: "Act on the screen",
  shell: "Run commands",
  files: "Files",
};

/** The browser panel's three boxes, as the person sees them there. */
const BROWSER_TOOL_LABELS: Record<RiderBrowserTool, string> = {
  page: "See the page",
  act: "Act on the page",
  tabs: "Open and close tabs",
};

export function riderToolLabel(tool: string, surface: RiderSurface = RIDER_DEFAULT_SURFACE): string {
  const named = tool.trim().toLowerCase();
  if (surface === "browser") {
    const known = RIDER_TOOLS_BY_SURFACE.browser.find((candidate) => candidate === named);
    return known ? BROWSER_TOOL_LABELS[known] : tool.trim();
  }
  const known = RIDER_TOOLS.find((candidate) => candidate === named);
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
export function riderCapsAdmitShell(caps: readonly string[] | undefined): boolean {
  const mode = readRiderModeFromCaps(caps);
  if (mode === undefined) {
    return true;
  }
  if (mode === RIDER_FULL_ACCESS) {
    return true;
  }
  if (!riderModeOffersTool(mode, "shell")) {
    return false;
  }
  return readRiderToolsFromCaps(caps).includes("shell");
}

/**
 * The words the companion's own gate uses, so both refusals read the same.
 *
 * It names both routes to a shell, because either one is a remedy the person
 * can take: tick Run commands where they are, or move to Full access. Naming
 * only the second sends somebody who is already in Change things to a switch
 * they do not need.
 */
export function riderModeRefusalMessage(computer: string, mode: RiderMode): string {
  return `Easy Rider on ${computer} is in ${riderModeLabel(mode)}; shell commands need Run commands ticked or Full access`;
}

/** One granted folder: the name the person gave it and what they granted on it. */
export type RiderFileGrant = { name: string; access: RiderFileAccess };

/** A folder name on one line, so a companion cannot break the line it sits in. */
function grantName(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > 40 ? collapsed.slice(0, 40).trimEnd() : collapsed;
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
export function readRiderFileGrantsFromCaps(caps: readonly string[] | undefined): RiderFileGrant[] {
  if (!Array.isArray(caps)) {
    return [];
  }
  const grants: RiderFileGrant[] = [];
  const seen = new Set<string>();
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(RIDER_FILES_CAP_PREFIX)) {
      continue;
    }
    const rest = cap.slice(RIDER_FILES_CAP_PREFIX.length);
    const split = rest.indexOf(":");
    if (split < 0) {
      continue;
    }
    const access = RIDER_FILE_ACCESS.find((candidate) => candidate === rest.slice(0, split).trim().toLowerCase());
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
export function riderFileGrantList(grants: readonly RiderFileGrant[]): string {
  return grants.map((grant) => `${grant.name} ${grant.access}`).join(", ");
}

/**
 * Does this computer reach everything, and with what access?
 *
 * Full access advertises `rider.files.all:rw` and no folder token, so the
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
export function readRiderAllFilesAccessFromCaps(caps: readonly string[] | undefined): RiderFileAccess | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(RIDER_FILES_ALL_CAP_PREFIX)) {
      continue;
    }
    const access = RIDER_FILE_ACCESS.find(
      (candidate) => candidate === cap.slice(RIDER_FILES_ALL_CAP_PREFIX.length).trim().toLowerCase(),
    );
    if (access) {
      return access;
    }
  }
  return undefined;
}

/** `everything rw` -- the whole-machine reach, where a folder list would go. */
export function riderAllFilesList(access: RiderFileAccess): string {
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
export function riderFileReachFromCaps(caps: readonly string[] | undefined): string {
  const all = readRiderAllFilesAccessFromCaps(caps);
  return all ? riderAllFilesList(all) : riderFileGrantList(readRiderFileGrantsFromCaps(caps));
}

/**
 * The tools a connection has ticked, in the contract's order.
 *
 * Contract order rather than the order the caps arrived, so a companion that
 * rebuilds its capability list cannot rewrite every session's cached prompt
 * prefix by sending the same ticks in a different sequence.
 */
export function readRiderToolsFromCaps(caps: readonly string[] | undefined): RiderSurfaceTool[] {
  if (!Array.isArray(caps)) {
    return [];
  }
  const ticked = new Set<string>();
  for (const cap of caps) {
    if (typeof cap === "string" && cap.startsWith(RIDER_TOOL_CAP_PREFIX)) {
      ticked.add(cap.slice(RIDER_TOOL_CAP_PREFIX.length).trim().toLowerCase());
    }
  }
  // Read against the ticks THIS surface has, taken from the same caps: a
  // browser offering `shell` and a desktop offering `page` are both dropped,
  // and a companion that reports no surface is a desktop, which is what every
  // Rider node has been until the browser existed.
  return RIDER_TOOLS_BY_SURFACE[readRiderSurfaceFromCaps(caps)].filter((tool) => ticked.has(tool));
}

/**
 * The mode a wire value means, `rider.mode:<mode>` and the `rider.mode.changed`
 * event alike.
 *
 * A companion from before the four-choice picker still sends `advanced`, and it
 * is read as `control` carrying the same ticks -- which is what Advanced access
 * always was. Drop the alias once the installed app is past this change.
 */
export function parseRiderMode(value: unknown): RiderMode | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  const legacy = (RIDER_LEGACY_MODE_ALIASES as Record<string, RiderMode>)[normalized];
  return legacy ?? RIDER_MODES.find((candidate) => candidate === normalized);
}
