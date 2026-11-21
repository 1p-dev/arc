import fs from "node:fs/promises";
import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../../sessions/inbound-media-dir.js";
import { removeTreeAt } from "../../workspaces/pinned-tree.js";
import { readAgentJailStatus } from "../policy/local-resource-principal.js";
import { resolveAgentWorkspaceDirSync } from "../registry/agent-workspace.js";
import { hasNoLinkOnTheWay } from "./chat-folder-links.js";
import { CHAT_OPERATOR_COPIES_FOLDER, chatUploadFolderNamer, isChatFolderName } from "./chat-folder-name.js";
import { withChatFoldersOf } from "./chat-folder-queue.js";
import { CHAT_FOLDER_ROOTS } from "./chat-upload-quota.js";

/**
 * Deleting a jailed chat's own folders (operator ruling of 2026-10-20).
 *
 * A jailed agent's chat keeps what it was sent in two folders of the agent's
 * workspace, named by the chat's digest (`chat-folder-name.ts`): its uploads
 * and transcripts under `media/inbound/<chat>/`, and the file sets paired
 * instances sent it under `inbox/<chat>/`. They go when the chat is deleted for
 * good (`deleteJailedChatUploads`, from `sessions.delete`), and when an upload
 * needs the room and the chat is among the least recently active
 * (`chat-upload-eviction.ts`), which keeps the operator's own copies in the
 * chat's `operator/` subfolder: the operator's chat history names them. Moving a chat to Trash deletes nothing: Trash
 * can be undone, and the chat comes back with its files.
 *
 * WHAT MAY GO, and nothing else:
 *  - only `media/inbound/<digest>/` and `inbox/<digest>/`, where the digest
 *    has the exact shape of a chat's folder name; anything else asked for is
 *    refused, so a caller's mistake cannot widen into a parent folder;
 *  - only while neither root, nor a folder on the way to it, nor the chat's
 *    folder itself is a link (`hasNoLinkOnTheWay`): a link would carry the
 *    deletion wherever it points. Every root is checked before either is
 *    touched, so a refusal deletes nothing;
 *  - inside the folder, the held walk (`removeTreeAt`, #152) removes a link as
 *    a link and never follows it, even one swapped in for a folder mid-walk,
 *    so a link planted in the folder costs only the link;
 *  - no digest, no deletion: an instance that cannot compute the chat's folder
 *    name (no identity) deletes nothing, and says so.
 *
 * Only the host can plant a link here (the jail's copy is one-way), and the
 * check is `lstat`s just before the `rm`. What remains between the two is the
 * host racing itself, and even then the reach is a folder named by this
 * chat's digest.
 *
 * ONE AT A TIME. Every writer into a workspace's chat folders, eviction and
 * deletion run one at a time (`withChatFoldersOf`, `chat-folder-queue.ts`), so
 * a deletion never removes a file a writer is placing.
 */

export { withChatFoldersOf };

export type ChatFolderRemoval =
  | { ok: true; removed: number }
  | { ok: false; reason: "not-a-chat-folder" | "linked" | "failed"; root?: string; code?: string };

/**
 * Delete one chat's folders under both roots, or nothing (see the header).
 * `removed` counts the roots that held the folder. Never throws. The caller
 * holds `withChatFoldersOf`.
 */
export async function removeChatFolder(
  workspaceDir: string,
  chatFolder: string,
  options: {
    /**
     * An eviction: the operator's own copies (`media/inbound/<chat>/operator/`,
     * `CHAT_OPERATOR_COPIES_FOLDER`) stay, and everything else of the chat's
     * goes. Only a real directory by that name is kept; a link by it goes as a
     * link.
     */
    keepOperatorCopies?: boolean;
  } = {},
): Promise<ChatFolderRemoval> {
  if (!isChatFolderName(chatFolder)) {
    return { ok: false, reason: "not-a-chat-folder" };
  }
  for (const root of CHAT_FOLDER_ROOTS) {
    if (!(await hasNoLinkOnTheWay(workspaceDir, `${root}/${chatFolder}`))) {
      return { ok: false, reason: "linked", root };
    }
  }
  let removed = 0;
  for (const root of CHAT_FOLDER_ROOTS) {
    const target = path.join(workspaceDir, ...root.split("/"), chatFolder);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat) {
      continue;
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: "linked", root };
    }
    try {
      if (options.keepOperatorCopies && root === INBOUND_MEDIA_RELATIVE_DIR) {
        await removeAllButOperatorCopies(target, workspaceDir);
      } else {
        await removeTreeAt(target, workspaceDir);
      }
      removed += 1;
    } catch (error) {
      return { ok: false, reason: "failed", root, code: (error as NodeJS.ErrnoException).code ?? "error" };
    }
  }
  return { ok: true, removed };
}

/** Everything in a chat's upload folder but the operator's copies; the folder itself only when nothing is kept. */
async function removeAllButOperatorCopies(chatDir: string, workspaceDir: string): Promise<void> {
  const kept = await fs.lstat(path.join(chatDir, CHAT_OPERATOR_COPIES_FOLDER)).catch(() => null);
  if (!kept?.isDirectory()) {
    await removeTreeAt(chatDir, workspaceDir);
    return;
  }
  for (const name of await fs.readdir(chatDir)) {
    if (name !== CHAT_OPERATOR_COPIES_FOLDER) {
      await removeTreeAt(path.join(chatDir, name), workspaceDir);
    }
  }
}

/**
 * A chat of `agentId` is gone for good: delete its folders. `sessionKeys` are
 * every spelling the chat went by (its canonical key and any legacy one); each
 * names its own folder.
 *
 * Only for an agent the registration says is jailed: an agent whose status
 * cannot be read keeps its files, since a deletion cannot be undone (the
 * reading `jailed-timers.ts` takes for the same reason). Best effort: a chat's
 * deletion never waits on, or fails for, its files. Logged by the chat's
 * digest, never its session key.
 *
 * A CHAT RECREATED MEANWHILE KEEPS ITS FOLDERS (cleanup review, note 1). A
 * visitor's next message can bring the same key back, and place a file, between
 * the session going and this running. So, in the folders' turn, before anything
 * goes: when the chat is live again (`isLiveAgain`, the session store asked
 * afresh) nothing is deleted, and a folder holding any file newer than
 * `deletedAt`, when the deletion began, is kept. Files the old chat left in a
 * kept folder stay with the new one under the same key; eviction can take them
 * later.
 */
export async function deleteJailedChatUploads(params: {
  cfg?: PlayerOneConfig;
  agentId: string;
  sessionKeys: readonly string[];
  /** When the deletion began, in ms since the epoch. */
  deletedAt: number;
  /** Does a session hold one of `sessionKeys` again? A throw is a yes. */
  isLiveAgain?: () => boolean;
}): Promise<void> {
  const log = getTaggedLogger("sandbox-uploads");
  try {
    if (readAgentJailStatus(params.agentId) !== "jailed") {
      return;
    }
    const keys = params.sessionKeys.map((key) => key.trim()).filter(Boolean);
    if (keys.length === 0) {
      return;
    }
    const name = chatUploadFolderNamer();
    if (!name) {
      log.warn(
        { evt: "chat-uploads-kept", agent: params.agentId, reason: "no-identity" },
        "a jailed agent's chat was deleted, but this instance cannot name its folder; its files stay",
      );
      return;
    }
    const folders = [...new Set(keys.map(name))];
    const workspaceDir = resolveAgentWorkspaceDirSync(params.agentId, { config: params.cfg });
    await withChatFoldersOf(workspaceDir, async () => {
      if (isLiveAgain(params.isLiveAgain)) {
        log.info(
          { evt: "chat-uploads-kept", agent: params.agentId, reason: "recreated" },
          "a deleted chat is live again under the same key; its files stay with it",
        );
        return;
      }
      for (const folder of folders) {
        if ((await newestChatFileMs(workspaceDir, folder)) > params.deletedAt) {
          log.info(
            { evt: "chat-uploads-kept", agent: params.agentId, folder, reason: "recreated" },
            "a deleted chat's folder took a new file while it was being deleted; its files stay",
          );
          continue;
        }
        const removal = await removeChatFolder(workspaceDir, folder);
        if (!removal.ok) {
          log.warn(
            {
              evt: "chat-uploads-kept",
              agent: params.agentId,
              folder,
              reason: removal.reason,
              root: removal.root,
              code: removal.code,
            },
            "a jailed agent's chat was deleted, but its folder could not be deleted safely; its files stay",
          );
        } else if (removal.removed > 0) {
          log.info(
            { evt: "chat-uploads-deleted", agent: params.agentId, folder },
            "a deleted chat's files went with it",
          );
        }
      }
    });
  } catch (error) {
    log.warn(
      {
        evt: "chat-uploads-kept",
        agent: params.agentId,
        reason: "error",
        code: (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.name : "error"),
      },
      "a jailed agent's chat was deleted, but its files could not be; they stay",
    );
  }
}

function isLiveAgain(ask: (() => boolean) | undefined): boolean {
  try {
    return ask?.() ?? false;
  } catch {
    return true;
  }
}

/**
 * When the newest file in a chat's folders, under both roots, was last
 * written, in ms; 0 for none. Walked without following a link.
 */
export async function newestChatFileMs(workspaceDir: string, chatFolder: string): Promise<number> {
  let newest = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        const stat = await fs.lstat(abs).catch(() => null);
        newest = Math.max(newest, stat?.mtimeMs ?? 0);
      }
    }
  };
  for (const root of CHAT_FOLDER_ROOTS) {
    await walk(path.join(workspaceDir, ...root.split("/"), chatFolder));
  }
  return newest;
}
