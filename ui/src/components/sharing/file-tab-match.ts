import type { PanelTab } from "@/components/panels/types";
import type { ShareDocumentView, ShareView } from "./share-types";

/**
 * The one file a tab offers to a share, or null: a file tab's own file (never
 * the sibling it was stepped to, since the runtime resolves the tab id to its
 * own), and a Files tab's open file (its saved view's `selected`; operator,
 * 2026-10-27). The runtime's copy of this rule is `shareableTabFile` in
 * runtime/src/sharing/documents.ts; the two must agree, since the tab id is
 * what the dialog sends and the runtime resolves.
 */
export function shareableTabFile(tab: PanelTab): { workspaceId: string; path: string } | null {
  const { workspaceId, path } = tab.source;
  if (!workspaceId) return null;
  if (tab.kind === "file") return path ? { workspaceId, path } : null;
  if (tab.kind === "folder") {
    const selected = tab.view?.selected;
    return typeof selected === "string" && selected ? { workspaceId, path: selected } : null;
  }
  return null;
}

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
