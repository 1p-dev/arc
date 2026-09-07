/**
 * What a workspace tool tells the agent when the filesystem refuses.
 *
 * The 0.3.197 shakedown's 14.2: `workspace_write_file` with an empty `path`
 * answered with a raw `EISDIR` errno string, which carries the ABSOLUTE HOST
 * PATH of the workspace root. Two faults in one line -- the agent learns
 * nothing about what it did wrong, and it learns where the instance keeps its
 * files, which is the one thing tool output must never teach (AGENTS.md: never
 * assume where anything lives, and never hand a host path to a caller that
 * addresses files by workspace-relative path).
 *
 * So a failure names the reason in the caller's own terms and never a host
 * path. The workspace-relative path the caller asked for is what it can act on;
 * the absolute one is ours.
 */

/** errno -> a sentence about what happened, in workspace terms. */
const ERRNO_REASONS: Record<string, string> = {
  EISDIR: "that path is a directory, not a file",
  ENOTDIR: "a parent of that path is a file, not a directory",
  ENOENT: "that path does not exist",
  EEXIST: "that path already exists",
  EACCES: "that path is not writable",
  EPERM: "that path is not writable",
  ENOSPC: "the workspace is out of space",
  EMFILE: "too many files are open on the instance right now",
  ENFILE: "too many files are open on the instance right now",
  EROFS: "the workspace is read-only",
  EBUSY: "that path is in use",
  ENOTEMPTY: "that directory is not empty",
};

/**
 * Absolute POSIX and Windows paths, and `file:` URLs. Deliberately greedy about
 * what counts as a path character and deliberately blunt: a message that loses
 * a word is a better outcome than one that keeps a host path.
 *
 * The leading boundary is what keeps a workspace-RELATIVE path intact:
 * without it the `/` inside `notes/report.md` starts a match and the caller's
 * own path is mangled into the replacement.
 */
const ABSOLUTE_PATH = /(?<![\w.~-])(?:file:\/\/)?(?:[A-Za-z]:[\\/]|\/)[^\s'"`,;)\]]*/g;

/** Replace every absolute path in `text` with the caller's own relative one. */
export function stripHostPaths(text: string, relativePath?: string): string {
  const replacement = relativePath?.trim() ? relativePath.trim() : "the path you gave";
  return text.replace(ABSOLUTE_PATH, replacement);
}

/**
 * The message a workspace tool returns for a failure it did not anticipate.
 *
 * A recognised errno becomes a sentence naming the caller's own path; anything
 * else keeps the underlying text with every absolute path removed, so a new
 * failure mode is still legible without becoming a new leak.
 */
export function workspaceFailureMessage(error: unknown, relativePath?: string): string {
  const raw = (error instanceof Error ? error.message : String(error)).trim();
  const code =
    typeof (error as NodeJS.ErrnoException | undefined)?.code === "string"
      ? (error as NodeJS.ErrnoException).code
      : undefined;
  const reason = code ? ERRNO_REASONS[code] : undefined;
  if (reason) {
    const named = relativePath?.trim() ? `'${relativePath.trim()}'` : "the path you gave";
    return `${named}: ${reason} (${code}).`;
  }
  return stripHostPaths(raw || "the workspace operation failed", relativePath);
}

/**
 * How a workspace tool names the scope it resolved, for a failure that needs to
 * say WHERE it looked.
 *
 * `workspace_edit_file`'s zero-match branch used to interpolate `ref.uri`, the
 * absolute host path of the resolved base, so an ordinary typo in `old_string`
 * answered with `(resolved base: /home/node/.openclaw/workspaces/projects/<uuid>)`
 * -- the 0.3.198 shakedown's 14.2, and the same leak the write path was fixed
 * for in the 0.3.197 lane. Its own `not_unique` sibling names nothing but the
 * relative path, which is the shape to keep.
 *
 * The caller addresses this workspace by an id and an optional basePath, which
 * are its own inputs. Those tell it which base was used; the host path tells it
 * only where the instance keeps its files.
 */
export function workspaceScopeSuffix(basePath?: string): string {
  const base = basePath?.trim();
  return base ? ` under basePath '${base}'` : "";
}
