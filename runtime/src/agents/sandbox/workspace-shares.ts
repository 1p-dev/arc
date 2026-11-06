/**
 * Sharing named workspaces with a sandboxed agent: pure access grants (rows in
 * `sandbox_workspace_shares`) that its `sandbox_search_get_file` tool serves
 * host-side. Nothing is mounted.
 *
 * A share is access to the operator's files, so it is a permission: it is made
 * when the operator approves a permission request (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9), never by an agent directly. Every
 * workspace is resolved before anything is written, so an approval shares all
 * of them or none.
 */

import { workspaceGet } from "../../workspaces/manager.js";
import { deleteShare, getShare, insertShare } from "../../workspaces/sandbox.js";

export async function applyWorkspaceShares(params: {
  agentId: string;
  share: readonly string[];
  unshare: readonly string[];
  sharedBy: string;
}): Promise<void> {
  const toShare: string[] = [];
  for (const workspaceId of params.share) {
    // Keyed by the workspace UUID, the key sandbox_search_get_file looks it up
    // by; a slug-keyed row would never match.
    const workspace = await workspaceGet(workspaceId);
    if (!workspace?.localPath) {
      throw new Error(`There is no workspace "${workspaceId}".`);
    }
    toShare.push(workspace.id);
  }
  const toUnshare: string[][] = [];
  for (const workspaceId of params.unshare) {
    const workspace = await workspaceGet(workspaceId);
    // A legacy row may sit under either key.
    toUnshare.push(Array.from(new Set([workspace?.id ?? workspaceId, workspaceId])));
  }
  for (const workspaceId of toShare) {
    if (!getShare(params.agentId, workspaceId)) {
      insertShare({ agentId: params.agentId, workspaceId, sharedBy: params.sharedBy });
    }
  }
  for (const keys of toUnshare) {
    for (const key of keys) {
      deleteShare(params.agentId, key);
    }
  }
}
