/**
 * This side's own copy of a document, hashed (planning/shared-documents D17,
 * lanes/files-and-wake.md L7): read through the safe open as the share chat's
 * agent, so a copy that is a link or not a plain file reads as no copy. The
 * base of a document moves to a received send's hash when the copy now equals
 * it, which is how "built on" follows what the agent took in.
 */

import { createHash } from "node:crypto";
import { db, type Row } from "../../a2a/store/rows.js";
import { openFileWithinRoot } from "../../infra/fs-safe.js";
import { requireWorkspaceFileAccess } from "../../workspaces/access.js";
import { setShareDocumentBase } from "../store-documents.js";
import type { ShareDocumentRecord, ShareRecord } from "../store-rows.js";

/** The SHA-256 and size of this side's copy, or null when it holds none it can read. */
export async function readCopyHash(
  share: Pick<ShareRecord, "agentId" | "localSessionKey">,
  doc: Pick<ShareDocumentRecord, "workspaceId" | "path">,
): Promise<{ sha256: string; size: number } | null> {
  if (!doc.workspaceId || !doc.path) {
    return null;
  }
  try {
    const access = await requireWorkspaceFileAccess(
      doc.workspaceId,
      undefined,
      doc.path,
      { agentId: share.agentId, ...(share.localSessionKey ? { sessionKey: share.localSessionKey } : {}) },
      "use",
    );
    const opened = await openFileWithinRoot({
      rootDir: access.workspace.localPath,
      relativePath: doc.path,
      rejectHardlinks: true,
    });
    try {
      const hash = createHash("sha256");
      for await (const chunk of opened.handle.createReadStream({ autoClose: false })) {
        hash.update(chunk as Buffer);
      }
      return { sha256: hash.digest("hex"), size: opened.stat.size };
    } finally {
      await opened.handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

/** Whether a received send of this document carried exactly these bytes. */
function receivedWithHash(shareLocalId: string, filename: string, sha256: string): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM share_sends
        WHERE share_local_id = ? AND filename = ? AND sha256 = ? AND direction = 'received' AND state = 'arrived'
        LIMIT 1`,
    )
    .get(shareLocalId, filename, sha256) as Row | undefined;
  return Boolean(row);
}

/**
 * Move a document's base to a received send's hash when the copy now equals
 * it (L7). Answers the copy's hash, which callers reuse for the sync words.
 */
export async function settleDocumentBase(
  share: ShareRecord,
  doc: ShareDocumentRecord,
  now: number,
): Promise<{ sha256: string; size: number } | null> {
  const copy = await readCopyHash(share, doc);
  if (copy && copy.sha256 !== doc.baseSha256 && receivedWithHash(share.localId, doc.filename, copy.sha256)) {
    await setShareDocumentBase(share.localId, doc.filename, copy.sha256, now);
  }
  return copy;
}
