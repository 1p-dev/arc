import fs from "node:fs/promises";
import path from "node:path";
import { A2A_TRANSFER_INBOX_FOLDER } from "../../a2a/files/transfer-inbox-folder.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../../sessions/inbound-media-dir.js";
import { resolveAgentConfig } from "../agent-scope.js";
import { CHAT_OPERATOR_COPIES_FOLDER, isChatFolderName } from "./chat-folder-name.js";

/**
 * How much a jailed agent's chats may leave in its workspace (audit item A4,
 * operator approval of 2026-10-20).
 *
 * Every file a stranger sends a public agent is copied into the agent's own
 * workspace and from there into its jail, so without a ceiling one visitor
 * with a script fills the disk, and every upload also makes the next turn
 * re-upload the whole workspace into the jail (`ssh-backend.ts`). The ceiling
 * is per agent, over all of its chats' folders together, because the disk and
 * the jail copy are per agent.
 *
 * WHAT COUNTS. The files in the chats' own folders: their uploads,
 * `media/inbound/<chat>/`, and the file sets paired instances sent them,
 * `inbox/<chat>/`. Not the operator's own copies in a chat's `operator/`
 * subfolder (`CHAT_OPERATOR_COPIES_FOLDER`): the operator is not a visitor,
 * and those are never evicted, so counting them would only let them crowd the
 * visitors out. A set is counted but not refused here: the transfer has its
 * own admission, and only a channel upload is placed through this quota. What
 * sits beside the chats' folders is legacy from before they were per chat (the
 * shared upload folder's flat files, the shared inbox's sets): nothing adds to
 * it any more, so it cannot grow, and counting it would refuse every upload on
 * a busy agent the moment this shipped.
 *
 * ONE CHAT, A QUARTER (A4 review, note 2). Without a share of its own, one
 * visitor could fill the agent's whole quota and every other visitor's files
 * would be refused until the owner cleared some out. A chat may hold at most a
 * quarter of the agent's bytes and files, so it takes four chats to fill it.
 *
 * WHY A FILE COUNT AS WELL. Bytes alone let a visitor send thousands of tiny
 * files: each one re-uploads the workspace into the jail, the content signature
 * walks them all at every session start, and `sandbox_search` lists at most
 * `FILE_SCAN_CAP` (2,000) files, so enough of them would crowd the agent's own
 * knowledge out of its search. 500 keeps well clear of that cap.
 *
 * MAKING ROOM (operator ruling of 2026-10-20). An upload that would pass the
 * agent's ceiling first evicts the folders of the agent's least recently
 * active chats, oldest first, never the uploading chat's own
 * (`chat-upload-eviction.ts`); only when that cannot make room is it refused.
 * A chat over its own quarter is refused at once: evicting other chats gives
 * it nothing. A deleted chat's folders go with it (`chat-upload-cleanup.ts`).
 * Nothing beside the chats' folders is ever deleted: what was there before
 * them is the owner's to clear.
 */

/** The default ceiling for one jailed agent's chat uploads, in MB. `sandbox.uploadQuotaMb` overrides it. */
export const DEFAULT_CHAT_UPLOAD_QUOTA_MB = 512;

/** The most files one jailed agent's chats may leave, over all its chats. */
export const CHAT_UPLOAD_MAX_FILES = 500;

/** One chat may hold at most this fraction of its agent's bytes and files. */
export const CHAT_UPLOAD_CHAT_SHARE = 1 / 4;

const MB = 1024 * 1024;

/**
 * Where a chat's own folders sit, one per root: its uploads and transcripts
 * under `media/inbound/<chat>/`, the sets paired instances sent it under
 * `inbox/<chat>/`.
 */
export const CHAT_FOLDER_ROOTS: readonly string[] = [INBOUND_MEDIA_RELATIVE_DIR, A2A_TRANSFER_INBOX_FOLDER];

export type ChatUploadUsage = { bytes: number; files: number };

/** What one chat's folders hold, and when the newest of its files arrived (0 for none). */
export type ChatFolderUsage = ChatUploadUsage & { newestMs: number };

export type ChatUploadLimits = {
  maxBytes: number;
  maxFiles: number;
  /** The most one chat may hold: `CHAT_UPLOAD_CHAT_SHARE` of the above. */
  perChat: { maxBytes: number; maxFiles: number };
};

/** What the agent's chats hold together, and what the one chat holds. */
export type ChatUploadMeasure = { agent: ChatUploadUsage; chat: ChatUploadUsage };

export type ChatUploadRefusal = {
  reason: "bytes" | "files" | "chat-bytes" | "chat-files";
  used: ChatUploadMeasure;
  limits: ChatUploadLimits;
};

/**
 * The limits for one agent: its own `sandbox.uploadQuotaMb`, else the
 * instance default's, else `DEFAULT_CHAT_UPLOAD_QUOTA_MB`. The agent's own
 * block wins and the default fills an absence, the precedence every other
 * sandbox setting has (`resolveSandboxConfigForAgent`). The schema admits only
 * a positive integer, so the value is not validated again here.
 */
export function resolveChatUploadLimits(cfg: PlayerOneConfig | undefined, agentId: string): ChatUploadLimits {
  const own = cfg ? resolveAgentConfig(cfg, agentId)?.sandbox?.uploadQuotaMb : undefined;
  const quotaMb = own ?? cfg?.agents?.defaults?.sandbox?.uploadQuotaMb ?? DEFAULT_CHAT_UPLOAD_QUOTA_MB;
  const maxBytes = quotaMb * MB;
  return {
    maxBytes,
    maxFiles: CHAT_UPLOAD_MAX_FILES,
    perChat: {
      maxBytes: Math.floor(maxBytes * CHAT_UPLOAD_CHAT_SHARE),
      maxFiles: Math.floor(CHAT_UPLOAD_MAX_FILES * CHAT_UPLOAD_CHAT_SHARE),
    },
  };
}

/**
 * The refusal for one more file of `incomingBytes`, or null when it fits.
 * Pure: the caller measures, decides here, and copies only on null.
 */
export function decideChatUpload(
  used: ChatUploadMeasure,
  incomingBytes: number,
  limits: ChatUploadLimits,
): ChatUploadRefusal | null {
  const reason =
    used.chat.files + 1 > limits.perChat.maxFiles
      ? "chat-files"
      : used.chat.bytes + incomingBytes > limits.perChat.maxBytes
        ? "chat-bytes"
        : used.agent.files + 1 > limits.maxFiles
          ? "files"
          : used.agent.bytes + incomingBytes > limits.maxBytes
            ? "bytes"
            : null;
  return reason ? { reason, used, limits } : null;
}

/**
 * What the chats' own folders hold now, all of them and `chatFolder`'s alone,
 * under both roots. Regular files only: a symlink is neither followed nor
 * counted, and nothing beside the chats' folders is (see the header).
 */
export async function measureChatUploads(workspaceDir: string, chatFolder: string): Promise<ChatUploadMeasure> {
  return chatUploadMeasureOf(await measureChatFolders(workspaceDir), chatFolder);
}

/** The agent's and one chat's totals, from what each chat's folders hold. */
export function chatUploadMeasureOf(
  folders: ReadonlyMap<string, ChatUploadUsage>,
  chatFolder: string,
): ChatUploadMeasure {
  const measure: ChatUploadMeasure = { agent: { bytes: 0, files: 0 }, chat: { bytes: 0, files: 0 } };
  for (const [folder, usage] of folders) {
    measure.agent.bytes += usage.bytes;
    measure.agent.files += usage.files;
    if (folder === chatFolder) {
      measure.chat = { bytes: usage.bytes, files: usage.files };
    }
  }
  return measure;
}

/**
 * What each chat's folders hold, by the chat's folder name, its two roots
 * together. Counted as `measureChatUploads` counts.
 */
export async function measureChatFolders(workspaceDir: string): Promise<Map<string, ChatFolderUsage>> {
  const folders = new Map<string, ChatFolderUsage>();
  for (const root of CHAT_FOLDER_ROOTS) {
    const rootDir = path.join(workspaceDir, ...root.split("/"));
    for (const entry of await readDirOrEmpty(rootDir)) {
      if (!entry.isDirectory() || !isChatFolderName(entry.name)) {
        continue;
      }
      const usage = folders.get(entry.name) ?? { bytes: 0, files: 0, newestMs: 0 };
      // The operator's own copies are not the chat's to count (see the header).
      const skip = root === INBOUND_MEDIA_RELATIVE_DIR ? CHAT_OPERATOR_COPIES_FOLDER : undefined;
      await addDirectory(path.join(rootDir, entry.name), usage, skip);
      folders.set(entry.name, usage);
    }
  }
  return folders;
}

async function addDirectory(dir: string, usage: ChatFolderUsage, skipDirectory?: string): Promise<void> {
  for (const entry of await readDirOrEmpty(dir)) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== skipDirectory) {
        await addDirectory(abs, usage);
      }
    } else if (entry.isFile()) {
      const stat = await fs.lstat(abs).catch(() => null);
      if (stat?.isFile()) {
        usage.bytes += stat.size;
        usage.files += 1;
        usage.newestMs = Math.max(usage.newestMs, stat.mtimeMs);
      }
    }
  }
}

async function readDirOrEmpty(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
