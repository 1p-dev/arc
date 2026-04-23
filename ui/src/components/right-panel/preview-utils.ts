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
