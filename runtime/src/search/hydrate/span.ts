/**
 * A memory note's matched span, read where it lives
 * (private-repo/1p/plans/hydrated-context-search/sections/02-the-budget.md,
 * "The selector": the span, not the whole file).
 *
 * A note is a Fold hit or a full-text workspace file. When this host has a
 * copy, its candidate carries the absolute path (`fileKey`) and the id adds
 * the lines, `<path>:<start>-<end>`; the span is read from disk, and only
 * inside a root the search itself reaches, through `readPathWithinRoot`, which
 * refuses traversal, symlinks, hard links and anything but a regular file.
 * When the file exists only in Fold, the id is `fold:<slug> <path>:<lines>`
 * and the span is read the way the read action reads it (context-search-read.ts):
 * a source this chat can search, a path relative to its project. Either way
 * the read stops at the read action's line and character ceilings and says so,
 * and a path that names anything hidden or secret is never read; from disk,
 * only a note in prose is (span-guard.ts).
 *
 * The lookups (roots, the Fold client, Memory Space provenance, the file
 * tools' policy) are deps, so `span.runtime.ts` wires them and the tests
 * replace them.
 */

import path from "node:path";
import { legacyFoldTag } from "../../canon/memory-space-ref-legacy.js";
import { isWithin, relativeWithin } from "../../canon/paths.js";
import { readPathWithinRoot, type SafeLocalReadResult } from "../../infra/fs-safe.js";
import { hasControlOrInvisibleCharacter } from "../../shared/text/control-characters.js";
import type { Candidate } from "../context-search-candidates.js";
import { foldProjectSlugFromProvider } from "../context-search-format.js";
import type { ReadSpan } from "../context-search-hydrated.js";
import {
  parseFoldRowId,
  parseReadLines,
  READ_CHAR_CEILING,
  READ_LINE_CEILING,
  safeFoldPath,
  type ReadRange,
} from "../context-search-read.js";
import { SEARCH_FILE_MAX_BYTES } from "../read-limits.js";
import { contentDigest } from "./record.js";
import { isNotePath, namesProtectedFile } from "./span-guard.js";

export type SpanLocation =
  | { kind: "local"; file: string; range: ReadRange }
  | { kind: "fold"; source: string; path: string; range: ReadRange };

export type SpanReadDeps = {
  /** The local roots a read of this candidate may stay inside: never wider
   *  than what a search from this chat reaches. */
  localRoots: (candidate: Candidate) => readonly string[];
  /** A Fold-only file's text through the read action's client, or null when
   *  the source is not readable from this chat or the read fails. */
  readFoldFile: (source: string, relativePath: string) => Promise<string | null>;
  /** The Memory Space tag for the note's header, when it has one. */
  spaceOf: (candidate: Candidate) => string | undefined;
  /** Throws when the file tools' policy refuses to read this real path
   *  (a gateway store by its location, whatever it is named). */
  assertReadable: (realPath: string) => Promise<void>;
};

/**
 * A Fold path safe to put in the client's URL: `safeFoldPath`, and nothing
 * the URL parser reads as syntax. `new URL` resolves `%2e%2e` as `..`, which
 * would climb out of the project in the request path, and `?` and `#` would
 * end it. Checked before `safeFoldPath` trims, so a control character at
 * either end counts; and no segment may trim to `.` or `..` or end in a dot
 * or a space, which a Windows server drops (`.. ` climbs, `a.md.` is `a.md`).
 */
export function urlSafeFoldPath(raw: string): string | null {
  if (/[%?#]/.test(raw) || hasControlOrInvisibleCharacter(raw)) {
    return null;
  }
  const ambiguous = raw.split("/").some((segment) => {
    const trimmed = segment.trim();
    return trimmed === "." || trimmed === ".." || /[. ]$/.test(segment);
  });
  return ambiguous ? null : safeFoldPath(raw);
}

/** Where a candidate's span lives and which lines, or null when it has none
 *  or anything about its path is suspect. */
export function spanLocationOf(candidate: Candidate): SpanLocation | null {
  if (candidate.foldOnly) {
    const row = parseFoldRowId(candidate.id);
    if (!row || (candidate.foldSlug && row.source !== legacyFoldTag(candidate.foldSlug))) {
      return null;
    }
    // The row id's path is unjudged until `urlSafeFoldPath` judges it.
    const relative = urlSafeFoldPath(row.unjudgedPath);
    const range = parseReadLines(row.lines);
    return relative && range && !namesProtectedFile(relative)
      ? { kind: "fold", source: row.source, path: relative, range }
      : null;
  }
  // A control character or a newline has no place in a path, and the id is
  // the header the result shows: `\n## Tools attached` would forge one.
  const file = candidate.fileKey;
  if (!file || !path.isAbsolute(file) || hasControlOrInvisibleCharacter(file) || file.split(/[\\/]/).includes("..")) {
    return null;
  }
  if (!candidate.id.startsWith(file)) {
    return null;
  }
  const suffix = candidate.id.slice(file.length);
  const lines = suffix === "" ? undefined : /^:(\d+(?:-\d+)?)$/.exec(suffix)?.[1];
  if (suffix !== "" && lines === undefined) {
    return null;
  }
  const range = parseReadLines(lines);
  return range ? { kind: "local", file, range } : null;
}

/** The longest prefix of `text` within `maxBytes` of UTF-8, on a character boundary. */
function utf8Prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * The lines of `range`, at most READ_LINE_CEILING of them and READ_CHAR_CEILING
 * characters, whole lines; a cut says where and how to read on. Null when the
 * range starts past the end or holds only blank lines.
 */
export function spanOfText(text: string, range: ReadRange): string | null {
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") {
    lines.pop();
  }
  if (range.start > lines.length) {
    return null;
  }
  const end = Math.min(range.end ?? lines.length, lines.length);
  const wanted = lines.slice(range.start - 1, end);
  if (wanted.every((line) => line.trim() === "")) {
    return null;
  }
  let kept = 0;
  let length = 0;
  while (kept < wanted.length && kept < READ_LINE_CEILING) {
    const next = length + wanted[kept].length + 1;
    if (next > READ_CHAR_CEILING) {
      break;
    }
    length = next;
    kept++;
  }
  if (kept === wanted.length) {
    return wanted.join("\n");
  }
  if (kept === 0) {
    const opening = utf8Prefix(wanted[0], READ_CHAR_CEILING);
    return `${opening}\n… The span is cut inside line ${range.start} by the read ceiling; it runs to line ${end}.`;
  }
  const last = range.start + kept - 1;
  return `${wanted.slice(0, kept).join("\n")}\n… The span is cut at line ${last} by the read ceiling; it runs to line ${end}. Read on from line ${last + 1}.`;
}

/**
 * A span's opening within `maxBytes`: whole lines while they fit, or, when the
 * first line alone is longer, its opening on a character boundary. What the
 * result inlines for an "inline-part" decision; the header says it is a part.
 */
export function openingOf(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const lines = text.split("\n");
  let bytes = 0;
  let kept = 0;
  for (; kept < lines.length; kept++) {
    const next = bytes + Buffer.byteLength(lines[kept], "utf8") + (kept > 0 ? 1 : 0);
    if (next > maxBytes) {
      break;
    }
    bytes = next;
  }
  return kept > 0 ? lines.slice(0, kept).join("\n") : utf8Prefix(lines[0], maxBytes);
}

export type SpaceProvenance = { slug: string; audience: string; owners: readonly string[] };

/**
 * The Memory Space a note came from, for its header, when it is not the
 * caller's own internal one: the ranked row's rule (`memorySpaceTag` in
 * context-search-ranked.ts), because it is a trust boundary.
 */
export function memorySpaceLabel(
  candidate: Candidate,
  provenanceBySlug: ReadonlyMap<string, SpaceProvenance>,
  agentId: string,
): string | undefined {
  const slug = candidate.foldSlug ?? foldProjectSlugFromProvider(candidate.source) ?? undefined;
  const provenance = slug ? provenanceBySlug.get(slug) : undefined;
  if (!provenance || (provenance.audience === "internal" && provenance.owners.includes(agentId))) {
    return undefined;
  }
  return `memory space ${provenance.slug}, ${provenance.audience}`;
}

/**
 * A local file's text when it is a regular file inside one of `roots`, the
 * innermost first, and a note both as written and as opened (a folder link
 * inside the root can lead to a dot folder); null otherwise. A refusal by
 * name or by the file tools' policy ends the read: an outer root would only
 * add segments to the same path.
 */
async function readLocalFile(
  file: string,
  roots: readonly string[],
  assertReadable: SpanReadDeps["assertReadable"],
): Promise<string | null> {
  const containing = roots
    .filter((root) => path.isAbsolute(root) && isWithin(root, file, { realpath: false }))
    .toSorted((a, b) => b.length - a.length);
  for (const rootDir of containing) {
    const written = relativeWithin(rootDir, file, { realpath: false });
    if (written === null || !isNotePath(written)) {
      return null;
    }
    let read: SafeLocalReadResult;
    try {
      read = await readPathWithinRoot({ rootDir, filePath: file, maxBytes: SEARCH_FILE_MAX_BYTES });
    } catch {
      // Outside the root once links are followed, not a regular file, too
      // large, or gone: try the next root.
      continue;
    }
    const opened = relativeWithin(rootDir, read.realPath);
    if (opened === null || !isNotePath(opened)) {
      return null;
    }
    try {
      await assertReadable(read.realPath);
    } catch {
      return null;
    }
    return read.buffer.toString("utf8");
  }
  return null;
}

/** The candidate's matched span with its digest, reference and Memory Space,
 *  or null when it cannot be read safely. */
export async function readCandidateSpan(candidate: Candidate, deps: SpanReadDeps): Promise<ReadSpan | null> {
  const location = spanLocationOf(candidate);
  if (!location) {
    return null;
  }
  // A span is memory, in prose, wherever it lives: a Fold-only code file is a
  // pointer the agent opens itself, never text read into its window unasked.
  if (location.kind === "fold" && !isNotePath(location.path)) {
    return null;
  }
  let text: string | null;
  try {
    text =
      location.kind === "fold"
        ? await deps.readFoldFile(location.source, location.path)
        : await readLocalFile(location.file, deps.localRoots(candidate), deps.assertReadable);
  } catch {
    return null;
  }
  // A NUL byte means the file is not text.
  if (text === null || text.includes("\0")) {
    return null;
  }
  const span = spanOfText(text, location.range);
  if (span === null) {
    return null;
  }
  const space = deps.spaceOf(candidate);
  return { text: span, digest: contentDigest(span), reference: candidate.id, ...(space ? { space } : {}) };
}
