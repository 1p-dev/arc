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

export type VerifiedWorkspaceFilePath = {
  realRoot: string;
  realPath: string;
  relativePath: string;
};

async function isReallyUnder(dir: string, file: string): Promise<boolean> {
  const [realDir, realFile] = await Promise.all([fs.realpath(dir), fs.realpath(file)]).catch(() => [null, null]);
  return realDir !== null && realFile !== null && Boolean(relativeWithin(realDir, realFile, { realpath: false }));
}

/**
 * Verify that `rawPath` names an existing regular file strictly inside `workspaceDir` (and, when supplied,
 * strictly inside one of `allowedRelativeDirs`), with no symbolic link on the way or at the file itself.
 */
export async function resolveVerifiedWorkspaceFilePath(
  workspaceDir: string,
  rawPath: string,
  allowedRelativeDirs?: readonly string[],
): Promise<VerifiedWorkspaceFilePath | null> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("~")) {
    return null;
  }
  const slashPath = trimmed.replace(/\\/g, "/");
  // Refuse absolute POSIX/Windows/drive-letter paths outright.
  if (path.isAbsolute(trimmed) || path.posix.isAbsolute(slashPath) || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  if (slashPath.split("/").some((segment) => segment === "..")) {
    return null;
  }
  const normalized = path.posix.normalize(slashPath);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  let matchedDir: string | undefined;
  if (allowedRelativeDirs !== undefined) {
    matchedDir = allowedRelativeDirs.find((dir) => Boolean(relativeWithin(dir, normalized, { realpath: false })));
    if (!matchedDir) {
      return null;
    }
  }
  const candidate = containedPath(workspaceDir, normalized);
  if (!candidate) {
    return null;
  }
  const parentDir = path.posix.dirname(normalized);
  if (parentDir !== "." && !(await hasNoLinkOnTheWay(workspaceDir, parentDir))) {
    return null;
  }
  const stat = await fs.lstat(candidate).catch(() => null);
  if (!stat?.isFile()) {
    return null;
  }
  if (matchedDir) {
    const uploadRootAbs = path.join(workspaceDir, matchedDir);
    if (!(await isReallyUnder(uploadRootAbs, candidate))) {
      return null;
    }
  }
  const [realRoot, realPath] = await Promise.all([fs.realpath(workspaceDir), fs.realpath(candidate)]).catch(() => [
    null,
    null,
  ]);
  if (!realRoot || !realPath) {
    return null;
  }
  const expectedRealPath = path.resolve(realRoot, ...normalized.split("/"));
  if (realPath !== expectedRealPath) {
    return null;
  }
  const relativePath = relativeWithin(realRoot, realPath, { realpath: false });
  if (!relativePath) {
    return null;
  }
  return { realRoot, realPath, relativePath };
}

/**
 * Verify that `rawPath` names a regular file in a jailed chat's operator folder (`media/inbound/<chat>/operator/`),
 * or — before placement only — under `attachments/`, with no symbolic link on the way or at the file itself.
 */
export async function resolveVerifiedJailedChatUploadFile(params: {
  sessionKey?: string;
  workspaceDir: string;
  rawPath: string;
  allowPendingUpload?: boolean;
}): Promise<VerifiedWorkspaceFilePath | null> {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    if (!params.allowPendingUpload) {
      return null;
    }
    return await resolveVerifiedWorkspaceFilePath(params.workspaceDir, params.rawPath, [WEB_CHAT_UPLOADS_DIR]);
  }
  const chatDir = chatOperatorCopiesRelativeDir(sessionKey);
  if (!chatDir) {
    return null;
  }
  const allowedRelativeDirs = params.allowPendingUpload ? [WEB_CHAT_UPLOADS_DIR, chatDir] : [chatDir];
  return await resolveVerifiedWorkspaceFilePath(params.workspaceDir, params.rawPath, allowedRelativeDirs);
}

export type MissingWorkspaceFilePath = {
  realRoot: string;
  expectedPath: string;
  relativePath: string;
};

/**
 * Check whether `rawPath` is a safe workspace-relative path (optionally under
 * `allowedRelativeDirs`) whose existing parent directories have no symbolic
 * links and whose target file is specifically missing (`ENOENT`). Never matches
 * an existing symlink, directory, or inaccessible path.
 */
export async function resolveMissingWorkspaceFilePath(
  workspaceDir: string,
  rawPath: string,
  allowedRelativeDirs?: readonly string[],
): Promise<MissingWorkspaceFilePath | null> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("~")) {
    return null;
  }
  const slashPath = trimmed.replace(/\\/g, "/");
  if (path.isAbsolute(trimmed) || path.posix.isAbsolute(slashPath) || /^[a-zA-Z]:/.test(trimmed)) {
    return null;
  }
  if (slashPath.split("/").some((segment) => segment === "..")) {
    return null;
  }
  const normalized = path.posix.normalize(slashPath);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  if (
    allowedRelativeDirs !== undefined &&
    !allowedRelativeDirs.some((dir) => Boolean(relativeWithin(dir, normalized, { realpath: false })))
  ) {
    return null;
  }
  const candidate = containedPath(workspaceDir, normalized);
  if (!candidate) {
    return null;
  }
  const parentDir = path.posix.dirname(normalized);
  if (parentDir !== "." && !(await hasNoLinkOnTheWay(workspaceDir, parentDir))) {
    return null;
  }
  try {
    await fs.lstat(candidate);
    // File (or symlink/directory) exists: not a deleted file.
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      return null;
    }
  }
  const realRoot = await fs.realpath(workspaceDir).catch(() => null);
  if (!realRoot) {
    return null;
  }
  const expectedPath = path.resolve(realRoot, ...normalized.split("/"));
  if (relativeWithin(realRoot, expectedPath, { realpath: false }) !== normalized) {
    return null;
  }
  return { realRoot, expectedPath, relativePath: normalized };
}

export async function resolveMissingJailedChatUploadFile(params: {
  sessionKey: string;
  workspaceDir: string;
  rawPath: string;
  allowPendingUpload?: boolean;
}): Promise<MissingWorkspaceFilePath | null> {
  const chatDir = chatOperatorCopiesRelativeDir(params.sessionKey);
  if (!chatDir) {
    return null;
  }
  const allowedRelativeDirs = params.allowPendingUpload ? [chatDir, WEB_CHAT_UPLOADS_DIR] : [chatDir];
  return await resolveMissingWorkspaceFilePath(params.workspaceDir, params.rawPath, allowedRelativeDirs);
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
  const jailed = isAgentJailed(agentId, { sessionKey });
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
    const resolved = await resolveVerifiedWorkspaceFilePath(workspaceDir, ref.path, allowedRelativeDirs);
    if (resolved) {
      verified.add(resolved.realPath);
    }
  }
  return [...verified];
}
