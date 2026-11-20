/**
 * Where inside a space a ref points, the same way for every kind of space: a
 * path after the space's id, and an optional line span, `#L<start>` or
 * `#L<start>-<end>` (`#L12` is line 12 alone, as in any source link).
 *
 * The path is relative to the space and percent-encoded segment by segment,
 * as in a URL, so a ref is one token a remote system's URL parser reads back.
 * Each segment is decoded exactly once and must then be a plain name:
 *
 * - never empty, `.` or `..`, and holding no `/` or `\`;
 * - no `%`: one left after the one decode is either a literal percent or a
 *   second encoding (`%252e%252e`), which a reader that decodes again would
 *   turn into `..`;
 * - no `?` or `#`, which end a path in a URL (`%3F`, `%23`), as the search
 *   read action's `safeFoldPath` refuses them;
 * - no control character, and no character that hides or reorders a name
 *   (`shared/text/control-characters.ts`);
 * - no colon in the first segment (RFC 3986's no-colon first segment), so
 *   the path never reads as a scheme (`http:`, `javascript:`) or a drive
 *   (`C:`);
 * - nothing that becomes path syntax in Unicode's compatibility form (NFKC):
 *   a segment whose folded form is dots alone or holds `/`, `\`, `:`, `%`,
 *   `?`, `#` or a control is refused, so a reader that folds (`．．`, `／`,
 *   the two-dot leader) cannot be walked out of the space or handed a drive.
 *   Any other segment is taken exactly as given and never normalized: a file
 *   name on Linux is bytes, so an accent in decomposed form (as macOS writes
 *   it), a ligature or a fullwidth letter names that file and no other.
 */

import { hasControlOrInvisibleCharacter, quoteWithoutControlCharacters } from "../shared/text/control-characters.js";
import { refRefused, type MemorySpaceRefError, type MemorySpaceRefResult } from "./memory-space-ref-error.js";

/** An inclusive span of lines, 1-based: `end` equals `start` for one line. */
export type MemorySpaceRefLines = { start: number; end: number };

/** A file inside a space, its path decoded, as a search hit gives it. */
export type MemorySpaceRefFile = { path: string; lines?: MemorySpaceRefLines };

// RFC 3986 `pchar`: unreserved, sub-delims, ":" and "@", or a percent escape.
const ENCODED_SEGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;
const LINES = /^L(\d{1,9})(?:-(\d{1,9}))?$/;
const LINE_MAX = 999_999_999;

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
  if (segment === "." || segment === ".." || /[/\\]/.test(segment)) {
    return `a segment that leaves its folder: ${quoteWithoutControlCharacters(segment)}`;
  }
  if (segment.includes("%")) {
    return "a percent sign after decoding: a literal percent or a second encoding";
  }
  if (/[?#]/.test(segment)) {
    return "a question mark or a hash, which ends a path in a URL";
  }
  if (hasControlOrInvisibleCharacter(segment)) {
    return "a control or invisible character";
  }
  if (first && segment.includes(":")) {
    return "a colon in the first segment, which reads as a scheme or a drive";
  }
  if (foldsToPathSyntax(segment)) {
    return `a segment that reads as path syntax in Unicode's compatibility form (NFKC): ${quoteWithoutControlCharacters(segment)}`;
  }
  return null;
}

/** Whether the segment's NFKC form, where it differs, is dots alone or holds path syntax or a control. */
function foldsToPathSyntax(segment: string): boolean {
  const folded = segment.normalize("NFKC");
  if (folded === segment) {
    return false;
  }
  return /^\.+$/.test(folded) || /[/\\:%?#]/.test(folded) || hasControlOrInvisibleCharacter(folded);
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
      return badPath(`a character a ref path carries only percent-encoded: ${quoteWithoutControlCharacters(raw)}`);
    }
    try {
      decoded.push(decodeURIComponent(raw));
    } catch {
      return badPath(`a malformed percent escape: ${quoteWithoutControlCharacters(raw)}`);
    }
  }
  const problem = checkSegments(decoded);
  return problem ? badPath(`not a path inside the space: ${problem}`) : { ok: true, value: decoded.join("/") };
}

/** The encoded form of a decoded path, refused as a parse would refuse it. */
export function encodeRefPath(path: string): MemorySpaceRefResult<string> {
  // A path from a stored row or a JavaScript caller may be anything.
  if (typeof path !== "string") {
    return badPath("a path is a string");
  }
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

function isLine(line: unknown): line is number {
  return typeof line === "number" && Number.isInteger(line) && line >= 1 && line <= LINE_MAX;
}

/** Whether a span is whole lines from 1, ending at or after its start. */
export function checkRefLines(lines: MemorySpaceRefLines): MemorySpaceRefResult<MemorySpaceRefLines> {
  // Lines from a stored row or a JavaScript caller may be anything, so
  // nothing of them is echoed into the message.
  const { start, end }: { start?: unknown; end?: unknown } = typeof lines === "object" && lines !== null ? lines : {};
  if (!isLine(start) || !isLine(end) || end < start) {
    return badLines("not a span of whole lines from 1, ending at or after its start");
  }
  return { ok: true, value: { start, end } };
}

/** The span a fragment (the text after `#`) names. */
export function parseRefLines(fragment: string): MemorySpaceRefResult<MemorySpaceRefLines> {
  const match = LINES.exec(fragment);
  if (!match) {
    return badLines(
      `a ref's fragment is a line span, #L<start> or #L<start>-<end>: ${quoteWithoutControlCharacters(`#${fragment}`)}`,
    );
  }
  const start = Number(match[1]);
  return checkRefLines({ start, end: match[2] === undefined ? start : Number(match[2]) });
}

export function formatRefLines(lines: MemorySpaceRefLines): string {
  return lines.end === lines.start ? `#L${lines.start}` : `#L${lines.start}-${lines.end}`;
}
