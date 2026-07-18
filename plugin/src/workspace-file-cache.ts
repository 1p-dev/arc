// Workspace files are mutable at the same URL. Browsers may retain a private
// copy, but they must revalidate it against the ETag before every reuse.
export const WORKSPACE_FILE_CACHE_CONTROL = "private, no-cache";

export function buildWorkspaceFileEtag(fileSize: number, modifiedMs: number): string {
  return `"${fileSize.toString(16)}-${Math.trunc(modifiedMs).toString(16)}"`;
}
