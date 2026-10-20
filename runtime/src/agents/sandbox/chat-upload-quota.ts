import fs from "node:fs/promises";
import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../../sessions/inbound-media-dir.js";
import { resolveAgentConfig } from "../agent-scope.js";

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
 * WHAT COUNTS. The files in the chats' own folders, `media/inbound/<chat>/`.
 * The flat files directly in `media/inbound/` are the shared folder's legacy,
 * written before the folders were per chat: nothing adds to them any more, so
 * they cannot grow, and counting them would refuse every upload on a busy agent
 * the moment this shipped.
 *
 * WHY A FILE COUNT AS WELL. Bytes alone let a visitor send thousands of tiny
 * files: each one re-uploads the workspace into the jail, the content signature
 * walks them all at every session start, and `sandbox_search` lists at most
 * `FILE_SCAN_CAP` (2,000) files, so enough of them would crowd the agent's own
 * knowledge out of its search. 500 keeps well clear of that cap.
 *
 * NOTHING IS EVER DELETED HERE. A full agent refuses new files until the owner
 * clears some out; which files may go, and when, is the owner's call.
 */

/** The default ceiling for one jailed agent's chat uploads, in MB. `sandbox.uploadQuotaMb` overrides it. */
export const DEFAULT_CHAT_UPLOAD_QUOTA_MB = 512;

/** The most files one jailed agent's chats may leave, over all its chats. */
export const CHAT_UPLOAD_MAX_FILES = 500;

const MB = 1024 * 1024;

export type ChatUploadLimits = { maxBytes: number; maxFiles: number };

export type ChatUploadUsage = { bytes: number; files: number };

export type ChatUploadRefusal = {
  reason: "bytes" | "files";
  used: ChatUploadUsage;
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
  return { maxBytes: quotaMb * MB, maxFiles: CHAT_UPLOAD_MAX_FILES };
}

/**
 * The refusal for one more file of `incomingBytes`, or null when it fits.
 * Pure: the caller measures, decides here, and copies only on null.
 */
export function decideChatUpload(
  used: ChatUploadUsage,
  incomingBytes: number,
  limits: ChatUploadLimits,
): ChatUploadRefusal | null {
  if (used.files + 1 > limits.maxFiles) {
    return { reason: "files", used, limits };
  }
  if (used.bytes + incomingBytes > limits.maxBytes) {
    return { reason: "bytes", used, limits };
  }
  return null;
}

/**
 * What the chats' own folders under `<workspaceDir>/media/inbound/` hold now.
 * Regular files only: a symlink is neither followed nor counted, and the flat
 * legacy files beside the folders are left out (see the header).
 */
export async function measureChatUploads(workspaceDir: string): Promise<ChatUploadUsage> {
  const usage: ChatUploadUsage = { bytes: 0, files: 0 };
  const inboundDir = path.join(workspaceDir, ...INBOUND_MEDIA_RELATIVE_DIR.split("/"));
  for (const entry of await readDirOrEmpty(inboundDir)) {
    if (entry.isDirectory()) {
      await addDirectory(path.join(inboundDir, entry.name), usage);
    }
  }
  return usage;
}

async function addDirectory(dir: string, usage: ChatUploadUsage): Promise<void> {
  for (const entry of await readDirOrEmpty(dir)) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await addDirectory(abs, usage);
    } else if (entry.isFile()) {
      const stat = await fs.lstat(abs).catch(() => null);
      if (stat?.isFile()) {
        usage.bytes += stat.size;
        usage.files += 1;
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
