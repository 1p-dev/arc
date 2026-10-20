import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { hasNoLinkOnTheWay } from "../../agents/sandbox/chat-folder-links.js";
import { withChatFoldersOf } from "../../agents/sandbox/chat-folder-queue.js";
import { admitChatUpload } from "../../agents/sandbox/chat-upload-eviction.js";
import type { ChatUploadLimits, ChatUploadRefusal } from "../../agents/sandbox/chat-upload-quota.js";
import { copyFileWithinRoot } from "../../infra/fs-safe.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";

/**
 * Put one received file into a folder of a workspace, and say where it went.
 *
 * Shared by the two steps that copy a message's files: the workspace import
 * that gives the message its manifest (`inbound-media-attachments.ts`) and the
 * sandbox staging that gives a jailed run its path (`stage-sandbox-media.ts`).
 * For a jailed chat both write the same file to the same folder, so the second
 * finds the first's copy and adds nothing, and the quota is charged once.
 *
 * NAMES. The given name is used when it is free, or when the file already there
 * is this same file (a retried turn, or the other step). Any other file already
 * holding the name keeps it, and this one takes the next free `<name>-<n>`, so a
 * reference can never point at somebody else's file.
 *
 * QUOTA. With `limits` (a jailed agent's chat, `chat-upload-quota.ts`), a new
 * copy is admitted only when the chat's own folders and the agent's chat
 * folders together both still have room for it, the latter after evicting
 * the least recently active other chats' folders if that makes room
 * (`chat-upload-eviction.ts`).
 * The measure, the decision and the copy run one at a time per workspace, and
 * never beside an eviction or a deleted chat's folders going
 * (`withChatFoldersOf`), so two uploads arriving together cannot both take the
 * last of the room. A refusal is a value, never a throw, and is logged once
 * here. Every jailed chat's placement takes the same turn, the operator's
 * web-upload copy (no quota) included.
 */
export type PlaceInboundFileParams = {
  source: string;
  /** The workspace root: the copy stays inside it (`copyFileWithinRoot`). */
  workspaceDir: string;
  /** Workspace-relative posix folder the file goes to. */
  relativeDir: string;
  /** The name to try first. Default: the source's own. */
  fileName?: string;
  maxBytes: number;
  /** A jailed chat's quota, with the agent it is charged to (for the log line). */
  quota?: { limits: ChatUploadLimits; agentId: string };
  /**
   * A jailed chat's placement, with or without a quota: it runs in the
   * workspace's chat-folder queue (`agents/sandbox/chat-folder-queue.ts`), and
   * refuses (code `ELINKEDFOLDER`) when a folder on the way to `relativeDir`
   * is a link, rather than write wherever it points
   * (`agents/sandbox/chat-folder-links.ts`).
   */
  refuseLinkedFolders?: boolean;
};

export type PlaceInboundFileResult = { ok: true; relativePath: string } | { ok: false; refusal: ChatUploadRefusal };

/** How many `<name>-<n>` alternatives to try before giving a file up. */
const MAX_NAME_ATTEMPTS = 50;

export async function placeInboundFile(params: PlaceInboundFileParams): Promise<PlaceInboundFileResult> {
  if (!params.quota && !params.refuseLinkedFolders) {
    return await placeUnderFreeName(params);
  }
  return await withChatFoldersOf(params.workspaceDir, async () => await placeUnderFreeName(params));
}

async function placeUnderFreeName(params: PlaceInboundFileParams): Promise<PlaceInboundFileResult> {
  if (params.refuseLinkedFolders && !(await hasNoLinkOnTheWay(params.workspaceDir, params.relativeDir))) {
    throw Object.assign(new Error("a folder on the way to the chat's folder is a link"), { code: "ELINKEDFOLDER" });
  }
  const parsed = path.parse(params.fileName ?? path.basename(params.source));
  const dir = path.join(params.workspaceDir, ...params.relativeDir.split("/"));
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
    const name = attempt === 0 ? parsed.base : `${parsed.name}-${attempt}${parsed.ext}`;
    const relativePath = path.posix.join(params.relativeDir, name);
    const existing = await fs.lstat(path.join(dir, name)).catch(() => null);
    if (!existing) {
      const refusal = params.quota ? await refuseOverQuota(params) : null;
      if (refusal) {
        return { ok: false, refusal };
      }
      await copyFileWithinRoot({
        sourcePath: params.source,
        rootDir: params.workspaceDir,
        relativePath,
        maxBytes: params.maxBytes,
        rejectSourceHardlinks: true,
      });
      return { ok: true, relativePath };
    }
    if (existing.isFile() && (await isSameContent(params.source, path.join(dir, name), existing.size))) {
      return { ok: true, relativePath };
    }
  }
  throw Object.assign(new Error("no free name in the inbound media folder"), { code: "ENAMECLASH" });
}

async function refuseOverQuota(params: PlaceInboundFileParams): Promise<ChatUploadRefusal | null> {
  const { limits, agentId } = params.quota!;
  const incomingBytes = (await fs.stat(params.source)).size;
  // The folder a placement writes to is the chat's own: `media/inbound/<chat>`.
  const chatFolder = path.posix.basename(params.relativeDir);
  // Room is made first, by evicting the least recently active chats' folders,
  // when that is what it takes (`chat-upload-eviction.ts`).
  const refusal = await admitChatUpload({
    workspaceDir: params.workspaceDir,
    agentId,
    chatFolder,
    incomingBytes,
    limits,
  });
  if (refusal) {
    // No file name, no session key: the folder is the chat's digest. Once per
    // agent and reason in five minutes, because a full agent refuses every
    // file a visitor's script sends and one line says it.
    getTaggedLogger("sandbox-uploads").infoDedup(
      {
        evt: "chat-upload-refused",
        sig: `${agentId}:${refusal.reason}`,
        agent: agentId,
        reason: refusal.reason,
        folder: chatFolder,
        usedBytes: refusal.used.agent.bytes,
        usedFiles: refusal.used.agent.files,
        chatBytes: refusal.used.chat.bytes,
        chatFiles: refusal.used.chat.files,
        incomingBytes,
        maxBytes: limits.maxBytes,
        maxFiles: limits.maxFiles,
        chatMaxBytes: limits.perChat.maxBytes,
        chatMaxFiles: limits.perChat.maxFiles,
      },
      "a jailed agent's upload quota, or one chat's share of it, is full; the file stays out of its workspace and its jail",
    );
  }
  return refusal;
}

async function isSameContent(source: string, target: string, targetSize: number): Promise<boolean> {
  if ((await fs.stat(source)).size !== targetSize) {
    return false;
  }
  const [left, right] = await Promise.all([sha256(source), sha256(target)]);
  return left === right;
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}
