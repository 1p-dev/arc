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

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build root-anchored, flagless `RegExp` ignore patterns for `@parcel/watcher`.
 *
 * `@parcel/watcher`'s native C++ matcher evaluates `ignore` regexes against
 * FULL ABSOLUTE paths (not root-relative paths) and rejects regex flags.
 * Anchoring each pattern to the watched root(s) guarantees that dot folders
 * (such as `~/.1p/workspaces`) or `/tmp` ancestors ABOVE the watched root are
 * never ignored, while matching dot-entries, {@link WORKSPACE_IGNORED_DIR_NAMES},
 * and legacy prompt captures at any depth strictly BELOW the root.
 */
export function buildParcelWatcherIgnorePatterns(roots: string | readonly string[]): RegExp[] {
  const sep = process.platform === "win32" ? "[/\\\\]" : "/";
  const rawRoots = typeof roots === "string" ? [roots] : roots;
  const uniqueRoots = new Set<string>();
  for (const r of rawRoots) {
    const trimmed = r.replace(/[/\\]+$/, "");
    if (trimmed) {
      uniqueRoots.add(trimmed);
    }
  }
  if (uniqueRoots.size === 0) {
    return [];
  }

  const ignoredDirs = [...WORKSPACE_IGNORED_DIR_NAMES].map(escapeRegExpLiteral).join("|");
  const patterns: RegExp[] = [];
  for (const root of uniqueRoots) {
    const escapedRoot = escapeRegExpLiteral(root);
    // Any dot-entry at any depth strictly below `root`.
    patterns.push(new RegExp(`^${escapedRoot}${sep}(?:.*${sep})?\\.`));
    // Any ignored directory segment at any depth strictly below `root`.
    patterns.push(new RegExp(`^${escapedRoot}${sep}(?:.*${sep})?(?:${ignoredDirs})(?:${sep}|$)`));
    // Legacy prompt captures (`captures/<32-hex>.json`), flagless case-insensitive.
    patterns.push(new RegExp(`^${escapedRoot}${sep}(?:.*${sep})?captures${sep}[a-fA-F0-9]{32}\\.[jJ][sS][oO][nN]$`));
  }
  return patterns;
}
