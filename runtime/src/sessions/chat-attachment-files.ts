/**
 * The attachment-path seam: turning a chat message's attachment manifest
 * reference into a real file on this machine, and back again on another one.
 *
 * A user message carries its uploads as a `<chat-attachments>` manifest of
 * `{ workspaceId, path }` references (see `chat-attachment-manifest.ts`); the
 * bytes live inside that workspace. Nothing else in the runtime needed to
 * resolve one to an absolute path outside a live turn, so a chat could not be
 * packed with its uploads. This is the one place that does it, and it refuses
 * a path that escapes its workspace rather than trusting the manifest.
 *
 * Both directions go through `workspaceGet`, never a hardcoded root: the same
 * workspace is at a different absolute path on k8s and on bare metal, and an
 * archive that recorded one of them would restore into nothing.
 */

import * as nodePath from "path";
import { workspaceGet } from "../workspaces/manager.js";
import type { ChatAttachmentManifestRef } from "./chat-attachment-manifest.js";

export type ResolvedChatAttachment = {
  ref: ChatAttachmentManifestRef;
  absolutePath: string;
};

/**
 * Resolve `ref` to an absolute path inside its workspace, or null when the
 * workspace is unknown here or the reference points outside it.
 *
 * Null is a normal answer, not an error: a chat can reference an upload whose
 * workspace has since been deleted, and an export that failed over one would
 * refuse to back up the conversation for a reason the operator cannot act on.
 */
export async function resolveChatAttachmentPath(ref: ChatAttachmentManifestRef): Promise<string | null> {
  const workspaceId = ref.workspaceId?.trim();
  const relative = ref.path?.trim();
  if (!workspaceId || !relative) {
    return null;
  }
  let workspace: Awaited<ReturnType<typeof workspaceGet>>;
  try {
    workspace = await workspaceGet(workspaceId);
  } catch {
    return null;
  }
  if (!workspace?.localPath) {
    return null;
  }
  return containedPath(workspace.localPath, relative);
}

/**
 * Resolve `relPath` under `root` and refuse anything that escapes it. Returns
 * null rather than throwing, because every caller here treats an unusable
 * reference as "skip this attachment", not as a failed export.
 */
export function containedPath(root: string, relPath: string): string | null {
  const base = nodePath.resolve(root);
  const absolute = nodePath.resolve(base, relPath);
  if (absolute !== base && !absolute.startsWith(`${base}${nodePath.sep}`)) {
    return null;
  }
  if (absolute === base) {
    return null;
  }
  return absolute;
}

/**
 * The archive path an attachment is packed at, under a chat's own directory.
 *
 * Keyed by workspace id and the workspace-relative path, so two uploads with
 * the same file name in different workspaces cannot collide, and so the
 * importer can map the workspace without re-reading the transcript.
 */
export function chatAttachmentArchivePath(chatSegment: string, ref: ChatAttachmentManifestRef): string {
  const relative = ref.path.split("\\").join("/").replace(/^\/+/, "");
  return `chats/${chatSegment}/attachments/${ref.workspaceId}/${relative}`;
}
