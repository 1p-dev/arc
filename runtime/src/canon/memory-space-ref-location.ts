/**
 * Where inside a space a ref points, the same way for every kind of space: a
 * path after the space's id, and an optional line span, `#L<start>` or
 * `#L<start>-<end>` (`#L12` is line 12 alone, as in any source link).
 *
 * The path is relative to the space and percent-encoded segment by segment,
 * as in a URL, so a ref is one token a remote system's URL parser reads back.
 * Each segment is decoded exactly once and must then be a plain name: never
 * empty, `.` or `..`, and holding no `/`, `\`, `%`, NUL or control character.
 * A `%` left after the one decode is refused because it is either a literal
 * percent or a second encoding (`%252e%252e`), which a reader that decodes
 * again would turn into `..`. A segment whose NFKC form is `.`, `..` or holds
 * a slash (fullwidth `．．`, `／`) is refused too, and so is a first segment
 * shaped like a drive (`C:`).
 */

import { refRefused, type MemorySpaceRefError, type MemorySpaceRefResult } from "./memory-space-ref-error.js";

/** An inclusive span of lines, 1-based: `end` equals `start` for one line. */
export type MemorySpaceRefLines = { start: number; end: number };

/** A file inside a space, its path decoded, as a search hit gives it. */
export type MemorySpaceRefFile = { path: string; lines?: MemorySpaceRefLines };

// RFC 3986 `pchar`: unreserved, sub-delims, ":" and "@", or a percent escape.
const ENCODED_SEGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;
const DRIVE = /^[A-Za-z]:/;
const LINES = /^L(\d{1,9})(?:-(\d{1,9}))?$/;
const LINE_MAX = 999_999_999;

/** A C0 control character or DEL anywhere in the text. */
function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function badPath(message: string): { ok: false; error: MemorySpaceRefError } {
  return refRefused("bad_path", message);
}

function badLines(message: string): { ok: false; error: MemorySpaceRefError } {
  return refRefused("bad_lines", message);
}

/** Why a decoded segment is not a plain name, or null when it is one. */
function segmentProblem(segment: string, first: boolean): string | null {
  if (!segment) {
    return "an empty segment (a leading, doubled or trailing slash)";
  }
  // Each rule is checked on the NFKC form too, for a reader that folds the
  // name before it opens it.
  const forms = [segment, segment.normalize("NFKC")];
  const folded = forms[1];
  if (forms.some((form) => form === "." || form === ".." || /[/\\]/.test(form))) {
    return `a segment that leaves its folder: ${JSON.stringify(segment)}`;
  }
  if (forms.some((form) => form.includes("%"))) {
    return "a percent sign after decoding: a literal percent or a second encoding";
  }
  if (forms.some(hasControl)) {
    return "a control character";
  }
  if (first && DRIVE.test(folded)) {
    return "a drive, which makes the path absolute";
  }
  return null;
}

function checkSegments(segments: readonly string[]): string | null {
  for (const [index, segment] of segments.entries()) {
    const problem = segmentProblem(segment, index === 0);
    if (problem) {
      return problem;
    }
  }
  return null;
}

/** The decoded path an encoded ref path names. */
export function parseRefPath(encoded: string): MemorySpaceRefResult<string> {
  const decoded: string[] = [];
  for (const raw of encoded.split("/")) {
    if (raw && !ENCODED_SEGMENT.test(raw)) {
      return badPath(`a character a ref path carries only percent-encoded: ${JSON.stringify(raw)}`);
    }
    try {
      decoded.push(decodeURIComponent(raw));
    } catch {
      return badPath(`a malformed percent escape: ${JSON.stringify(raw)}`);
    }
  }
  const problem = checkSegments(decoded);
  return problem ? badPath(`not a path inside the space: ${problem}`) : { ok: true, value: decoded.join("/") };
}

/** The encoded form of a decoded path, refused as a parse would refuse it. */
export function encodeRefPath(path: string): MemorySpaceRefResult<string> {
  const segments = path.split("/");
  const problem = checkSegments(segments);
  if (problem) {
    return badPath(`not a path inside the space: ${problem}`);
  }
  try {
    return { ok: true, value: segments.map((segment) => encodeURIComponent(segment)).join("/") };
  } catch {
    return badPath("a path that is not well-formed Unicode");
  }
}

/** Whether a span is whole lines from 1, ending at or after its start. */
export function checkRefLines(lines: MemorySpaceRefLines): MemorySpaceRefResult<MemorySpaceRefLines> {
  const { start, end } = lines;
  if (![start, end].every((line) => Number.isInteger(line) && line >= 1 && line <= LINE_MAX) || end < start) {
    return badLines(`not a span of lines: ${start}-${end}`);
  }
  return { ok: true, value: { start, end } };
}

/** The span a fragment (the text after `#`) names. */
export function parseRefLines(fragment: string): MemorySpaceRefResult<MemorySpaceRefLines> {
  const match = LINES.exec(fragment);
  if (!match) {
    return badLines(`a ref's fragment is a line span, #L<start> or #L<start>-<end>: #${fragment}`);
  }
  const start = Number(match[1]);
  return checkRefLines({ start, end: match[2] === undefined ? start : Number(match[2]) });
}

export function formatRefLines(lines: MemorySpaceRefLines): string {
  return lines.end === lines.start ? `#L${lines.start}` : `#L${lines.start}-${lines.end}`;
}
