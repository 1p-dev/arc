export function buildPreviewRefreshUrl(rawUrl: string, token: string): string {
  try {
    const url = new URL(rawUrl);
    url.searchParams.set("__aa_preview_rev", token);
    return url.toString();
  } catch {
    const separator = rawUrl.includes("?") ? "&" : "?";
    return `${rawUrl}${separator}__aa_preview_rev=${encodeURIComponent(token)}`;
  }
}

export function normaliseWorkspacePreviewPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/");
}

export function workspacePreviewPathsMatch(left: string, right: string): boolean {
  return normaliseWorkspacePreviewPath(left) === normaliseWorkspacePreviewPath(right);
}

export interface WorkspaceFileUpdatePayload {
  action?: unknown;
  origin?: unknown;
  path?: unknown;
  paths?: unknown;
  pathsTruncated?: unknown;
}

function workspaceEventPaths(payload?: WorkspaceFileUpdatePayload): string[] {
  if (!payload) return [];
  const paths: string[] = [];
  if (typeof payload.path === "string" && payload.path.trim()) paths.push(payload.path);
  if (Array.isArray(payload.paths)) {
    for (const path of payload.paths) {
      if (typeof path === "string" && path.trim()) paths.push(path);
    }
  }
  return paths;
}

/**
 * Decide whether a workspace event can have changed one selected file.
 * Watcher events without paths are deliberately ignored: internal runtime
 * files used to produce these on every agent turn and made previews reload
 * even though the displayed file was untouched.
 */
export function shouldReloadFilePreview(
  payload: WorkspaceFileUpdatePayload | undefined,
  targetPath: string,
): boolean {
  const paths = workspaceEventPaths(payload);
  if (paths.some((path) => workspacePreviewPathsMatch(path, targetPath))) return true;
  if (payload?.pathsTruncated === true) return true;
  if (paths.length > 0) return false;
  return payload?.action === "sync_all";
}

/**
 * Whether an event can have changed what an HTML page loads, as opposed to the page's own text: one of the files it
 * loads (`assetPaths`, what `htmlAssetPaths` names for the page as last read) was written, the list of paths was cut
 * short, or everything was synced.
 */
export function htmlAssetsMayHaveChanged(
  payload: WorkspaceFileUpdatePayload | undefined,
  assetPaths: ReadonlySet<string>,
): boolean {
  const paths = workspaceEventPaths(payload);
  if (paths.some((path) => assetPaths.has(normaliseWorkspacePreviewPath(path)))) return true;
  if (payload?.pathsTruncated === true) return true;
  return paths.length === 0 && payload?.action === "sync_all";
}

/**
 * An HTML page in a file tab draws the CSS, JS and pictures it loads (private-repo/1p/plans/panels/ ruling 43), so a
 * change to one of those files must reach the open page: the agent editing only `style.css` redraws it. A write to any
 * other file cannot change the page, even in its folder, and a redraw costs the reader their scroll and the page's
 * script state, so it is ignored. The page itself, a truncated list of paths and a full sync reload as for any file.
 */
export function shouldReloadHtmlFilePreview(
  payload: WorkspaceFileUpdatePayload | undefined,
  targetPath: string,
  assetPaths: ReadonlySet<string>,
): boolean {
  return shouldReloadFilePreview(payload, targetPath) || htmlAssetsMayHaveChanged(payload, assetPaths);
}

/**
 * URL previews watch a whole hosted workspace rather than one file. They still
 * ignore legacy pathless watcher noise, while any identified customer file or
 * an explicit full sync remains a valid reload signal.
 */
export function shouldReloadWorkspacePreview(
  payload?: WorkspaceFileUpdatePayload,
): boolean {
  if (workspaceEventPaths(payload).length > 0) return true;
  if (payload?.pathsTruncated === true) return true;
  return payload?.action === "sync_all";
}
