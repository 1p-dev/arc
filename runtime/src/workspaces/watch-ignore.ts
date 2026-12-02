/**
 * Shared ignore rules for workspace watching and workspace indexing.
 *
 * Every path is evaluated RELATIVE to the watched root or workspace root,
 * never against the absolute path: standard installs place workspaces inside a
 * dot directory (`~/.1p/workspaces`), and tests / temporary setups frequently
 * root workspaces under `/tmp`. Testing segments above the root would silently
 * ignore every file in the workspace.
 *
 * Keep `services/search-indexer/src/sources/plugin-db.ts` in sync with these
 * directory and capture rules (`platform-tests/unit/workspace-crawler-agreement.test.ts`
 * pins that the two crawlers select the exact same files).
 */

/**
 * Bulk scratch, dependency, and build-output directory names skipped at any
 * depth strictly below a watched root or workspace root.
 *
 * Dot-entries (`.git`, `.cache`, `.venv`, `.DS_Store`, ...) are skipped
 * separately by the dot-segment rule.
 */
export const WORKSPACE_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", "__pycache__", "venv", "tmp"]);

const WORKSPACE_CAPTURE_FILE_NAME_RE = /^[a-f0-9]{32}\.json$/i;

/**
 * Whether a single directory entry name directly below a watched/workspace
 * folder should be skipped (dot-entries plus {@link WORKSPACE_IGNORED_DIR_NAMES}).
 */
export function isWorkspaceIgnoredDirName(name: string): boolean {
  return name.startsWith(".") || WORKSPACE_IGNORED_DIR_NAMES.has(name);
}

/**
 * Whether a relative path below a watched or workspace root is a legacy
 * per-session prompt capture (`captures/<32-hex>.json`).
 *
 * Only exact 32-hex `.json` files directly inside a `captures/` segment are
 * ignored, so user files such as `captures/photo.png` or `captures/notes.json`
 * stay watched and indexed.
 */
export function isWorkspaceIgnoredCaptureRelativePath(relativePath: string): boolean {
  if (!relativePath || relativePath === ".") {
    return false;
  }
  const segments = relativePath.split(/[/\\]/).filter(Boolean);
  if (segments.length < 2) {
    return false;
  }
  return (
    segments[segments.length - 2] === "captures" &&
    WORKSPACE_CAPTURE_FILE_NAME_RE.test(segments[segments.length - 1] ?? "")
  );
}

export type RejectedWatchIgnorePattern = {
  pattern: string;
  reason: string;
};

export type CustomWatchIgnoreMatcher = {
  /** Normalized literal patterns accepted by this matcher. */
  readonly patterns: readonly string[];
  /** Patterns skipped during compilation (empty, unsafe, or containing unsupported glob wildcards). */
  readonly rejected: readonly RejectedWatchIgnorePattern[];
  /** Whether a split relative path (POSIX segments, non-empty) matches. */
  matchesSegments(segments: readonly string[]): boolean;
  /** Return the first matching normalized rule for `segments`, or `null`. */
  matchingRuleForSegments(segments: readonly string[]): string | null;
};

type CompiledCustomRule =
  | { kind: "segment"; name: string; normalized: string }
  | { kind: "subpath"; segments: readonly string[]; normalized: string }
  | { kind: "prefix"; segments: readonly string[]; normalized: string };

const UNSUPPORTED_GLOB_CHAR_RE = /[*?[\]{}!]/;

// Compile customer-configured workspace watch-ignore entries into an O(1)-alloc
// matcher. Each entry uses LITERAL path segments plus an optional leading "**/"
// so chokidar and @parcel/watcher (picomatch) evaluate every accepted rule
// identically:
//
// - Single literal name (e.g. "arc-repos"): skips that folder/file name at any
//   depth below the watched root.
// - Any-depth literal subpath (e.g. "**/arc/arc-repos"): skips any contiguous
//   matching segment sequence at any depth (works whether the watcher roots at
//   workspaceBase or an individual workspace folder).
// - Root-relative literal prefix (e.g. "websites-workspace-00000000/arc/arc-repos"):
//   skips that exact subtree below the watched root.
//
// Empty entries, ".", leading "/", "..", or segments containing glob
// metacharacters (* ? [ ] { } !) are rejected and recorded in `rejected` so a
// rule can never skip the watched root, reach outside it, or behave differently
// between chokidar and native backends.
export function compileCustomWatchIgnore(patterns?: readonly string[]): CustomWatchIgnoreMatcher {
  const rules: CompiledCustomRule[] = [];
  const rejected: RejectedWatchIgnorePattern[] = [];
  const seen = new Set<string>();

  for (const raw of patterns ?? []) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/u, "");
    if (!trimmed) {
      continue;
    }
    if (trimmed === "." || trimmed.startsWith("/")) {
      rejected.push({ pattern: raw, reason: "must be a relative path below the watched root" });
      continue;
    }
    const anyDepth = trimmed.startsWith("**/");
    const body = anyDepth ? trimmed.slice(3).replace(/^\/+/u, "") : trimmed;
    if (!body) {
      rejected.push({ pattern: raw, reason: "must name at least one literal path segment" });
      continue;
    }
    const segments = body.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
      rejected.push({ pattern: raw, reason: "must not contain '.' or '..' segments" });
      continue;
    }
    if (segments.some((s) => UNSUPPORTED_GLOB_CHAR_RE.test(s))) {
      rejected.push({
        pattern: raw,
        reason:
          "only literal path segments and optional leading '**/' are supported (glob wildcards * ? [ ] { } ! are not allowed)",
      });
      continue;
    }
    if (segments.length === 1) {
      const normalized = segments[0];
      if (!seen.has(`seg:${normalized}`)) {
        seen.add(`seg:${normalized}`);
        rules.push({ kind: "segment", name: normalized, normalized });
      }
      continue;
    }
    const joined = segments.join("/");
    if (anyDepth) {
      const normalized = `**/${joined}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        rules.push({ kind: "subpath", segments, normalized });
      }
    } else if (!seen.has(joined)) {
      seen.add(joined);
      rules.push({ kind: "prefix", segments, normalized: joined });
    }
  }

  const singleSegments = new Set(
    rules.filter((r): r is Extract<CompiledCustomRule, { kind: "segment" }> => r.kind === "segment").map((r) => r.name),
  );
  const subpaths = rules.filter((r): r is Extract<CompiledCustomRule, { kind: "subpath" }> => r.kind === "subpath");
  const prefixes = rules.filter((r): r is Extract<CompiledCustomRule, { kind: "prefix" }> => r.kind === "prefix");

  const matchingRuleForSegments = (segments: readonly string[]): string | null => {
    if (rules.length === 0 || segments.length === 0) {
      return null;
    }
    if (singleSegments.size > 0) {
      for (const seg of segments) {
        if (singleSegments.has(seg)) {
          return seg;
        }
      }
    }
    for (const rule of prefixes) {
      const prefix = rule.segments;
      if (segments.length < prefix.length) {
        continue;
      }
      let match = true;
      for (let i = 0; i < prefix.length; i++) {
        if (segments[i] !== prefix[i]) {
          match = false;
          break;
        }
      }
      if (match) {
        return rule.normalized;
      }
    }
    for (const rule of subpaths) {
      const sub = rule.segments;
      if (segments.length < sub.length) {
        continue;
      }
      for (let start = 0; start <= segments.length - sub.length; start++) {
        let match = true;
        for (let j = 0; j < sub.length; j++) {
          if (segments[start + j] !== sub[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          return rule.normalized;
        }
      }
    }
    return null;
  };

  return {
    patterns: rules.map((r) => r.normalized),
    rejected,
    matchingRuleForSegments,
    matchesSegments(segments: readonly string[]): boolean {
      return matchingRuleForSegments(segments) !== null;
    },
  };
}

/**
 * Translate normalized custom watch-ignore entries into `@parcel/watcher`-style
 * relative ignore globs so both chokidar and native backends prune the exact
 * same subtrees before allocating kernel watches.
 */
export function formatCustomWatchIgnoreGlobs(patterns?: readonly string[]): string[] {
  const compiled = compileCustomWatchIgnore(patterns);
  return compiled.patterns.map((pattern) => (pattern.includes("/") ? pattern : `**/${pattern}`));
}

/**
 * Whether a path RELATIVE to a watched root or workspace root should be
 * ignored by workspace watchers and indexers.
 *
 * Returns `false` for the root itself (`""`, `"."`) and for paths outside or
 * above the root (`".."`, `"../..."`).
 */
export function isWorkspaceIgnoredRelativePath(
  relativePath: string,
  customIgnore?: readonly string[] | CustomWatchIgnoreMatcher,
): boolean {
  if (!relativePath || relativePath === ".") {
    return false;
  }
  if (relativePath === ".." || relativePath.startsWith("../") || relativePath.startsWith("..\\")) {
    return false;
  }
  const segments = relativePath.split(/[/\\]/).filter(Boolean);
  for (const segment of segments) {
    if (segment.startsWith(".") || WORKSPACE_IGNORED_DIR_NAMES.has(segment)) {
      return true;
    }
  }
  if (segments.length >= 2) {
    if (
      segments[segments.length - 2] === "captures" &&
      WORKSPACE_CAPTURE_FILE_NAME_RE.test(segments[segments.length - 1] ?? "")
    ) {
      return true;
    }
  }
  if (customIgnore) {
    const matcher = "matchesSegments" in customIgnore ? customIgnore : compileCustomWatchIgnore(customIgnore);
    if (matcher.matchesSegments(segments)) {
      return true;
    }
  }
  return false;
}

/**
 * Build relative ignore globs for `@parcel/watcher`.
 *
 * `@parcel/watcher`'s C++ `Watcher::isIgnored` strips `mDir + sep` before
 * testing `ignoreGlobs` (so the watched root itself and any dot-dir or `/tmp`
 * ancestors above it are never matched). Using picomatch glob strings (rather
 * than raw `RegExp`s, which `@parcel/watcher` wraps in `^[\s\S]*(?:...)$` and
 * triggers a `libstdc++` inner-`$` matching quirk on Linux prebuilds) prunes
 * ignored subtrees (`tmp/`, `.git/`, `node_modules/`, `__pycache__/`, `venv/`)
 * in C++ before `readdir` and before allocating kernel `inotify` watches, while
 * keeping sibling files like `tmp.txt` watched.
 */
export function buildParcelWatcherIgnorePatterns(
  customIgnore?: readonly string[] | CustomWatchIgnoreMatcher,
): string[] {
  const patterns: string[] = [".*", "**/.*", "**/.*/**"];
  for (const dirName of WORKSPACE_IGNORED_DIR_NAMES) {
    patterns.push(dirName, `**/${dirName}`, `**/${dirName}/**`);
  }
  if (customIgnore) {
    const matcher = "matchesSegments" in customIgnore ? customIgnore : compileCustomWatchIgnore(customIgnore);
    for (const rule of matcher.patterns) {
      if (rule.startsWith("**/")) {
        const sub = rule.slice(3);
        patterns.push(sub, `${sub}/**`, rule, `${rule}/**`);
      } else if (rule.includes("/")) {
        patterns.push(rule, `${rule}/**`);
      } else {
        patterns.push(rule, `**/${rule}`, `**/${rule}/**`);
      }
    }
  }
  return patterns;
}
