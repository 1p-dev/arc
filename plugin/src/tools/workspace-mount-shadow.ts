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
// This module only describes the collision. The write still happens exactly
// where it was asked to happen -- silently redirecting it would cross the
// caller's basePath boundary, which is a permission edge, not an ergonomic one.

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
  if (prefix.length === 0 || prefix.length > candidate.length) return false;
  return prefix.every((segment, index) => candidate[index] === segment);
}

/**
 * Warn when a write lands outside a mount whose folder it appears to name.
 *
 * Returns undefined when there is no collision: no basePath (the path is
 * already workspace-root relative, so it IS the mount), or nothing matching a
 * mounted folder.
 */
export function mountShadowWarning(params: {
  workspaceRoot: string;
  basePath?: string;
  relativePath: string;
  mounts: readonly { localSubPath: string }[];
}): string | undefined {
  const basePathSegments = segments(params.basePath ?? "");
  if (basePathSegments.length === 0) return undefined;

  const relativeSegments = segments(params.relativePath);
  if (relativeSegments.length === 0) return undefined;

  for (const mount of params.mounts) {
    const mountSegments = segments(mount.localSubPath ?? "");
    if (mountSegments.length === 0) continue;
    // A write already inside the mount is correct, whatever its basePath.
    if (startsWithSegments(basePathSegments, mountSegments)) return undefined;
    if (!startsWithSegments(relativeSegments, mountSegments)) continue;

    const syncedPath = [params.workspaceRoot, ...mountSegments].join("/");
    const writtenPath = [params.workspaceRoot, ...basePathSegments, ...relativeSegments].join("/");
    return (
      `'${mountSegments.join("/")}' is a cloud-synced folder at ${syncedPath}, ` +
      `but this file was written to ${writtenPath}, which is not synced and will never upload. ` +
      `To sync it, write to ${syncedPath} instead -- pass that folder as the path from the workspace root, not from your current directory.`
    );
  }

  return undefined;
}
