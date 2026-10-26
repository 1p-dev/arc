import type { ShareDocumentView, ShareView } from "./share-types";

/**
 * The document of a file in a share, matched by this instance's own copy
 * (`local { workspaceId, path }`) by exact equality, never by filename: two
 * folders may hold one name, and a member's copy lives under
 * `shared/<shareTag>/` (A17).
 */
export function documentOfFile(share: ShareView, file: { workspaceId: string; path: string }): ShareDocumentView | null {
  return (
    share.documents.find(
      (doc) => doc.state !== "dropped" && doc.local?.workspaceId === file.workspaceId && doc.local.path === file.path,
    ) ?? null
  );
}
