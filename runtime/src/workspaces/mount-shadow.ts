// Detects a write that shadows a cloud-synced folder.
//
// A workspace mount is addressed from the workspace root ("Google Drive/Backlog"),
// but a job-scoped write resolves its relative path against the job directory
// instead. Both spellings look identical to an agent, so "save it into the
// synced folder" quietly creates <workspace>/jobs/<job>/Google Drive/Backlog --
// a parallel tree the sync never looks at, because parent directories are
// created on demand.
//
// That is how Zendesk 2307 played out: 1.1G of files and a retest file all
// landed one directory away from the mount, while every sync honestly reported
// success for the empty folder it was watching.
//
// A write that hits this collision is refused rather than redirected. Silently
// redirecting would cross the caller's basePath boundary, which is a permission
// edge rather than an ergonomic one, and a file that lands somewhere other than
// where it was asked to go is its own kind of invisible. Refusing keeps the
// caller in control: the error names the synced path and the exact call that
// reaches it.
//
// Applies to every provider -- Google Drive, Dropbox, OneDrive, Box, WebDAV,
// S3, SFTP -- because a mount is a mount whatever is behind it.

/** Split a workspace-relative path into clean segments. */
function segments(value: string): string[] {
  return value
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== ".");
}

/** Does `candidate` begin with every segment of `prefix`? */
function startsWithSegments(candidate: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || prefix.length > candidate.length) {
    return false;
  }
  return prefix.every((segment, index) => candidate[index] === segment);
}

/**
 * Describe the collision when a write would land outside a mount whose folder
 * it appears to name. The caller refuses the write and returns this text.
 *
 * Returns undefined when there is no collision: no basePath (the path is
 * already workspace-root relative, so it IS the mount), or nothing matching a
 * mounted folder.
 */
export function mountShadowConflict(params: {
  workspaceRoot: string;
  basePath?: string;
  relativePath: string;
  mounts: readonly { localSubPath: string }[];
}): string | undefined {
  const basePathSegments = segments(params.basePath ?? "");
  if (basePathSegments.length === 0) {
    return undefined;
  }

  const relativeSegments = segments(params.relativePath);
  if (relativeSegments.length === 0) {
    return undefined;
  }

  for (const mount of params.mounts) {
    const mountSegments = segments(mount.localSubPath ?? "");
    if (mountSegments.length === 0) {
      continue;
    }
    // A write already inside the mount is correct, whatever its basePath.
    if (startsWithSegments(basePathSegments, mountSegments)) {
      return undefined;
    }
    if (!startsWithSegments(relativeSegments, mountSegments)) {
      continue;
    }

    const syncedPath = [params.workspaceRoot, ...mountSegments].join("/");
    const wouldWritePath = [params.workspaceRoot, ...basePathSegments, ...relativeSegments].join("/");
    const relativeAsWritten = relativeSegments.join("/");
    return (
      `'${mountSegments.join("/")}' is a cloud-synced folder at ${syncedPath}. ` +
      `This call would instead create an unsynced copy at ${wouldWritePath}, which never uploads, so nothing was written. ` +
      `To write into the synced folder, repeat this call with the same path '${relativeAsWritten}' and NO basePath -- ` +
      `a mounted folder is addressed from the workspace root, not from your current directory. ` +
      `If you genuinely want a private copy that is not synced, use a folder name that does not start with '${mountSegments.join("/")}'.`
    );
  }

  return undefined;
}
