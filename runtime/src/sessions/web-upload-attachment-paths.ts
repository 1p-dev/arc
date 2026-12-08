import fs from "node:fs/promises";
import path from "node:path";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { hasNoLinkOnTheWay } from "../agents/sandbox/chat-folder-links.js";
import { chatOperatorCopiesRelativeDir } from "../agents/sandbox/chat-uploads.js";
import { resolveRunWorkspaceDir } from "../agents/workspace-run.js";
import { relativeWithin } from "../canon/paths.js";
import type { PlayerOneConfig } from "../config/config.js";
import { containedPath } from "./chat-attachment-files.js";
import { extractAttachmentManifestFromText } from "./chat-attachment-manifest-codec.js";
import { WEB_CHAT_UPLOADS_DIR } from "./inbound-media-dir.js";

async function isReallyUnder(dir: string, file: string): Promise<boolean> {
  const [realDir, realFile] = await Promise.all([fs.realpath(dir), fs.realpath(file)]).catch(() => [null, null]);
  return realDir !== null && realFile !== null && Boolean(relativeWithin(realDir, realFile, { realpath: false }));
}

async function resolveVerifiedUploadFile(
  workspaceDir: string,
  allowedRelativeDirs: readonly string[],
  rawPath: string,
): Promise<string | null> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("~")) {
    return null;
  }
  const slashPath = trimmed.replace(/\\/g, "/");
  // Refuse absolute POSIX/Windows/drive-letter paths outright.
  if (path.isAbsolute(trimmed) || path.posix.isAbsolute(slashPath) || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  const normalized = path.posix.normalize(slashPath);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  const matchedDir = allowedRelativeDirs.find((dir) => Boolean(relativeWithin(dir, normalized, { realpath: false })));
  if (!matchedDir) {
    return null;
  }
  const candidate = containedPath(workspaceDir, normalized);
  if (!candidate) {
    return null;
  }
  const stat = await fs.lstat(candidate).catch(() => null);
  if (!stat?.isFile()) {
    return null;
  }
  if (!(await hasNoLinkOnTheWay(workspaceDir, matchedDir))) {
    return null;
  }
  const uploadRootAbs = path.join(workspaceDir, matchedDir);
  if (!(await isReallyUnder(uploadRootAbs, candidate))) {
    return null;
  }
  return fs.realpath(candidate).catch(() => null);
}

/**
 * Resolve verified web-upload attachment paths for an owner's `chat.send` so
 * an outside turn (for example, the operator uploading into a refused contact
 * or group chat) may `read` ONLY those uploaded files and nothing else.
 *
 * Security invariants:
 * - Returns `[]` unless `ownerConnection` is true (verified from server-side
 *   connection owner authority, never client-declared `client.id` alone).
 * - Keeps ONLY relative paths that exist as regular files, have no symlink on
 *   the way to the workspace's uploads folder, and resolve (`realpath`) strictly
 *   inside the chat workspace's uploads folder (`attachments/`, or for a jailed
 *   chat the server-placed `media/inbound/<chat>/operator/` folder).
 * - Never grants an arbitrary absolute path, `~` path, traversal path, symlink
 *   escaping uploads, or non-existent file.
 */
export async function resolveVerifiedWebUploadAttachmentPaths(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  message: string;
  ownerConnection: boolean;
  workspaceDir?: string;
}): Promise<string[]> {
  if (!params.ownerConnection) {
    return [];
  }
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey || !params.message.includes("<chat-attachments>")) {
    return [];
  }
  const extracted = extractAttachmentManifestFromText(params.message);
  if (extracted.attachments.length === 0) {
    return [];
  }
  let workspaceDir = params.workspaceDir?.trim();
  if (!workspaceDir) {
    try {
      workspaceDir = resolveRunWorkspaceDir({
        workspaceDir: undefined,
        sessionKey,
        config: params.cfg,
      }).workspaceDir;
    } catch {
      return [];
    }
  }
  if (!workspaceDir) {
    return [];
  }
  const agentId = resolveSessionAgentId({ sessionKey, config: params.cfg });
  const jailed = isAgentJailed(agentId);
  const allowedRelativeDirs: string[] = [];
  if (jailed) {
    const chatDir = chatOperatorCopiesRelativeDir(sessionKey);
    if (chatDir) {
      allowedRelativeDirs.push(chatDir);
    }
  } else {
    allowedRelativeDirs.push(WEB_CHAT_UPLOADS_DIR);
  }
  if (allowedRelativeDirs.length === 0) {
    return [];
  }
  const verified = new Set<string>();
  for (const ref of extracted.attachments) {
    const resolved = await resolveVerifiedUploadFile(workspaceDir, allowedRelativeDirs, ref.path);
    if (resolved) {
      verified.add(resolved);
    }
  }
  return [...verified];
}
