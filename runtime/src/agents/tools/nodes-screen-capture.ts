/**
 * Three of the Sidekick seeing verbs as the `nodes` tool sees them:
 * `screen.capture`, `screen.displays` and `windows.list`.
 *
 * The other two, `ui.snapshot` and `ui.verify`, read the screen through the
 * accessibility tree and live in `nodes-control.ts` beside the input verbs they
 * feed. They are the same tool -- See the screen -- and the same mode admits
 * all five; only the parsing is different.
 *
 * The wire shapes belong to the companion, and which access mode admits each
 * verb belongs to `infra/sidekick-contract.ts`. This module is the reading of what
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
import {
  LEGACY_SIDEKICK_DRIVER_NAME,
  LEGACY_SIDEKICK_ERROR_CODE_PREFIXES,
  normalizeLegacySidekickErrorCode,
} from "../../canon/legacy-names.js";
import { resolveCliName } from "../../cli/cli-name.js";
import { writeBase64ToFile } from "../../cli/nodes-camera.js";
import { asNumber, asRecord, asString, resolveTempPathParts } from "../../cli/nodes-media-utils.js";
import { SIDEKICK_VERBS, SIDEKICK_VERBS_BY_TOOL } from "../../infra/sidekick-contract.js";
import {
  isSidekickLinuxPlatform,
  SIDEKICK_LINUX_ACCESS_CHOICE,
  sidekickLinuxModeRefusedText,
  sidekickLinuxToolNotGrantedText,
} from "../../infra/sidekick-linux-wording.js";
import {
  SIDEKICK_MODES,
  sidekickModeLabel,
  sidekickModeNeededFor,
  sidekickToolLabel,
} from "../../infra/sidekick-mode.js";
import type { NodeListNode } from "../../shared/node-list-types.js";

/**
 * The verbs come from the contract, not from a second spelling of them here.
 * `screenVerb` accepts only a name the contract's See the screen list carries,
 * so a verb renamed or dropped there is a compile error in this file rather
 * than a `node command not allowed` on somebody's computer -- the failure this
 * whole contract exists to stop.
 */
type ScreenVerb = (typeof SIDEKICK_VERBS_BY_TOOL.screen)[number];
const screenVerb = <T extends ScreenVerb>(verb: T): T => verb;

export const SCREEN_CAPTURE_COMMAND = screenVerb("screen.capture");
export const SCREEN_DISPLAYS_COMMAND = screenVerb("screen.displays");
export const WINDOWS_LIST_COMMAND = screenVerb("windows.list");

/**
 * `screen.record` predates the Sidekick contract and phones serve it too, so it is
 * not one of `SIDEKICK_VERBS_BY_TOOL`. On a companion it takes a recording of
 * somebody's screen over time rather than one frame of it, so it sits at Change
 * things rather than with the seeing verbs.
 */
export const SCREEN_RECORD_COMMAND = "screen.record";

/**
 * The lowest access mode that admits each verb, in the connection page's own
 * words. Derived from the contract, so the day a verb moves between the seeing
 * set and the acting set the refusal moves with it.
 */
export const SIDEKICK_MODE_NEEDED: Record<string, string> = {
  ...sidekickModeNeededFor([SCREEN_CAPTURE_COMMAND, SCREEN_DISPLAYS_COMMAND, WINDOWS_LIST_COMMAND]),
  [SCREEN_RECORD_COMMAND]: sidekickModeLabel("control"),
};

/** What a verb is called when telling somebody their computer does not do it. */
export const SIDEKICK_CAPABILITY_LABEL: Record<string, string> = {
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

/** A rectangle in the target's own pixels, from its top-left. */
export type ScreenCaptureRegion = { x: number; y: number; width: number; height: number };

export type ScreenCapturePayload = {
  format: string;
  base64: string;
  width: number;
  height: number;
  scale?: number;
  target?: ScreenCaptureTarget;
  capturedAtMs?: number;
  downscaledFrom?: ScreenCaptureSize;
  // The geometry a Sidekick advertising `sidekick.capture:shape` adds (1.1.1); absent from an older one.
  captureId?: string;
  quality?: number;
  bytes?: number;
  region?: ScreenCaptureRegion;
  targetSize?: ScreenCaptureSize;
  pixelScale?: { x: number; y: number };
  tookMs?: number;
  note?: string;
};

export type SidekickDisplay = {
  id: string;
  name?: string;
  scale?: number;
  primary?: boolean;
};

export type SidekickWindow = {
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

function parseRegion(value: unknown): ScreenCaptureRegion | undefined {
  const obj = asRecord(value);
  const x = asNumber(obj.x);
  const y = asNumber(obj.y);
  const size = parseSize(value);
  return x !== undefined && y !== undefined && size ? { x, y, ...size } : undefined;
}

function parsePixelScale(value: unknown): { x: number; y: number } | undefined {
  const obj = asRecord(value);
  const x = asNumber(obj.x);
  const y = asNumber(obj.y);
  return x !== undefined && y !== undefined && x > 0 && y > 0 ? { x, y } : undefined;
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
  const captureId = asString(obj.captureId)?.trim();
  const quality = asNumber(obj.quality);
  const bytes = asNumber(obj.bytes);
  const region = parseRegion(obj.region);
  const targetSize = parseSize(obj.targetSize);
  const pixelScale = parsePixelScale(obj.pixelScale);
  const tookMs = asNumber(obj.tookMs);
  const note = asString(obj.note)?.trim();
  return {
    format,
    base64,
    width,
    height,
    ...(scale === undefined ? {} : { scale }),
    ...(target ? { target } : {}),
    ...(capturedAtMs === undefined ? {} : { capturedAtMs }),
    ...(downscaledFrom ? { downscaledFrom } : {}),
    ...(captureId ? { captureId } : {}),
    ...(quality === undefined ? {} : { quality }),
    ...(bytes === undefined ? {} : { bytes }),
    ...(region ? { region } : {}),
    ...(targetSize ? { targetSize } : {}),
    ...(pixelScale ? { pixelScale } : {}),
    ...(tookMs === undefined ? {} : { tookMs }),
    ...(note ? { note } : {}),
  };
}

export function parseDisplaysPayload(value: unknown): SidekickDisplay[] {
  const obj = asRecord(value);
  const rows = Array.isArray(obj.displays) ? obj.displays : [];
  const displays: SidekickDisplay[] = [];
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

export function parseWindowsPayload(value: unknown): SidekickWindow[] {
  const obj = asRecord(value);
  const rows = Array.isArray(obj.windows) ? obj.windows : [];
  const windows: SidekickWindow[] = [];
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
  if (payload.format.toLowerCase() === "jpeg" || payload.format.toLowerCase() === "jpg") {
    parts.push(payload.quality === undefined ? "JPEG" : `JPEG ${payload.quality}`);
  }
  if (payload.bytes !== undefined) {
    parts.push(`${Math.max(1, Math.round(payload.bytes / 1024))} KB`);
  }
  if (payload.scale !== undefined) {
    parts.push(`scale ${payload.scale}`);
  }
  if (payload.downscaledFrom) {
    parts.push(`downscaled from ${payload.downscaledFrom.width}x${payload.downscaledFrom.height}`);
  }
  return `${parts.join(", ")}.`;
}

/**
 * The two shapes of `SIDEKICK_DRIVER_UNAVAILABLE` that mean the computer's build
 * has no driver in it at all, in the driver bridge's own words.
 *
 * `crates/driver/src/lib.rs`, `platform_driver()`, builds a null driver with
 * one of two reasons and every verb then answers with it: `no
 * sidekick-driver beside <the running executable>` when the helper is not
 * installed next to the app, and `Sidekick has no desktop driver on <os>`
 * when the platform has none. Neither is a permission, and that distinction is
 * the whole point of reading the reason: on 2026-09-11 a Mac release shipped
 * with no helper in the bundle, every capture answered
 * SIDEKICK_DRIVER_UNAVAILABLE, and the sentence here sent the owner to Screen
 * Recording for a day (engram, 2026-09-12). The remaining reasons -- a helper
 * that would not start, stopped listening or exited -- are faults rather than
 * absences, and get the other sentence.
 *
 * An Easy Rider build, still installed while Sidekick waits for its signing
 * keys, names its helper by the old name (`LEGACY_SIDEKICK_DRIVER_NAME`), and
 * on Windows either build names the `.exe`.
 */
const NO_DESKTOP_DRIVER = new RegExp(
  `no (?:sidekick-driver|${escapeRegExp(LEGACY_SIDEKICK_DRIVER_NAME)})(?:\\.exe)? beside|has no desktop driver on`,
  "i",
);

function noDesktopDriver(reason: string | undefined): boolean {
  return NO_DESKTOP_DRIVER.test(reason ?? "");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A Sidekick refusal code, trimmed, in this build's spelling, or undefined for
 * anything that is not one. An Easy Rider build answers the same refusals under
 * its old prefix (`LEGACY_SIDEKICK_ERROR_CODE_PREFIXES`), and each reads as the
 * `SIDEKICK_*` code it now is.
 */
export function sidekickRefusalCode(code: string | undefined): string | undefined {
  const normalized = normalizeLegacySidekickErrorCode(code?.trim() ?? "");
  return normalized.startsWith("SIDEKICK_") ? normalized : undefined;
}

/**
 * The first Sidekick refusal code inside a message, in either spelling. A
 * thrown gateway error carries the node's code in its text (`<code>: <message>`).
 * An Easy Rider build's old prefix is matched only at the start of a word, so a
 * longer name that merely ends in it is not read as one.
 */
const SIDEKICK_CODE_IN_MESSAGE = new RegExp(
  [
    "SIDEKICK_[A-Z_]+",
    ...Object.keys(LEGACY_SIDEKICK_ERROR_CODE_PREFIXES).map((prefix) => `\\b${escapeRegExp(prefix)}[A-Z_]+`),
  ].join("|"),
);

export function sidekickCodeInMessage(message: string): RegExpMatchArray | null {
  return message.match(SIDEKICK_CODE_IN_MESSAGE);
}

/**
 * A `SIDEKICK_CAPTURE_FAILED` that is the operating system saying no, rather than
 * a capture that went wrong.
 *
 * This is the case the Screen Recording sentence was always for, and the
 * driver reports it under this code rather than a distinct one:
 * `crates/driver-cua/src/mac/displays.rs` captures through ScreenCaptureKit
 * and `SCShareableContent::get` is where a missing grant arrives, which its
 * own comment calls the honest place for it, so the refusal reads
 * `SCShareableContent::get: <what the framework said>`. Matching the API name
 * rather than guessing at prose keeps this tied to something that is actually
 * written down; a second spelling can be added when a driver reports one.
 */
function screenRecordingRefused(reason: string | undefined): boolean {
  return /SCShareableContent/i.test(reason ?? "");
}

/**
 * A refusal the model must be able to act on rather than retry.
 *
 * The companion answers a failed seeing verb with a `SIDEKICK_*` code, and each
 * one has a different next move: a mode the owner has to raise, a tool they
 * have not ticked, a target that has gone, a driver permission only the owner
 * can grant, or a capture that genuinely failed and is worth one more attempt.
 * Collapsing them into "screen capture failed" is how an agent ends up retrying
 * something that will never work.
 *
 * `SIDEKICK_TOOL_NOT_GRANTED` lives here rather than in one family's own reading
 * because every family can meet it: the person ticks the tools one at a time
 * under whichever mode they chose, so a screenshot, a click and a file read are
 * each refused by an unticked box, and all three need the same sentence.
 * `SIDEKICK_PERMISSION_REQUIRED` is shared the same way and for the same reason:
 * the element verbs raise it today, the acting verbs reach it through
 * `sidekickControlFailureText`'s fall-through, and a permission the operating
 * system is withholding reads identically whichever verb met it.
 */
export function sidekickScreenFailureText(params: {
  code?: string;
  message?: string;
  mode?: string;
  needs?: string;
  /** The tool the companion named, in the contract's spelling. */
  tool?: string;
  /** The node's declared platform: a Linux node has no ticks and no connection page. */
  platform?: string;
}): string | null {
  const code = sidekickRefusalCode(params.code);
  if (!code) {
    return null;
  }
  const said = params.message?.trim();
  const detail = said ? ` (${said})` : "";
  switch (code) {
    case "SIDEKICK_MODE_REFUSED": {
      const needs = params.needs ?? sidekickModeLabel("observe");
      if (isSidekickLinuxPlatform(params.platform)) {
        const needed = SIDEKICK_MODES.find((mode) => sidekickModeLabel(mode) === needs);
        return sidekickLinuxModeRefusedText({
          mode: params.mode ?? "a lower mode",
          needs,
          ...(needed ? { choice: SIDEKICK_LINUX_ACCESS_CHOICE[needed] } : {}),
        });
      }
      return `the user's Sidekick is in ${params.mode ?? "a lower mode"}; this needs ${needs} or higher; ask the user to raise it, do not retry`;
    }
    case "SIDEKICK_TOOL_NOT_GRANTED": {
      if (isSidekickLinuxPlatform(params.platform)) {
        return sidekickLinuxToolNotGrantedText({ tool: params.tool, detail });
      }
      // The mode is already the right one: the box beside this tool is not
      // ticked. Sending the owner to the mode picker instead is a loop.
      const label = params.tool?.trim() ? sidekickToolLabel(params.tool) : "";
      return label
        ? `Sidekick on this computer does not have ${label} ticked; ask the user to tick ${label} on the connection page, do not retry`
        : `Sidekick on this computer does not have this tool ticked${detail}; ask the user to tick it on the connection page, do not retry`;
    }
    case "SIDEKICK_TARGET_NOT_FOUND":
      return `that display or window is not there any more${detail}; list displays or windows again and pick from what comes back`;
    case "SIDEKICK_DRIVER_UNAVAILABLE":
      return noDesktopDriver(said)
        ? `that computer's Sidekick build has no desktop driver in it${detail}, so it cannot see a screen at all; this is an installation problem and not a permission, and no setting the user changes will help. Tell them to reinstall Sidekick from a build that carries the driver helper, and do not retry`
        : `the computer's desktop driver is not answering${detail}; it is not a permission, so nothing the user grants will help; tell them rather than retrying`;
    case "SIDEKICK_PERMISSION_REQUIRED":
      // The companion's own sentence, whole. It is the only thing that knows
      // which permission is missing and where the person grants it -- on a Mac
      // without Accessibility the element verbs used to just come back empty,
      // so the driver now asks the operating system and says so in the words
      // of that operating system's own settings (Sidekick 0b070fe). Rewording it
      // here could only make it less exact, and a gateway that has never heard
      // of the code already passes it through unchanged.
      return said
        ? `${said}; do not retry until the user says they have granted it`
        : `Sidekick needs a permission on that computer's operating system that it has not been granted, and it did not say which; ask the user to check Sidekick's permissions in their system settings, and do not retry until they say they have granted it`;
    case "SIDEKICK_CAPTURE_FAILED":
      return screenRecordingRefused(said)
        ? `the computer's operating system refused the capture${detail}; on macOS the owner grants Screen Recording to Sidekick in System Settings > Privacy & Security and restarts it; do not retry until they say they have`
        : `the capture failed on the computer${detail}; one retry is reasonable, then tell the user rather than trying again`;
    default:
      return said || code;
  }
}

/**
 * The structured half of a refusal document: `{code, message, details}`.
 *
 * The wire contract puts what a sentence has to name -- the tool, the root, the
 * granted roots -- in `details` and leaves `message` as prose
 * (`private-repo/1p/plans/sidekick/PLAN.md` section 6, settled 2026-09-07). Reading the
 * prose for those facts is how a refusal ends up saying `Projects is read-only
 * is read-only`.
 */
export function sidekickRefusalDetails(error: Record<string, unknown>): Record<string, unknown> {
  return asRecord(error.details);
}

/** The tool an unticked-box refusal names, in the contract's spelling. */
export function sidekickRefusalTool(error: Record<string, unknown>): string | undefined {
  return asString(sidekickRefusalDetails(error).tool)?.trim() || undefined;
}

/**
 * A `SIDEKICK_*` refusal reaches the tool two ways: inside the payload, the way
 * `shell.run` reports one, or as a thrown gateway error carrying the code in
 * its message. Both are the same refusal and must read the same.
 */
export function sidekickPayloadFailure(
  payload: unknown,
  mode?: string,
  needs?: string,
  platform?: string,
): string | null {
  const obj = asRecord(payload);
  if (obj.ok === true) {
    return null;
  }
  const error = asRecord(obj.error);
  const code = asString(error.code);
  if (!code) {
    return null;
  }
  return sidekickScreenFailureText({
    code,
    message: asString(error.message),
    mode,
    needs,
    tool: sidekickRefusalTool(error),
    ...(platform === undefined ? {} : { platform }),
  });
}

/**
 * The computer's own reason, out of the sentence a thrown gateway error
 * carries.
 *
 * The two paths are not symmetrical and that cost a day. A refusal that comes
 * back inside the payload is a `{code, message}` object and
 * `sidekickPayloadFailure` hands both on. A refusal that arrives as a thrown
 * gateway error has been flattened into one string on the way:
 * `gateway/server-methods/nodes.helpers.ts` writes `<code>: <message>` when a
 * node answers `ok: false`, and every reader here pulled the code out of it
 * with a regular expression and threw the rest away. So the model was told
 * `the computer cannot capture its screen` with no reason at all, while the
 * driver had said exactly what was wrong: `no sidekick-driver beside
 * /Applications/Sidekick.app/Contents/MacOS/Sidekick`. This is what keeps
 * the two paths reading the same, which is the rule the note above states.
 */
export function sidekickDetailInMessage(message: string, code: RegExpMatchArray): string | undefined {
  const after = message.slice((code.index ?? 0) + code[0].length);
  // The gateway's separator is ": ". Anything else that follows the code is
  // kept as it stands rather than parsed further; this only removes the joint.
  return after.replace(/^\s*:?\s*/, "").trim() || undefined;
}

export function sidekickMessageFailure(
  message: string,
  mode?: string,
  needs?: string,
  platform?: string,
): string | null {
  const match = sidekickCodeInMessage(message);
  if (!match) {
    return null;
  }
  return sidekickScreenFailureText({
    code: match[0],
    message: sidekickDetailInMessage(message, match),
    mode,
    needs,
    ...(platform === undefined ? {} : { platform }),
  });
}

/**
 * How every "this computer does not do that" sentence starts.
 *
 * The picker says the same thing about a computer the caller did not name, and
 * it says it by re-heading one of these sentences rather than writing a second
 * one. `nodes-control.ts` builds its whole-sentence overrides on this constant
 * too, so a sentence and the re-heading of it cannot come apart.
 */
export const UNDECLARED_COMPUTER_PREFIX = "this computer does not offer ";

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
  const shown = label ?? SIDEKICK_CAPABILITY_LABEL[command] ?? command;
  return `${UNDECLARED_COMPUTER_PREFIX}${shown}; it may be an older Sidekick or a headless node`;
}

/**
 * The same sentence with the computer named instead of pointed at.
 *
 * The picker below cannot say "this computer": the caller named none, so the
 * reader has no way to tell which one is meant. Everything after the head is
 * the per-node sentence untouched, and that is what keeps the capability label,
 * the wire verb and the way round identical on both paths.
 */
export function nameUndeclaredComputers(message: string, names: readonly string[]): string {
  const shown = names.join(", ");
  if (!message.startsWith(UNDECLARED_COMPUTER_PREFIX)) {
    return `${shown}: ${message}`;
  }
  const rest = message.slice(UNDECLARED_COMPUTER_PREFIX.length);
  return names.length === 1
    ? `${shown} is connected but does not offer ${rest}`
    : `${shown} are connected but none of them offers ${rest}`;
}

const SIDEKICK_VERB_SET: ReadonlySet<string> = new Set(SIDEKICK_VERBS);

/**
 * Whether a node is a Sidekick computer at all, as against a phone or a
 * headless node host.
 *
 * A companion advertises the contract's verbs and nothing else does: a phone
 * serves `camera.snap` and `location.get`, a node host serves `system.run`.
 * The distinction matters because the two refusals below send the reader
 * somewhere different -- "connect Sidekick" and "your Sidekick is too old"
 * -- and telling somebody whose phone is attached that their phone is an old
 * companion is the same wrong remedy pointing the other way.
 */
function isSidekickComputer(node: NodeListNode): boolean {
  return Array.isArray(node.commands) && node.commands.some((command) => SIDEKICK_VERB_SET.has(command));
}

/** What to call a computer in a refusal: the name its owner gave it. */
function computerName(node: NodeListNode): string {
  return node.displayName?.trim() || node.nodeId;
}

/**
 * Which computer a seeing verb goes to when the caller named none.
 *
 * One attached computer is the ordinary case and naming it every time is noise.
 * Two is the case that must never be guessed: a screenshot of the wrong
 * person's desktop cannot be taken back, so the call refuses and lists them,
 * the way `exec host=node` does.
 *
 * Nothing to send to is two answers, and only one of them used to be given.
 * With no companion attached the answer is to connect Sidekick and set a
 * mode. With one attached that never advertised the verb the answer is that it
 * is an older Sidekick: its owner can move the mode switch all day without
 * changing anything, so saying the first sentence to them is a remedy that
 * cannot work. `undeclared` is the caller's reading of that second case --
 * `nodes-tool.ts` passes the same one every named-node refusal uses, labels,
 * wire verb and way round included -- because the acting and Files words live
 * in modules that import this one.
 */
export function pickSidekickComputer(
  nodes: readonly NodeListNode[],
  command: string,
  undeclared: (node: NodeListNode, command: string) => string | null = undeclaredCommandMessage,
): NodeListNode {
  const connected = nodes.filter((node) => node.connected !== false);
  const candidates = connected.filter((node) => Array.isArray(node.commands) && node.commands.includes(command));
  if (candidates.length > 1) {
    const names = candidates.map(computerName).join(", ");
    throw new Error(`${candidates.length} computers can run ${command} (${names}); pass node to say which`);
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  // A companion that declared nothing at all is not judged here, exactly as it
  // is not judged above: silence is not a denial, and `undeclared` is the one
  // place that decision is taken.
  const older = connected.filter((node) => isSidekickComputer(node) && undeclared(node, command) !== null);
  const message = older.length > 0 ? undeclared(older[0], command) : null;
  if (message) {
    throw new Error(nameUndeclaredComputers(message, older.map(computerName)));
  }
  throw new Error(`no connected computer serves ${command}; ask the user to connect Sidekick and set a mode`);
}

/**
 * A window is named by its id or by part of its title, because the id is a
 * number nobody has in front of them and the title is what the user just said.
 * An ambiguous title is answered with the candidates, never with a guess.
 */
export function resolveWindowId(windows: readonly SidekickWindow[], query: string): string {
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
