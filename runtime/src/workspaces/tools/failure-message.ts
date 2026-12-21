import os from "node:os";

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
 * answered with `(resolved base: /home/node/.1p/workspaces/projects/<uuid>)`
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

/**
 * What a read or edit reached by `memorySpace` adds when the file is not there.
 *
 * The path is relative to the Space's root, not to its container Workspace,
 * and a write's link shows the container-relative spelling (an agent's own
 * Space sits at `<workspace>/memory`, so its inbox links as
 * `memory/memory/inbox/...`). Copying that back, or dropping the leading
 * `memory/`, misses the file. And an inbox note does not stay put: sleep
 * files it out of the inbox, often within hours. So the answer names the
 * root, the path looked for, the inbox spelling, and the search that finds a
 * filed note.
 */
export function memorySpaceMissingFileHint(error: unknown, slug: string, relativePath: string): string {
  if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
    return "";
  }
  const asked = relativePath.trim() || "the path you gave";
  return (
    ` Paths with memorySpace are relative to the root of Memory Space '${slug}': this looked for '${asked}' there, ` +
    "and an inbox note is 'memory/inbox/<file>.md'. " +
    "If the note was saved to the inbox earlier, sleep may already have filed it elsewhere in the Space: find it with context_search, then use the path it gives."
  );
}

/**
 * What `workspace_write_file` tells any caller when `source_path` cannot be
 * found on the gateway's disk (A-1125-29 / D-1202-upload-error-plain).
 *
 * A harness on a paired computer frequently passes a path on its own machine
 * and previously received only `'<path>': that path does not exist (ENOENT).`
 * Naming the gateway host and the two paths that work (text via `content`;
 * binaries committed/pushed or copied via `scp` to the gateway first) tells
 * every caller plainly why the lookup failed and what to do next.
 */
export function sourcePathNotFoundMessage(sourcePath: string, gatewayHost = os.hostname()): string {
  const named = sourcePath.trim() ? `'${sourcePath.trim()}'` : "the source_path you gave";
  const host = gatewayHost.trim();
  const gateway = host ? `the gateway (${host})` : "the gateway";
  const scpTarget = host ? `${host}:<path>` : "the gateway";
  return (
    `${named}: that path does not exist (ENOENT). ` +
    `source_path is read on ${gateway}, not your computer. ` +
    `For text, pass content instead; for a binary, commit and push it, or scp it to ${scpTarget} first, then pass that path.`
  );
}
