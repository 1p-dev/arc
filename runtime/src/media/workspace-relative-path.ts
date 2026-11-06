import path from "node:path";

/**
 * A file reference relative to a workspace, as `read` resolves one.
 *
 * A chat's files are named by workspace path (`media/inbound/report---<id>.pdf`,
 * `drafts/letter.txt`), and the same path has to open in every tool exactly as
 * written. The media tools resolved it against the gateway's own working
 * directory and answered "not found" (mai, 2026-10-02), and an outbound send
 * did the same (#92). Absolute paths, `~` paths and URLs are left as they are;
 * the caller's root checks apply to the result.
 */
export function resolveWorkspaceRelativeMediaPath(reference: string, workspaceDir: string | undefined): string {
  const dir = workspaceDir?.trim();
  if (!dir || !reference || path.isAbsolute(reference) || reference.startsWith("~")) {
    return reference;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(reference)) {
    return reference;
  }
  return path.resolve(dir, reference);
}
