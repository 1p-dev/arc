/**
 * Files pinned to a session (`session-pins.ts`, the `pins` tool, and
 * `teammate` start). The runtime reads them fresh and hands their full text to
 * the model before the session's first model call and again after each
 * compaction, as a typed transcript entry
 * (`agents/pi-embedded-runner/run/attach-pinned-files.ts`), never in the
 * system prompt.
 *
 * This module is the boundary: what a pin may look like before anything is
 * read. A pin is stored as a plain path relative to the session's workspace,
 * written the same way on every host. Nothing is decoded, expanded or resolved
 * by the rules below, so a name either passes as written or is refused with
 * the reason; the read (`pinned-file-read.ts`) still confines it to the
 * workspace on disk.
 *
 * A creator may name a file by its full path, as the skills tell it to write
 * files. That cannot be judged by those rules, because the session's
 * workspace is not known where a start checks its arguments; the add judges it
 * (`workspaceRelativePin`): inside the workspace it is stored in the relative
 * form, outside it is refused.
 *
 * A file changes by editing it and telling the session; the next delivery
 * after a compaction reads it again.
 */

import path from "node:path";
import { relativeWithin } from "../canon/paths.js";

/** Files and texts pinned to one session together (operator, 2026-11-10: "make it 20"). */
export const MAX_PINS = 20;
/**
 * A process bound, not a size ruling: a pinned file past it is never read
 * into memory. The Memory Space readers keep the same bound for the same
 * reason: a sparse file costs an agent no disk and held the event loop for
 * over a second (`knowledge/memory-space-safe-read.ts`).
 */
export const MAX_PIN_BYTES = 1024 * 1024;
const MAX_PINNED_PATH_LENGTH = 512;

/** Characters Windows reserves in a name; `:` also opens an NTFS stream (`.env::$DATA`). */
const RESERVED_NAME_CHARACTERS = /[<>:"|?*]/;
/**
 * Characters that hide or reorder what a name shows: line and paragraph
 * separators, bidirectional controls, and zero-width characters.
 */
const INVISIBLE_NAME_CHARACTERS = /[\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

export type PinnedFilesRead = { ok: true; value?: string[] } | { ok: false; message: string };

/**
 * Why a single pin is refused, or undefined when it is a plain workspace path.
 * The rules are lexical, so a refusal never says whether a file exists.
 */
export function pinnedPathRefusal(pin: string): string | undefined {
  if (pin.length === 0) {
    return "is empty";
  }
  if (pin.length > MAX_PINNED_PATH_LENGTH) {
    return `is longer than ${MAX_PINNED_PATH_LENGTH} characters`;
  }
  // Control characters, NUL included: never part of a file a person named.
  // oxlint-disable-next-line no-control-regex -- a control character in a pinned path is what this refuses.
  if (/[\u0000-\u001f\u007f]/.test(pin)) {
    return "contains a control character";
  }
  if (pin.includes("\\")) {
    return "contains a backslash: separate folders with /";
  }
  if (isAbsolutePin(pin)) {
    return "is absolute: name it relative to the workspace";
  }
  if (RESERVED_NAME_CHARACTERS.test(pin)) {
    return 'contains one of < > : " | ? *';
  }
  if (INVISIBLE_NAME_CHARACTERS.test(pin)) {
    return "contains an invisible or direction-changing character";
  }
  if (pin.startsWith("~")) {
    return 'starts with "~": name it relative to the workspace';
  }
  // Nothing is decoded, so an encoded name could only mean something else to
  // whoever wrote it; "%2e%2e/" is refused rather than read as a folder.
  if (/%[0-9A-Fa-f]{2}/.test(pin)) {
    return "is percent-encoded: write the name as it is on disk";
  }
  const segments = pin.split("/");
  if (hasUnsafeSegment(segments)) {
    return UNSAFE_SEGMENT;
  }
  // Windows drops a trailing space or dot, so `.env ` and `.env.` open `.env`.
  if (segments.some((segment) => /[ .]$/.test(segment))) {
    return "has a name ending in a space or a dot";
  }
  if (segments.some(isEnvironmentFileName)) {
    return "names an environment file, which holds secrets";
  }
  return undefined;
}

const UNSAFE_SEGMENT = 'has an empty, "." or ".." segment';

/**
 * An empty, "." or ".." segment, compared in compatibility form too, so a
 * full-width "．．" cannot pass as a folder name and mean ".." to some later
 * reader.
 */
function hasUnsafeSegment(segments: readonly string[]): boolean {
  return segments.some((segment) =>
    [segment, segment.normalize("NFKC")].some((s) => s === "" || s === "." || s === ".."),
  );
}

/** A path that starts at a root (`/…` or a drive) instead of in the workspace. */
export function isAbsolutePin(pin: string): boolean {
  return pin.startsWith("/") || /^[A-Za-z]:/.test(pin);
}

/**
 * What can be refused about an absolute pin before the workspace it is judged
 * against is known: whatever its root, a control character or a segment that
 * steps, repeats or is empty after the root can never be inside it. The root
 * is the first segment (empty for "/…", the drive for "C:/…").
 */
function absolutePinRefusal(pin: string): string | undefined {
  if (pin.length > MAX_PINNED_PATH_LENGTH) {
    return `is longer than ${MAX_PINNED_PATH_LENGTH} characters`;
  }
  // oxlint-disable-next-line no-control-regex -- a control character in a pinned path is what this refuses.
  if (/[\u0000-\u001f\u007f]/.test(pin)) {
    return "contains a control character";
  }
  return hasUnsafeSegment(pin.split(/[\\/]/).slice(1)) ? UNSAFE_SEGMENT : undefined;
}

export type WorkspacePin = { ok: true; pin: string } | { ok: false; refusal: string; outside?: true };

/**
 * A pin in its stored form: a relative path is as written, and an absolute one
 * is taken as relative when it is inside `root`, the session's workspace,
 * judged by the canon's own comparison (`canon/paths.ts`, which also reads
 * the same folder reached through a link as inside it) and refused when it is
 * not. What it is written as is checked first, so a path that steps or repeats
 * is refused even where it would resolve back inside; what remains after the
 * workspace meets every rule of `pinnedPathRefusal`.
 */
export function workspaceRelativePin(pin: string, root: string): WorkspacePin {
  if (!isAbsolutePin(pin)) {
    return { ok: true, pin };
  }
  const written = absolutePinRefusal(pin);
  if (written) {
    return { ok: false, refusal: written };
  }
  // A drive path on a host with no drives names nothing here.
  const within = path.isAbsolute(pin) ? relativeWithin(root, pin) : null;
  if (within === null) {
    return {
      ok: false,
      outside: true,
      refusal:
        "is absolute and outside the session's workspace and its project's workspace: name it relative to the workspace",
    };
  }
  if (within === "") {
    return { ok: false, refusal: "is the workspace itself: name a file in it" };
  }
  const relative = path.sep === "/" ? within : within.replaceAll(path.sep, "/");
  const refusal = pinnedPathRefusal(relative);
  return refusal ? { ok: false, refusal } : { ok: true, pin: relative };
}

/**
 * `.env` and its variants (`.env.local`), in any case and under Unicode
 * compatibility folding, so a full-width or differently cased spelling of the
 * same name is refused too. A directive never needs one, and a secret belongs
 * in the Vault. Defence in depth: the read also refuses the runtime's own
 * protected stores by their real path.
 */
function isEnvironmentFileName(segment: string): boolean {
  const folded = segment.normalize("NFKC").toLowerCase();
  return folded === ".env" || folded.startsWith(".env.");
}

/**
 * Validate a creator's `pinnedFiles` at the boundary: an array of plain
 * workspace paths (or absolute ones, judged later), trimmed, de-duplicated in
 * order, at most `MAX_PINS`.
 * Absent, null and empty mean no pins.
 */
export function readPinnedFiles(raw: unknown): PinnedFilesRead {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "pinnedFiles must be an array of workspace file paths" };
  }
  const pins: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, message: "pinnedFiles must contain only workspace file paths" };
    }
    const pin = item.trim();
    // An absolute pin is judged against the session's workspace once it is known (`workspaceRelativePin`).
    const refusal = isAbsolutePin(pin) ? absolutePinRefusal(pin) : pinnedPathRefusal(pin);
    if (refusal) {
      return { ok: false, message: `pinnedFiles: ${JSON.stringify(pin.slice(0, 80))} ${refusal}` };
    }
    if (!pins.includes(pin)) {
      pins.push(pin);
    }
  }
  if (pins.length > MAX_PINS) {
    return { ok: false, message: `pinnedFiles may name at most ${MAX_PINS} files` };
  }
  return pins.length > 0 ? { ok: true, value: pins } : { ok: true };
}
