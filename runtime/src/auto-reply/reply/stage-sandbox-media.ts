import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { assertSandboxPath } from "../../agents/sandbox-paths.js";
import { ensureSandboxWorkspaceForSession } from "../../agents/sandbox.js";
import { resolveJailedChatUploads, type JailedChatUploads } from "../../agents/sandbox/chat-uploads.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { logVerbose } from "../../globals.js";
import { copyFileWithinRoot, SafeOpenError } from "../../infra/fs-safe.js";
import { createManagedTempDir } from "../../infra/managed-temp.js";
import { normalizeScpRemoteHost, normalizeScpRemotePath } from "../../infra/scp-host.js";
import { isInboundPathAllowed, resolveIMessageRemoteAttachmentRoots } from "../../media/inbound-path-policy.js";
import { getMediaDir, MEDIA_MAX_BYTES } from "../../media/store.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../../sessions/inbound-media-dir.js";
import { CONFIG_DIR } from "../../utils.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import { placeInboundFile } from "./inbound-media-placement.js";

const STAGED_MEDIA_MAX_BYTES = MEDIA_MAX_BYTES;

export async function stageSandboxMedia(params: {
  ctx: MsgContext;
  sessionCtx: TemplateContext;
  cfg: PlayerOneConfig;
  sessionKey?: string;
  workspaceDir: string;
}) {
  const { ctx, sessionCtx, cfg, sessionKey, workspaceDir } = params;
  const hasPathsArray = Array.isArray(ctx.MediaPaths) && ctx.MediaPaths.length > 0;
  const rawPaths = resolveRawPaths(ctx);
  if (rawPaths.length === 0 || !sessionKey) {
    return;
  }

  const sandbox = await ensureSandboxWorkspaceForSession({
    config: cfg,
    sessionKey,
    workspaceDir,
  });

  // For remote attachments without sandbox, use ~/.1p/media (not agent workspace for privacy)
  const remoteMediaCacheDir = ctx.MediaRemoteHost ? path.join(CONFIG_DIR, "media", "remote-cache", sessionKey) : null;
  const effectiveWorkspaceDir = sandbox?.workspaceDir ?? remoteMediaCacheDir;
  if (!effectiveWorkspaceDir) {
    return;
  }

  await fs.mkdir(effectiveWorkspaceDir, { recursive: true });
  const remoteAttachmentRoots = resolveIMessageRemoteAttachmentRoots({
    cfg,
    accountId: ctx.AccountId,
  });

  // A jailed agent's chat stages into its own folder under the agent's quota;
  // every other sandbox keeps the shared folder (`agents/sandbox/chat-uploads.ts`).
  const agentId = resolveSessionAgentId({ sessionKey, config: cfg });
  const jailedChat = sandbox ? resolveJailedChatUploads({ cfg, agentId, sessionKey }) : null;

  const usedNames = new Set<string>();
  const staged = new Map<string, string>(); // absolute source -> relative sandbox path

  for (const raw of rawPaths) {
    const source = resolveAbsolutePath(raw);
    if (!source || staged.has(source)) {
      continue;
    }
    const allowed = await isAllowedSourcePath({
      source,
      mediaRemoteHost: ctx.MediaRemoteHost,
      remoteAttachmentRoots,
    });
    if (!allowed) {
      continue;
    }
    const fileName = allocateStagedFileName(source, usedNames);
    if (!fileName) {
      continue;
    }
    if (jailedChat) {
      const stagedPath = await stageIntoJailedChat({
        source,
        fileName,
        mediaRemoteHost: ctx.MediaRemoteHost,
        workspaceDir: effectiveWorkspaceDir,
        jailedChat,
        agentId,
      });
      if (stagedPath) {
        staged.set(source, stagedPath);
      }
      continue;
    }
    const relativeDest = sandbox ? path.join(...INBOUND_MEDIA_RELATIVE_DIR.split("/"), fileName) : fileName;
    const dest = path.join(effectiveWorkspaceDir, relativeDest);

    try {
      if (ctx.MediaRemoteHost) {
        await stageRemoteFileIntoRoot({
          remoteHost: ctx.MediaRemoteHost,
          remotePath: source,
          rootDir: effectiveWorkspaceDir,
          relativeDestPath: relativeDest,
          maxBytes: STAGED_MEDIA_MAX_BYTES,
        });
      } else {
        await stageLocalFileIntoRoot({
          sourcePath: source,
          rootDir: effectiveWorkspaceDir,
          relativeDestPath: relativeDest,
          maxBytes: STAGED_MEDIA_MAX_BYTES,
        });
      }
    } catch (err) {
      logStagingFailure(err);
      continue;
    }

    // For sandbox use relative path, for remote cache use absolute path
    const stagedPath = sandbox ? path.posix.join(INBOUND_MEDIA_RELATIVE_DIR, fileName) : dest;
    staged.set(source, stagedPath);
  }

  rewriteStagedMediaPaths({
    ctx,
    sessionCtx,
    rawPaths,
    staged,
    hasPathsArray,
  });
}

/**
 * Stage one file into a jailed chat's own folder, through the placement the
 * workspace import uses, so the copy the import already made is found rather
 * than made twice and the agent's quota is charged once. Returns the
 * workspace-relative path, or null when the file stays out: over the quota
 * (logged by the placement), failed (logged here) or with no folder to go to
 * (the instance cannot name one). A file that stays out keeps its media-store
 * path in the message, as a file too large to stage does.
 */
async function stageIntoJailedChat(params: {
  source: string;
  fileName: string;
  mediaRemoteHost?: string;
  workspaceDir: string;
  jailedChat: JailedChatUploads;
  agentId: string;
}): Promise<string | null> {
  const relativeDir = params.jailedChat.relativeDir;
  if (!relativeDir) {
    // No key to name the chat's folder (`chat-uploads.ts`): the file stays out.
    logVerbose("Blocking inbound media staging: this instance cannot name the chat's upload folder");
    return null;
  }
  const place = async (localSource: string) =>
    await placeInboundFile({
      source: localSource,
      workspaceDir: params.workspaceDir,
      relativeDir,
      fileName: params.fileName,
      maxBytes: STAGED_MEDIA_MAX_BYTES,
      quota: { limits: params.jailedChat.limits, agentId: params.agentId },
      refuseLinkedFolders: true,
    });
  try {
    const placed = params.mediaRemoteHost
      ? await withDownloadedRemoteFile(params.mediaRemoteHost, params.source, place)
      : await place(params.source);
    return placed.ok ? placed.relativePath : null;
  } catch (err) {
    logStagingFailure(err);
    return null;
  }
}

async function withDownloadedRemoteFile<T>(
  remoteHost: string,
  remotePath: string,
  use: (localPath: string) => Promise<T>,
): Promise<T> {
  const tmpDir = await createManagedTempDir("stage-sandbox-media");
  const tmpPath = path.join(tmpDir, "download");
  try {
    await scpFile(remoteHost, remotePath, tmpPath);
    return await use(tmpPath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function logStagingFailure(err: unknown): void {
  if (err instanceof SafeOpenError && err.code === "too-large") {
    // The source path carries the attachment's original file name, so it stays out of the log.
    logVerbose(`Blocking inbound media staging above ${STAGED_MEDIA_MAX_BYTES} bytes`);
  } else {
    // A file-system error message repeats the path too, so only its code is logged.
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? (err instanceof Error ? err.name : "error");
    logVerbose(`Failed to stage inbound media: ${code}`);
  }
}

async function stageLocalFileIntoRoot(params: {
  sourcePath: string;
  rootDir: string;
  relativeDestPath: string;
  maxBytes?: number;
}): Promise<void> {
  await copyFileWithinRoot({
    sourcePath: params.sourcePath,
    rootDir: params.rootDir,
    relativePath: params.relativeDestPath,
    maxBytes: params.maxBytes,
  });
}

async function stageRemoteFileIntoRoot(params: {
  remoteHost: string;
  remotePath: string;
  rootDir: string;
  relativeDestPath: string;
  maxBytes?: number;
}): Promise<void> {
  await withDownloadedRemoteFile(params.remoteHost, params.remotePath, async (tmpPath) => {
    await stageLocalFileIntoRoot({
      sourcePath: tmpPath,
      rootDir: params.rootDir,
      relativeDestPath: params.relativeDestPath,
      maxBytes: params.maxBytes,
    });
  });
}

function resolveRawPaths(ctx: MsgContext): string[] {
  const pathsFromArray = Array.isArray(ctx.MediaPaths) ? ctx.MediaPaths : undefined;
  return pathsFromArray && pathsFromArray.length > 0
    ? pathsFromArray
    : ctx.MediaPath?.trim()
      ? [ctx.MediaPath.trim()]
      : [];
}

function resolveAbsolutePath(value: string): string | null {
  let resolved = value.trim();
  if (!resolved) {
    return null;
  }
  if (resolved.startsWith("file://")) {
    try {
      resolved = fileURLToPath(resolved);
    } catch {
      return null;
    }
  }
  if (!path.isAbsolute(resolved)) {
    return null;
  }
  return resolved;
}

async function isAllowedSourcePath(params: {
  source: string;
  mediaRemoteHost?: string;
  remoteAttachmentRoots: string[];
}): Promise<boolean> {
  if (params.mediaRemoteHost) {
    if (
      !isInboundPathAllowed({
        filePath: params.source,
        roots: params.remoteAttachmentRoots,
      })
    ) {
      logVerbose(`Blocking remote media staging from disallowed attachment path: ${params.source}`);
      return false;
    }
    return true;
  }
  if (!(await isMediaStoreSourcePath(params.source))) {
    logVerbose(`Blocking attempt to stage media from outside media directory: ${params.source}`);
    return false;
  }
  return true;
}

/**
 * Whether a local inbound media path really is a file the channels saved into
 * the media store: inside its directory, and still inside it once symlinks are
 * resolved. Anything a channel hands over from elsewhere is left where it is.
 * Shared by sandbox staging and the workspace import of a message's files.
 */
export async function isMediaStoreSourcePath(source: string): Promise<boolean> {
  const mediaDir = getMediaDir();
  if (!isInboundPathAllowed({ filePath: source, roots: [mediaDir] })) {
    return false;
  }
  try {
    await assertSandboxPath({ filePath: source, cwd: mediaDir, root: mediaDir });
    return true;
  } catch {
    return false;
  }
}

/** An absolute local path for a media path or `file://` URL, or null. */
export function resolveInboundMediaAbsolutePath(value: string): string | null {
  return resolveAbsolutePath(value);
}

function allocateStagedFileName(source: string, usedNames: Set<string>): string | null {
  const baseName = path.basename(source);
  if (!baseName) {
    return null;
  }
  const parsed = path.parse(baseName);
  let fileName = baseName;
  let suffix = 1;
  while (usedNames.has(fileName)) {
    fileName = `${parsed.name}-${suffix}${parsed.ext}`;
    suffix += 1;
  }
  usedNames.add(fileName);
  return fileName;
}

function rewriteStagedMediaPaths(params: {
  ctx: MsgContext;
  sessionCtx: TemplateContext;
  rawPaths: string[];
  staged: Map<string, string>;
  hasPathsArray: boolean;
}): void {
  const rewriteIfStaged = (value: string | undefined): string | undefined => {
    const raw = value?.trim();
    if (!raw) {
      return value;
    }
    const abs = resolveAbsolutePath(raw);
    if (!abs) {
      return value;
    }
    const mapped = params.staged.get(abs);
    return mapped ?? value;
  };

  const nextMediaPaths = params.hasPathsArray ? params.rawPaths.map((p) => rewriteIfStaged(p) ?? p) : undefined;
  if (nextMediaPaths) {
    params.ctx.MediaPaths = nextMediaPaths;
    params.sessionCtx.MediaPaths = nextMediaPaths;
    params.ctx.MediaPath = nextMediaPaths[0];
    params.sessionCtx.MediaPath = nextMediaPaths[0];
  } else {
    const rewritten = rewriteIfStaged(params.ctx.MediaPath);
    if (rewritten && rewritten !== params.ctx.MediaPath) {
      params.ctx.MediaPath = rewritten;
      params.sessionCtx.MediaPath = rewritten;
    }
  }

  if (Array.isArray(params.ctx.MediaUrls) && params.ctx.MediaUrls.length > 0) {
    const nextUrls = params.ctx.MediaUrls.map((u) => rewriteIfStaged(u) ?? u);
    params.ctx.MediaUrls = nextUrls;
    params.sessionCtx.MediaUrls = nextUrls;
  }
  const rewrittenUrl = rewriteIfStaged(params.ctx.MediaUrl);
  if (rewrittenUrl && rewrittenUrl !== params.ctx.MediaUrl) {
    params.ctx.MediaUrl = rewrittenUrl;
    params.sessionCtx.MediaUrl = rewrittenUrl;
  }
}

async function scpFile(remoteHost: string, remotePath: string, localPath: string): Promise<void> {
  const safeRemoteHost = normalizeScpRemoteHost(remoteHost);
  if (!safeRemoteHost) {
    throw new Error("invalid remote host for SCP");
  }
  const safeRemotePath = normalizeScpRemotePath(remotePath);
  if (!safeRemotePath) {
    throw new Error("invalid remote path for SCP");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "/usr/bin/scp",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "--",
        `${safeRemoteHost}:${safeRemotePath}`,
        localPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });

    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`scp failed (${code}): ${stderr.trim()}`));
      }
    });
  });
}
