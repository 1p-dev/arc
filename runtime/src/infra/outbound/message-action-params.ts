import { assertMediaNotDataUrl, resolveSandboxedMediaSource } from "../../agents/sandbox-paths.js";
import { readStringParam, ToolInputError } from "../../agents/tools/common.js";
import type { ChannelId, ChannelMessageActionName } from "../../channels/plugins/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createRootScopedReadFile } from "../../infra/fs-safe.js";
import { basenameFromMediaSource } from "../../infra/local-file-access.js";
import { extensionForMime } from "../../media/mime.js";
import { loadWebMedia } from "../../media/web-media.js";
import { resolveWorkspaceRelativeMediaPath } from "../../media/workspace-relative-path.js";
import { readBooleanParam as readBooleanParamShared } from "../../plugin-sdk/boolean-param.js";

export const readBooleanParam = readBooleanParamShared;

function resolveAttachmentMaxBytes(params: {
  cfg: PlayerOneConfig;
  channel: ChannelId;
  accountId?: string | null;
}): number | undefined {
  const accountId = typeof params.accountId === "string" ? params.accountId.trim() : "";
  const channelCfg = params.cfg.channels?.[params.channel];
  const channelObj = channelCfg && typeof channelCfg === "object" ? (channelCfg as Record<string, unknown>) : undefined;
  const channelMediaMax = typeof channelObj?.mediaMaxMb === "number" ? channelObj.mediaMaxMb : undefined;
  const accountsObj =
    channelObj?.accounts && typeof channelObj.accounts === "object"
      ? (channelObj.accounts as Record<string, unknown>)
      : undefined;
  const accountCfg = accountId && accountsObj ? accountsObj[accountId] : undefined;
  const accountMediaMax =
    accountCfg && typeof accountCfg === "object" ? (accountCfg as Record<string, unknown>).mediaMaxMb : undefined;
  // Priority: account-specific > channel-level > global default
  const limitMb =
    (typeof accountMediaMax === "number" ? accountMediaMax : undefined) ??
    channelMediaMax ??
    params.cfg.agents?.defaults?.mediaMaxMb;
  return typeof limitMb === "number" ? limitMb * 1024 * 1024 : undefined;
}

function inferAttachmentFilename(params: { mediaHint?: string; contentType?: string }): string | undefined {
  const mediaHint = params.mediaHint?.trim();
  if (mediaHint) {
    const base = basenameFromMediaSource(mediaHint);
    if (base) {
      return base;
    }
  }
  const ext = params.contentType ? extensionForMime(params.contentType) : undefined;
  return ext ? `attachment${ext}` : "attachment";
}

function normalizeBase64Payload(params: { base64?: string; contentType?: string }): {
  base64?: string;
  contentType?: string;
} {
  if (!params.base64) {
    return { base64: params.base64, contentType: params.contentType };
  }
  const match = /^data:([^;]+);base64,(.*)$/i.exec(params.base64.trim());
  if (!match) {
    return { base64: params.base64, contentType: params.contentType };
  }
  const [, mime, payload] = match;
  return {
    base64: payload,
    contentType: params.contentType ?? mime,
  };
}

export type AttachmentMediaPolicy =
  | {
      mode: "sandbox";
      sandboxRoot: string;
    }
  | {
      mode: "host";
      localRoots?: readonly string[];
      /** The session's own workspace, which a relative path names a file in. */
      workspaceDir?: string;
    };

export function resolveAttachmentMediaPolicy(params: {
  sandboxRoot?: string;
  mediaLocalRoots?: readonly string[];
  workspaceDir?: string;
}): AttachmentMediaPolicy {
  const sandboxRoot = params.sandboxRoot?.trim();
  if (sandboxRoot) {
    return {
      mode: "sandbox",
      sandboxRoot,
    };
  }
  return {
    mode: "host",
    localRoots: params.mediaLocalRoots,
    workspaceDir: params.workspaceDir,
  };
}

/**
 * A send attaches a file by path, never by `buffer` (#92).
 *
 * Only `sendAttachment` and `setGroupIcon` read `buffer`. On a send it was
 * dropped without a word: the message went out with no attachment and the
 * tool reported success, so the agent told the operator the file was attached.
 */
/**
 * The most files one send carries (#93): `filePath`, `filePaths`, `media` and
 * the message's MEDIA lines together. An email takes them as one message, under
 * its own total size cap; a chat channel sends one message per file.
 */
export const SEND_MAX_FILES = 10;

export function assertSendFileCount(count: number): void {
  if (count > SEND_MAX_FILES) {
    throw new ToolInputError(
      `A send carries at most ${SEND_MAX_FILES} files (got ${count}). Send the rest in another message.`,
    );
  }
}

export function assertSendCarriesNoBuffer(args: Record<string, unknown>): void {
  if (readStringParam(args, "buffer", { trim: false })?.trim()) {
    throw new ToolInputError(
      'A send does not take "buffer": the message would go without the attachment. Save the file in the chat\'s workspace and pass its path as "filePath".',
    );
  }
}

function buildAttachmentMediaLoadOptions(params: { policy: AttachmentMediaPolicy; maxBytes?: number }):
  | {
      maxBytes?: number;
      sandboxValidated: true;
      readFile: (filePath: string) => Promise<Buffer>;
    }
  | {
      maxBytes?: number;
      localRoots?: readonly string[];
    } {
  if (params.policy.mode === "sandbox") {
    const readSandboxFile = createRootScopedReadFile({
      rootDir: params.policy.sandboxRoot.trim(),
    });
    return {
      maxBytes: params.maxBytes,
      sandboxValidated: true,
      readFile: readSandboxFile,
    };
  }
  return {
    maxBytes: params.maxBytes,
    localRoots: params.policy.localRoots,
  };
}

async function hydrateAttachmentPayload(params: {
  cfg: PlayerOneConfig;
  channel: ChannelId;
  accountId?: string | null;
  args: Record<string, unknown>;
  dryRun?: boolean;
  contentTypeParam?: string | null;
  mediaHint?: string | null;
  fileHint?: string | null;
  mediaPolicy: AttachmentMediaPolicy;
}) {
  const contentTypeParam = params.contentTypeParam ?? undefined;
  const rawBuffer = readStringParam(params.args, "buffer", { trim: false });
  const normalized = normalizeBase64Payload({
    base64: rawBuffer,
    contentType: contentTypeParam ?? undefined,
  });
  if (normalized.base64 !== rawBuffer && normalized.base64) {
    params.args.buffer = normalized.base64;
    if (normalized.contentType && !contentTypeParam) {
      params.args.contentType = normalized.contentType;
    }
  }

  const filename = readStringParam(params.args, "filename");
  const mediaSource = (params.mediaHint ?? undefined) || (params.fileHint ?? undefined);

  if (!params.dryRun && !readStringParam(params.args, "buffer", { trim: false }) && mediaSource) {
    const maxBytes = resolveAttachmentMaxBytes({
      cfg: params.cfg,
      channel: params.channel,
      accountId: params.accountId,
    });
    const media = await loadWebMedia(
      mediaSource,
      buildAttachmentMediaLoadOptions({ policy: params.mediaPolicy, maxBytes }),
    );
    params.args.buffer = media.buffer.toString("base64");
    if (!contentTypeParam && media.contentType) {
      params.args.contentType = media.contentType;
    }
    if (!filename) {
      params.args.filename = inferAttachmentFilename({
        mediaHint: media.fileName ?? mediaSource,
        contentType: media.contentType ?? contentTypeParam ?? undefined,
      });
    }
  } else if (!filename) {
    params.args.filename = inferAttachmentFilename({
      mediaHint: mediaSource,
      contentType: contentTypeParam ?? undefined,
    });
  }
}

/**
 * Every parameter a channel reads a file from, not only the send's own (#92
 * review): Telegram's and Matrix's sends read `mediaUrl` first, Discord's
 * thread reply reads `mediaUrl`, Matrix's profile action reads `avatarUrl` and
 * uploads the file at `avatarPath` (the second review: that one was missed). A
 * key left out reaches the channel as the agent wrote it, outside the sandbox,
 * and on the host a relative one resolves against the gateway's working
 * directory. A single key is read in either spelling (`avatar_path`) and
 * written back under its own name, which is the one a channel reads first.
 */
const MEDIA_PARAM_KEYS = ["media", "mediaUrl", "path", "filePath", "avatarUrl", "avatarPath"] as const;
const MEDIA_LIST_PARAM_KEYS = ["filePaths", "mediaUrls"] as const;

/**
 * The URLs a channel takes as they are in a sandboxed run: `http(s)://`, which
 * the loader fetches, and `mxc://`, Matrix's own content address for an avatar
 * it sets without reading anything. Every other `scheme://` goes through the
 * sandbox's path resolution (#92 review, second round: `x://` and enough `../`
 * passed through untouched and the loader read it as a path from the gateway's
 * working directory, into another agent's sandbox).
 */
const URLS_TAKEN_AS_THEY_ARE = /^(?:https?|mxc):\/\//i;

/**
 * Where an attachment path points: inside the sandbox for a sandboxed run, and
 * otherwise, for a relative path, inside the session's workspace as every file
 * tool reads it (#92). It used to resolve against the gateway's working
 * directory.
 */
export async function normalizeSandboxMediaParams(params: {
  args: Record<string, unknown>;
  mediaPolicy: AttachmentMediaPolicy;
}): Promise<void> {
  const sandboxRoot = params.mediaPolicy.mode === "sandbox" ? params.mediaPolicy.sandboxRoot.trim() : undefined;
  const workspaceDir = params.mediaPolicy.mode === "host" ? params.mediaPolicy.workspaceDir : undefined;
  const normalize = async (raw: string): Promise<string> => {
    assertMediaNotDataUrl(raw);
    if (!sandboxRoot) {
      return resolveWorkspaceRelativeMediaPath(raw, workspaceDir);
    }
    return URLS_TAKEN_AS_THEY_ARE.test(raw.trim())
      ? raw
      : await resolveSandboxedMediaSource({ media: raw, sandboxRoot });
  };
  for (const key of MEDIA_PARAM_KEYS) {
    const raw = readStringParam(params.args, key, { trim: false });
    if (!raw) {
      continue;
    }
    const normalized = await normalize(raw);
    if (normalized !== raw) {
      params.args[key] = normalized;
    }
  }
  for (const key of MEDIA_LIST_PARAM_KEYS) {
    const list = params.args[key];
    if (!Array.isArray(list)) {
      continue;
    }
    params.args[key] = await Promise.all(
      list.map(async (entry: unknown) => (typeof entry === "string" && entry.trim() ? await normalize(entry) : entry)),
    );
  }
}

export async function normalizeSandboxMediaList(params: {
  values: string[];
  sandboxRoot?: string;
  /** The session's own workspace, for a relative path outside a sandbox. */
  workspaceDir?: string;
}): Promise<string[]> {
  const sandboxRoot = params.sandboxRoot?.trim();
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of params.values) {
    const raw = value?.trim();
    if (!raw) {
      continue;
    }
    assertMediaNotDataUrl(raw);
    const resolved = sandboxRoot
      ? await resolveSandboxedMediaSource({ media: raw, sandboxRoot })
      : resolveWorkspaceRelativeMediaPath(raw, params.workspaceDir);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    normalized.push(resolved);
  }
  return normalized;
}

async function hydrateAttachmentActionPayload(params: {
  cfg: PlayerOneConfig;
  channel: ChannelId;
  accountId?: string | null;
  args: Record<string, unknown>;
  dryRun?: boolean;
  /** If caption is missing, copy message -> caption. */
  allowMessageCaptionFallback?: boolean;
  mediaPolicy: AttachmentMediaPolicy;
}): Promise<void> {
  const mediaHint = readStringParam(params.args, "media", { trim: false });
  const fileHint =
    readStringParam(params.args, "path", { trim: false }) ?? readStringParam(params.args, "filePath", { trim: false });
  const contentTypeParam = readStringParam(params.args, "contentType") ?? readStringParam(params.args, "mimeType");

  if (params.allowMessageCaptionFallback) {
    const caption = readStringParam(params.args, "caption", { allowEmpty: true })?.trim();
    const message = readStringParam(params.args, "message", { allowEmpty: true })?.trim();
    if (!caption && message) {
      params.args.caption = message;
    }
  }

  await hydrateAttachmentPayload({
    cfg: params.cfg,
    channel: params.channel,
    accountId: params.accountId,
    args: params.args,
    dryRun: params.dryRun,
    contentTypeParam,
    mediaHint,
    fileHint,
    mediaPolicy: params.mediaPolicy,
  });
}

export async function hydrateAttachmentParamsForAction(params: {
  cfg: PlayerOneConfig;
  channel: ChannelId;
  accountId?: string | null;
  args: Record<string, unknown>;
  action: ChannelMessageActionName;
  dryRun?: boolean;
  mediaPolicy: AttachmentMediaPolicy;
}): Promise<void> {
  if (params.action !== "sendAttachment" && params.action !== "setGroupIcon") {
    return;
  }
  await hydrateAttachmentActionPayload({
    cfg: params.cfg,
    channel: params.channel,
    accountId: params.accountId,
    args: params.args,
    dryRun: params.dryRun,
    mediaPolicy: params.mediaPolicy,
    allowMessageCaptionFallback: params.action === "sendAttachment",
  });
}

export function parseButtonsParam(params: Record<string, unknown>): void {
  const raw = params.buttons;
  if (typeof raw !== "string") {
    return;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    delete params.buttons;
    return;
  }
  try {
    params.buttons = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("--buttons must be valid JSON");
  }
}

export function parseCardParam(params: Record<string, unknown>): void {
  const raw = params.card;
  if (typeof raw !== "string") {
    return;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    delete params.card;
    return;
  }
  try {
    params.card = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("--card must be valid JSON");
  }
}

export function parseComponentsParam(params: Record<string, unknown>): void {
  const raw = params.components;
  if (typeof raw !== "string") {
    return;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    delete params.components;
    return;
  }
  try {
    params.components = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("--components must be valid JSON");
  }
}

export function parseInteractiveParam(params: Record<string, unknown>): void {
  const raw = params.interactive;
  if (typeof raw !== "string") {
    return;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    delete params.interactive;
    return;
  }
  try {
    params.interactive = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("--interactive must be valid JSON");
  }
}
