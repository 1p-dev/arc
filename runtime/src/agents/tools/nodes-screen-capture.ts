/**
 * The Easy Rider Observe verbs as the `nodes` tool sees them: `screen.capture`,
 * `screen.displays` and `windows.list`.
 *
 * The wire shapes belong to the companion, and which access mode admits each
 * verb belongs to `infra/rider-contract.ts`. This module is the reading of what
 * comes back, plus the words a refusal reaches the model in.
 *
 * Parsing is tolerant in one direction only, the way
 * `bash-tools.exec-node-shell-contract.ts` is: a missing field becomes an
 * absence the result text can state honestly, never a substituted default that
 * would have the tool claim a size, a scale or a target the computer never
 * sent.
 *
 * A capture is a picture of somebody's own screen, so two rules hold whatever
 * the model is. The text line always lands, because a model with no vision
 * otherwise gets an empty result and no idea where the picture went. And the
 * base64 never lands in the transcript: it is written to the managed temp dir
 * and reported as `MEDIA:<path>`, the platform's media-marker convention
 * (`media/parse.ts`).
 */

import * as path from "node:path";
import { resolveCliName } from "../../cli/cli-name.js";
import { writeBase64ToFile } from "../../cli/nodes-camera.js";
import { asNumber, asRecord, asString, resolveTempPathParts } from "../../cli/nodes-media-utils.js";
import { RIDER_VERBS_BY_MODE } from "../../infra/rider-contract.js";
import { riderToolLabel } from "../../infra/rider-mode.js";
import type { NodeListNode } from "../../shared/node-list-types.js";

/**
 * The three verbs come from the contract, not from a second spelling of them
 * here. `observeVerb` accepts only a name the contract's Observe list carries,
 * so a verb renamed or dropped there is a compile error in this file rather
 * than a `node command not allowed` on somebody's computer -- the failure this
 * whole contract exists to stop.
 */
type ObserveVerb = (typeof RIDER_VERBS_BY_MODE.observe)[number];
const observeVerb = <T extends ObserveVerb>(verb: T): T => verb;

export const SCREEN_CAPTURE_COMMAND = observeVerb("screen.capture");
export const SCREEN_DISPLAYS_COMMAND = observeVerb("screen.displays");
export const WINDOWS_LIST_COMMAND = observeVerb("windows.list");

/**
 * `screen.record` predates the Rider contract and phones serve it too, so it is
 * not one of `RIDER_VERBS_BY_MODE`. On a companion it sits at Control.
 */
export const SCREEN_RECORD_COMMAND = "screen.record";

/** The lowest access mode that admits each verb, in the tray's own words. */
export const RIDER_MODE_NEEDED: Record<string, string> = {
  [SCREEN_CAPTURE_COMMAND]: "Observe",
  [SCREEN_DISPLAYS_COMMAND]: "Observe",
  [WINDOWS_LIST_COMMAND]: "Observe",
  [SCREEN_RECORD_COMMAND]: "Control",
};

/** What a verb is called when telling somebody their computer does not do it. */
export const RIDER_CAPABILITY_LABEL: Record<string, string> = {
  [SCREEN_CAPTURE_COMMAND]: "screen capture",
  [SCREEN_DISPLAYS_COMMAND]: "screen capture",
  [WINDOWS_LIST_COMMAND]: "screen capture",
  [SCREEN_RECORD_COMMAND]: "screen recording",
};

export type ScreenCaptureTarget = {
  kind: string;
  id?: string;
  title?: string;
};

export type ScreenCaptureSize = {
  width: number;
  height: number;
};

export type ScreenCapturePayload = {
  format: string;
  base64: string;
  width: number;
  height: number;
  scale?: number;
  target?: ScreenCaptureTarget;
  capturedAtMs?: number;
  downscaledFrom?: ScreenCaptureSize;
};

export type RiderDisplay = {
  id: string;
  name?: string;
  scale?: number;
  primary?: boolean;
};

export type RiderWindow = {
  id: string;
  title?: string;
  process?: string;
  focused?: boolean;
};

/**
 * An id is a string on a display and a number on a window; both read as text.
 *
 * Exported because `nodes-control.ts` reads window ids out of the same
 * companion's payloads, and two spellings of "a window id may arrive as a
 * number" is how one of them ends up rendering `[object Object]`.
 */
export function asId(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  const numeric = asNumber(value);
  return numeric === undefined ? undefined : String(numeric);
}

function parseTarget(value: unknown): ScreenCaptureTarget | undefined {
  const obj = asRecord(value);
  const kind = asString(obj.kind)?.trim();
  const id = asId(obj.id);
  const title = asString(obj.title)?.trim();
  if (!kind && !id && !title) {
    return undefined;
  }
  return {
    kind: kind || "screen",
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
  };
}

function parseSize(value: unknown): ScreenCaptureSize | undefined {
  const obj = asRecord(value);
  const width = asNumber(obj.width);
  const height = asNumber(obj.height);
  return width !== undefined && height !== undefined ? { width, height } : undefined;
}

export function parseScreenCapturePayload(value: unknown): ScreenCapturePayload {
  const obj = asRecord(value);
  const format = asString(obj.format);
  const base64 = asString(obj.base64);
  const width = asNumber(obj.width);
  const height = asNumber(obj.height);
  if (!format || !base64 || width === undefined || height === undefined) {
    throw new Error("invalid screen.capture payload");
  }
  const scale = asNumber(obj.scale);
  const capturedAtMs = asNumber(obj.capturedAtMs);
  const target = parseTarget(obj.target);
  const downscaledFrom = parseSize(obj.downscaledFrom);
  return {
    format,
    base64,
    width,
    height,
    ...(scale === undefined ? {} : { scale }),
    ...(target ? { target } : {}),
    ...(capturedAtMs === undefined ? {} : { capturedAtMs }),
    ...(downscaledFrom ? { downscaledFrom } : {}),
  };
}

export function parseDisplaysPayload(value: unknown): RiderDisplay[] {
  const obj = asRecord(value);
  const rows = Array.isArray(obj.displays) ? obj.displays : [];
  const displays: RiderDisplay[] = [];
  for (const row of rows) {
    const entry = asRecord(row);
    const id = asId(entry.id);
    if (!id) {
      continue;
    }
    const name = asString(entry.name)?.trim();
    const scale = asNumber(entry.scale);
    displays.push({
      id,
      ...(name ? { name } : {}),
      ...(scale === undefined ? {} : { scale }),
      ...(typeof entry.primary === "boolean" ? { primary: entry.primary } : {}),
    });
  }
  return displays;
}

export function parseWindowsPayload(value: unknown): RiderWindow[] {
  const obj = asRecord(value);
  const rows = Array.isArray(obj.windows) ? obj.windows : [];
  const windows: RiderWindow[] = [];
  for (const row of rows) {
    const entry = asRecord(row);
    const id = asId(entry.id);
    if (!id) {
      continue;
    }
    const title = asString(entry.title)?.trim();
    const process = asString(entry.process)?.trim();
    windows.push({
      id,
      ...(title ? { title } : {}),
      ...(process ? { process } : {}),
      ...(typeof entry.focused === "boolean" ? { focused: entry.focused } : {}),
    });
  }
  return windows;
}

/**
 * Bounds are the field that turns a window list into a wall of numbers nothing
 * reads, so the compact view drops them and `verbose` hands back the rows the
 * computer actually sent, untouched.
 */
export function compactDisplays(payload: unknown, verbose?: boolean): unknown {
  if (verbose) {
    return payload;
  }
  return { displays: parseDisplaysPayload(payload) };
}

export function compactWindows(payload: unknown, verbose?: boolean): unknown {
  if (verbose) {
    return payload;
  }
  return { windows: parseWindowsPayload(payload) };
}

export function screenCaptureTempPath(opts: { ext: string; tmpDir?: string; id?: string }): string {
  const { tmpDir, id, ext } = resolveTempPathParts(opts);
  return path.join(tmpDir, `${resolveCliName()}-screen-capture-${id}${ext}`);
}

export async function writeScreenCapturePayloadToFile(filePath: string, base64: string) {
  return await writeBase64ToFile(filePath, base64);
}

/** The one line that says what was captured, for a model that cannot see it. */
export function describeScreenCapture(payload: ScreenCapturePayload): string {
  const target = payload.target;
  const targetText = target
    ? [target.kind, target.id, target.title ? `"${target.title}"` : ""].filter(Boolean).join(" ")
    : "screen";
  const parts = [`Captured ${targetText} at ${payload.width}x${payload.height}`];
  if (payload.scale !== undefined) {
    parts.push(`scale ${payload.scale}`);
  }
  if (payload.downscaledFrom) {
    parts.push(`downscaled from ${payload.downscaledFrom.width}x${payload.downscaledFrom.height}`);
  }
  return `${parts.join(", ")}.`;
}

/**
 * A refusal the model must be able to act on rather than retry.
 *
 * The companion answers a failed Observe verb with a `RIDER_*` code, and each
 * one has a different next move: a mode the owner has to raise, a tool they
 * have not ticked, a target that has gone, a driver permission only the owner
 * can grant, or a capture that genuinely failed and is worth one more attempt.
 * Collapsing them into "screen capture failed" is how an agent ends up retrying
 * something that will never work.
 *
 * `RIDER_TOOL_NOT_GRANTED` lives here rather than in one family's own reading
 * because every family can meet it: in Advanced access the person ticks the
 * tools one at a time, so a screenshot, a click and a file read are each
 * refused by an unticked box, and all three need the same sentence.
 */
export function riderScreenFailureText(params: {
  code?: string;
  message?: string;
  mode?: string;
  needs?: string;
  /** The tool the companion named, in the contract's spelling. */
  tool?: string;
}): string | null {
  const code = params.code?.trim();
  if (!code?.startsWith("RIDER_")) {
    return null;
  }
  const said = params.message?.trim();
  const detail = said ? ` (${said})` : "";
  switch (code) {
    case "RIDER_MODE_REFUSED":
      return `the user's Easy Rider is in ${params.mode ?? "a lower mode"}; this needs ${params.needs ?? "Observe"} or higher; ask the user to raise it, do not retry`;
    case "RIDER_TOOL_NOT_GRANTED": {
      // The mode is already the right one: the box beside this tool is not
      // ticked. Sending the owner to the mode picker instead is a loop.
      const label = params.tool?.trim() ? riderToolLabel(params.tool) : "";
      return label
        ? `Easy Rider on this computer does not have ${label} ticked; ask the user to tick ${label} on the connection page, do not retry`
        : `Easy Rider on this computer does not have this tool ticked${detail}; ask the user to tick it on the connection page, do not retry`;
    }
    case "RIDER_TARGET_NOT_FOUND":
      return `that display or window is not there any more${detail}; list displays or windows again and pick from what comes back`;
    case "RIDER_DRIVER_UNAVAILABLE":
      return `the computer cannot capture its screen${detail}; on macOS the owner grants Screen Recording in System Settings > Privacy & Security and restarts Easy Rider; do not retry until they say they have`;
    case "RIDER_CAPTURE_FAILED":
      return `the capture failed on the computer${detail}; one retry is reasonable, then tell the user rather than trying again`;
    default:
      return said || code;
  }
}

/**
 * The structured half of a refusal document: `{code, message, details}`.
 *
 * The wire contract puts what a sentence has to name -- the tool, the root, the
 * granted roots -- in `details` and leaves `message` as prose
 * (`planning/easy-rider/PLAN.md` section 6, settled 2026-09-07). Reading the
 * prose for those facts is how a refusal ends up saying `Projects is read-only
 * is read-only`.
 */
export function riderRefusalDetails(error: Record<string, unknown>): Record<string, unknown> {
  return asRecord(error.details);
}

/** The tool an unticked-box refusal names, in the contract's spelling. */
export function riderRefusalTool(error: Record<string, unknown>): string | undefined {
  return asString(riderRefusalDetails(error).tool)?.trim() || undefined;
}

/**
 * A `RIDER_*` refusal reaches the tool two ways: inside the payload, the way
 * `shell.run` reports one, or as a thrown gateway error carrying the code in
 * its message. Both are the same refusal and must read the same.
 */
export function riderPayloadFailure(payload: unknown, mode?: string, needs?: string): string | null {
  const obj = asRecord(payload);
  if (obj.ok === true) {
    return null;
  }
  const error = asRecord(obj.error);
  const code = asString(error.code);
  if (!code) {
    return null;
  }
  return riderScreenFailureText({ code, message: asString(error.message), mode, needs, tool: riderRefusalTool(error) });
}

export function riderMessageFailure(message: string, mode?: string, needs?: string): string | null {
  const match = message.match(/RIDER_[A-Z_]+/);
  if (!match) {
    return null;
  }
  return riderScreenFailureText({ code: match[0], mode, needs });
}

/**
 * A computer that never advertised the verb is a different answer from one that
 * refused it: no mode change will help, and the model should say so rather than
 * asking the owner to move a switch that is not the problem.
 *
 * A node that declared nothing at all -- the `node.pair.list` fallback carries
 * no command list -- is not judged here. Silence is not a denial, so the call
 * goes out and the computer's own refusal is the honest answer.
 */
export function undeclaredCommandMessage(node: NodeListNode, command: string, label?: string): string | null {
  const declared = Array.isArray(node.commands) ? node.commands : [];
  if (declared.length === 0 || declared.includes(command)) {
    return null;
  }
  const shown = label ?? RIDER_CAPABILITY_LABEL[command] ?? command;
  return `this computer does not offer ${shown}; it may be an older Easy Rider or a headless node`;
}

/**
 * Which computer an Observe verb goes to when the caller named none.
 *
 * One attached computer is the ordinary case and naming it every time is noise.
 * Two is the case that must never be guessed: a screenshot of the wrong
 * person's desktop cannot be taken back, so the call refuses and lists them,
 * the way `exec host=node` does.
 */
export function pickRiderComputer(nodes: readonly NodeListNode[], command: string): NodeListNode {
  const candidates = nodes.filter(
    (node) => node.connected !== false && Array.isArray(node.commands) && node.commands.includes(command),
  );
  if (candidates.length === 0) {
    throw new Error(`no connected computer serves ${command}; ask the user to connect Easy Rider and set a mode`);
  }
  if (candidates.length > 1) {
    const names = candidates.map((node) => node.displayName?.trim() || node.nodeId).join(", ");
    throw new Error(`${candidates.length} computers can run ${command} (${names}); pass node to say which`);
  }
  return candidates[0];
}

/**
 * A window is named by its id or by part of its title, because the id is a
 * number nobody has in front of them and the title is what the user just said.
 * An ambiguous title is answered with the candidates, never with a guess.
 */
export function resolveWindowId(windows: readonly RiderWindow[], query: string): string {
  const wanted = query.trim();
  const byId = windows.find((window) => window.id === wanted);
  if (byId) {
    return byId.id;
  }
  const lower = wanted.toLowerCase();
  const matches = windows.filter((window) => (window.title ?? "").toLowerCase().includes(lower));
  if (matches.length === 1) {
    return matches[0].id;
  }
  if (matches.length === 0) {
    const open = windows.map((window) => window.title || window.id).join(", ");
    throw new Error(`no open window matches "${wanted}"${open ? `; open windows: ${open}` : ""}`);
  }
  const names = matches.map((window) => `${window.id} ${window.title ?? ""}`.trim()).join("; ");
  throw new Error(`"${wanted}" matches ${matches.length} windows (${names}); pass the window id`);
}
