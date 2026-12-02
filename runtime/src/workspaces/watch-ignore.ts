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

export type CustomWatchIgnoreMatcher = {
  /** Normalized patterns accepted by this matcher. */
  readonly patterns: readonly string[];
  /** Whether a split relative path (POSIX segments, non-empty) matches. */
  matchesSegments(segments: readonly string[]): boolean;
};

type CompiledCustomRule =
  | { kind: "segment"; name: string; normalized: string }
  | { kind: "subpath"; segments: readonly string[]; normalized: string }
  | { kind: "prefix"; segments: readonly string[]; normalized: string };

// Compile customer-configured workspace watch-ignore entries into an O(1)-alloc
// matcher. Each entry is evaluated strictly RELATIVE to the watched root:
//
// - Single segment (e.g. "arc-repos"): skips that folder/file name at any
//   depth below the watched root.
// - Any-depth subpath (e.g. "**/arc/arc-repos"): skips any contiguous
//   matching segment sequence at any depth (works whether the watcher roots at
//   workspaceBase or an individual workspace folder).
// - Root-relative prefix (e.g. "websites-workspace-00000000/arc/arc-repos"):
//   skips that exact subtree below the watched root.
//
// Empty entries, ".", leading "/", or entries containing ".." or bare
// wildcards are ignored so a rule can never skip the watched root itself or
// paths outside it.
export function compileCustomWatchIgnore(patterns?: readonly string[]): CustomWatchIgnoreMatcher {
  const rules: CompiledCustomRule[] = [];
  const seen = new Set<string>();

  for (const raw of patterns ?? []) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/u, "");
    if (!trimmed || trimmed === "." || trimmed.startsWith("/")) {
      continue;
    }
    const anyDepth = trimmed.startsWith("**/");
    const body = anyDepth ? trimmed.slice(3).replace(/^\/+/u, "") : trimmed;
    if (!body) {
      continue;
    }
    const segments = body.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === "." || s === ".." || s === "*" || s === "**")) {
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
  const subpaths = rules
    .filter((r): r is Extract<CompiledCustomRule, { kind: "subpath" }> => r.kind === "subpath")
    .map((r) => r.segments);
  const prefixes = rules
    .filter((r): r is Extract<CompiledCustomRule, { kind: "prefix" }> => r.kind === "prefix")
    .map((r) => r.segments);

  return {
    patterns: rules.map((r) => r.normalized),
    matchesSegments(segments: readonly string[]): boolean {
      if (rules.length === 0 || segments.length === 0) {
        return false;
      }
      if (singleSegments.size > 0) {
        for (const seg of segments) {
          if (singleSegments.has(seg)) {
            return true;
          }
        }
      }
      for (const prefix of prefixes) {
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
          return true;
        }
      }
      for (const sub of subpaths) {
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
            return true;
          }
        }
      }
      return false;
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
