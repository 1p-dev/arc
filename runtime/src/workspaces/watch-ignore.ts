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

/**
 * Whether a path RELATIVE to a watched root or workspace root should be
 * ignored by workspace watchers and indexers.
 *
 * Returns `false` for the root itself (`""`, `"."`) and for paths outside or
 * above the root (`".."`, `"../..."`).
 */
export function isWorkspaceIgnoredRelativePath(relativePath: string): boolean {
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
    return (
      segments[segments.length - 2] === "captures" &&
      WORKSPACE_CAPTURE_FILE_NAME_RE.test(segments[segments.length - 1] ?? "")
    );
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
export function buildParcelWatcherIgnorePatterns(): string[] {
  const patterns: string[] = [".*", "**/.*", "**/.*/**"];
  for (const dirName of WORKSPACE_IGNORED_DIR_NAMES) {
    patterns.push(dirName, `**/${dirName}`, `**/${dirName}/**`);
  }
  return patterns;
}
