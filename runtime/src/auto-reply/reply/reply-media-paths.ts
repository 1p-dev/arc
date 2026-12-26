import path from "node:path";
import { resolveSendableOutboundReplyParts } from "player-one/plugin-sdk/reply-payload";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolvePathFromInput } from "../../agents/path-policy.js";
import { isAgentJailed } from "../../agents/policy/local-resource-principal.js";
import { assertMediaNotDataUrl, resolveSandboxedMediaSource } from "../../agents/sandbox-paths.js";
import { ensureSandboxWorkspaceForSession } from "../../agents/sandbox.js";
import {
  chatUploadFolderName,
  isAnotherChatsUpload,
  isOutsideJailedChatAreas,
} from "../../agents/sandbox/chat-uploads.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isPathInside } from "../../infra/path-guards.js";
import type { ReplyPayload } from "../types.js";

const HTTP_URL_RE = /^https?:\/\//i;
const FILE_URL_RE = /^file:\/\//i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HAS_FILE_EXT_RE = /\.\w{1,10}$/;

function isLikelyLocalMediaSource(media: string): boolean {
  return (
    FILE_URL_RE.test(media) ||
    media.startsWith("/") ||
    media.startsWith("./") ||
    media.startsWith("../") ||
    media.startsWith("~") ||
    WINDOWS_DRIVE_RE.test(media) ||
    media.startsWith("\\\\") ||
    (!SCHEME_RE.test(media) && (media.includes("/") || media.includes("\\") || HAS_FILE_EXT_RE.test(media)))
  );
}

function getPayloadMediaList(payload: ReplyPayload): string[] {
  return resolveSendableOutboundReplyParts(payload).mediaUrls;
}

export function createReplyMediaPathNormalizer(params: {
  cfg: PlayerOneConfig;
  sessionKey?: string;
  workspaceDir: string;
}): (payload: ReplyPayload) => Promise<ReplyPayload> {
  let sandboxRootPromise: Promise<string | undefined> | undefined;
  // Null for a chat that is not a jailed agent's; otherwise the chat's own
  // folder, undefined when the instance cannot name one (then none is its own).
  let jailedChat: { ownFolder: string | undefined } | null | undefined;

  const isOtherChatsUploadForThisChat = (resolved: string, sandboxRoot: string): boolean => {
    jailedChat ??=
      params.sessionKey &&
      isAgentJailed(resolveSessionAgentId({ sessionKey: params.sessionKey, config: params.cfg }), {
        sessionKey: params.sessionKey,
      })
        ? { ownFolder: chatUploadFolderName(params.sessionKey) }
        : null;
    if (jailedChat === null || !isPathInside(sandboxRoot, resolved)) {
      return false;
    }
    const workspaceRelative = path.relative(sandboxRoot, resolved);
    return (
      isAnotherChatsUpload(workspaceRelative, jailedChat.ownFolder) ||
      isOutsideJailedChatAreas(workspaceRelative, jailedChat.ownFolder)
    );
  };

  const resolveSandboxRoot = async (): Promise<string | undefined> => {
    if (!sandboxRootPromise) {
      sandboxRootPromise = ensureSandboxWorkspaceForSession({
        config: params.cfg,
        sessionKey: params.sessionKey,
        workspaceDir: params.workspaceDir,
      }).then((sandbox) => sandbox?.workspaceDir);
    }
    return await sandboxRootPromise;
  };

  const normalizeMediaSource = async (raw: string): Promise<string> => {
    const media = raw.trim();
    if (!media) {
      return media;
    }
    assertMediaNotDataUrl(media);
    if (HTTP_URL_RE.test(media)) {
      return media;
    }
    const sandboxRoot = await resolveSandboxRoot();
    if (sandboxRoot) {
      const resolved = await resolveSandboxedMediaSource({
        media,
        sandboxRoot,
      });
      // A jailed agent sends only its own chat's uploads, never the
      // operator's web uploads: the host reads this path, past the jail's fs
      // bridge, so the bridge's rules are applied here too
      // (`agents/sandbox/chat-uploads.ts`). Dropped, as a source that does
      // not resolve is.
      return isOtherChatsUploadForThisChat(resolved, sandboxRoot) ? "" : resolved;
    }
    if (!isLikelyLocalMediaSource(media)) {
      return media;
    }
    if (FILE_URL_RE.test(media)) {
      return media;
    }
    return resolvePathFromInput(media, params.workspaceDir);
  };

  return async (payload) => {
    const mediaList = getPayloadMediaList(payload);
    if (mediaList.length === 0) {
      return payload;
    }

    const normalizedMedia: string[] = [];
    const seen = new Set<string>();
    for (const media of mediaList) {
      const normalized = await normalizeMediaSource(media);
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      normalizedMedia.push(normalized);
    }

    if (normalizedMedia.length === 0) {
      return {
        ...payload,
        mediaUrl: undefined,
        mediaUrls: undefined,
      };
    }

    return {
      ...payload,
      mediaUrl: normalizedMedia[0],
      mediaUrls: normalizedMedia,
    };
  };
}
