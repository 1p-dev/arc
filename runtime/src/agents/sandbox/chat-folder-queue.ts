import { realpathSync } from "node:fs";
import path from "node:path";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";

/**
 * One at a time per workspace: everything that writes into, measures, evicts
 * from or deletes a jailed agent's chat folders (`media/inbound/<chat>/`,
 * `inbox/<chat>/`). A visitor's upload and the quota it is measured against,
 * the operator's web-upload copy, a long voice-note transcript, a set a paired
 * instance sends, an eviction and a deleted chat's folders going: none runs
 * beside another in the same workspace, so an eviction or a deletion never
 * removes a file a writer has just placed and a manifest already names.
 *
 * A leaf, so the writers in `a2a/`, `media-understanding/` and `sessions/` can
 * share it without importing the rules that use it.
 */

const chatFolderQueue = new KeyedAsyncQueue();

/**
 * Run `task` while nothing else touches this workspace's chat folders. Not
 * reentrant: a task must not ask again.
 *
 * Keyed by the workspace's real path, so two spellings of one workspace (one
 * through a link) still exclude each other; a workspace that does not exist
 * yet is keyed as spelled.
 */
export async function withChatFoldersOf<T>(workspaceDir: string, task: () => Promise<T>): Promise<T> {
  return await chatFolderQueue.enqueue(chatFolderQueueKey(workspaceDir), task);
}

function chatFolderQueueKey(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}
