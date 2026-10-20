import fs from "node:fs/promises";
import path from "node:path";
import { unescapeGlob } from "./shell-words.js";

/**
 * Bash's pathname expansion for the confirm gate: `*`, `?` and `[...]` in one
 * path segment, matched against the directory listing, with a leading dot
 * matched only by a literal dot (bash's default, no `dotglob`). The pattern is
 * the escaped form `resolveShellWord` produces, where a backslash makes the
 * next character literal. Bounded: it stops at `maxMatches` names or
 * `maxEntriesRead` directory entries and says it stopped.
 */

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/-]/gu, "\\$&");
}

/** One escaped segment as a regular expression, or null when it holds no active pattern character. */
export function globSegmentRegExp(segment: string): RegExp | null {
  let source = "";
  let active = false;
  let index = 0;
  while (index < segment.length) {
    const ch = segment[index];
    if (ch === "\\") {
      source += escapeRegExp(segment[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (ch === "*") {
      source += "[^/]*";
      active = true;
    } else if (ch === "?") {
      source += "[^/]";
      active = true;
    } else if (ch === "[") {
      // A `]` straight after `[` or `[!` is a member, not the end.
      let end = index + 1;
      if (segment[end] === "!" || segment[end] === "^") {
        end += 1;
      }
      if (segment[end] === "]") {
        end += 1;
      }
      while (end < segment.length && segment[end] !== "]") {
        end += segment[end] === "\\" ? 2 : 1;
      }
      if (end >= segment.length) {
        source += "\\[";
      } else {
        let body = segment.slice(index + 1, end);
        const negated = body.startsWith("!") || body.startsWith("^");
        if (negated) {
          body = body.slice(1);
        }
        // A POSIX class (`[[:alpha:]]`) is read as "any character", which
        // matches more, never less, than bash would.
        const members = body.includes("[:") ? "\\s\\S" : body.replace(/\\(.)/gsu, "$1").replace(/[\\\]^[]/gu, "\\$&");
        source += negated ? `[^/${members}]` : `[${members}]`;
        active = true;
        index = end + 1;
        continue;
      }
    } else {
      source += escapeRegExp(ch);
    }
    index += 1;
  }
  if (!active) {
    return null;
  }
  // Bash's default: only a literal leading dot matches a dotfile.
  const leadingDot = segment.startsWith(".") || segment.startsWith("\\.");
  return new RegExp(`^${leadingDot ? "" : "(?!\\.)"}${source}$`, "su");
}

/** Split an escaped pattern into its path segments; an escaped slash is still a separator in bash. */
function patternSegments(pattern: string): string[] {
  return pattern.split("/");
}

/**
 * Whether `candidate`, an absolute normalized path, is one the absolute
 * `pattern` matches, segment by segment, as bash would list it.
 */
export function globMatchesPath(pattern: string, candidate: string): boolean {
  const patternParts = patternSegments(path.posix.normalize(pattern)).filter(Boolean);
  const candidateParts = candidate.split("/").filter(Boolean);
  if (patternParts.length !== candidateParts.length) {
    return false;
  }
  return patternParts.every((part, index) => {
    const regex = globSegmentRegExp(part);
    const name = candidateParts[index] ?? "";
    return regex ? regex.test(name) : unescapeGlob(part) === name;
  });
}

export type GlobExpansion = {
  /** The paths it matches, sorted as bash sorts them; empty when it matches nothing. */
  matches: string[];
  /** It stopped at a bound before listing every match. */
  truncated: boolean;
};

/**
 * List what an absolute escaped pattern matches. Directories that cannot be
 * read contribute nothing, as in bash. `signal` stops the walk early.
 */
export async function expandGlob(
  pattern: string,
  bounds: { maxMatches: number; maxEntriesRead: number; signal?: AbortSignal },
): Promise<GlobExpansion> {
  const segments = patternSegments(pattern).filter((segment, index) => index === 0 || segment !== "");
  let current = ["/"];
  let entriesRead = 0;
  let truncated = false;
  let sawPattern = false;
  for (const segment of segments.slice(segments[0] === "" ? 1 : 0)) {
    const regex = globSegmentRegExp(segment);
    if (!regex) {
      current = current.map((base) => path.join(base, unescapeGlob(segment)));
      continue;
    }
    sawPattern = true;
    const next: string[] = [];
    for (const base of current) {
      if (bounds.signal?.aborted || truncated) {
        truncated = true;
        break;
      }
      let names: string[];
      try {
        names = await fs.readdir(base);
      } catch {
        continue;
      }
      entriesRead += names.length;
      if (entriesRead > bounds.maxEntriesRead) {
        truncated = true;
      }
      for (const name of names.toSorted()) {
        if (regex.test(name)) {
          next.push(path.join(base, name));
          if (next.length >= bounds.maxMatches) {
            truncated = true;
            break;
          }
        }
      }
    }
    current = next;
  }
  if (!sawPattern) {
    return { matches: [], truncated: false };
  }
  // A literal segment after a pattern matches only where it exists.
  const existing: string[] = [];
  for (const candidate of current) {
    try {
      await fs.lstat(candidate);
      existing.push(candidate);
    } catch {
      // Not there: bash would not list it.
    }
  }
  return { matches: existing.toSorted(), truncated };
}
