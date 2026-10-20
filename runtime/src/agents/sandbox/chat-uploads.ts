import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../../sessions/inbound-media-dir.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { resolveChatUploadLimits, type ChatUploadLimits } from "./chat-upload-quota.js";
import type { SandboxFsBridge } from "./fs-bridge.js";
import { hashTextSha256 } from "./hash.js";
import { hidePathsFromFsBridge } from "./hidden-paths-bridge.js";

/**
 * A jailed agent's uploads: one folder per chat, and each chat sees only its own
 * (audit item A4, operator approval of 2026-10-20).
 *
 * THE DEFECT. Every file a visitor sent a public agent landed in one folder,
 * `<agent workspace>/media/inbound/`, and the whole workspace is mirrored into
 * the agent's jail, so the agent in visitor B's chat could list and read
 * visitor A's files with `read` and `sandbox_search`.
 *
 * THE LAYOUT. A chat's files go to `media/inbound/<folder>/`, where the folder
 * is a digest of the chat's session key: never the key itself, which can carry
 * a phone number, and stable for the chat's life, so a retried turn and a
 * later message find the same folder.
 *
 * THE BOUNDARY. All of an agent's chats share one jail (`scope: "agent"`), so
 * every chat's folder is on the jail's disk; what keeps them apart is the fs
 * bridge, the only way a jailed agent reaches a file (it has no shell).
 * `hideOtherChatsUploads` wraps the bridge of a jailed run so that, under
 * `media/inbound/`, only the run's own chat's folder exists. That also hides
 * the flat files the shared folder held before this change from every chat:
 * they stay on disk, untouched, and the owner still sees them, but no chat's
 * agent can list or read them.
 *
 * WHAT THIS DOES NOT COVER, stated rather than implied. The jail is one Unix
 * user per agent, so code that escaped the tools into a shell as that user
 * could read every chat's folder; per-chat users or per-chat jails are a
 * different design. And the rule is on the path, so a symlink into another
 * chat's folder would be followed by the bridge after this check; a jailed
 * agent has no way to create one.
 */

const INBOUND_SEGMENTS = INBOUND_MEDIA_RELATIVE_DIR.split("/");

/** The name of one chat's own upload folder: 16 hex characters of the session key's digest. */
export function chatUploadFolderName(sessionKey: string): string {
  return hashTextSha256(sessionKey.trim().toLowerCase()).slice(0, 16);
}

/** `media/inbound/<folder>`: the workspace-relative folder one jailed chat's uploads go to. */
export function chatUploadRelativeDir(sessionKey: string): string {
  return path.posix.join(INBOUND_MEDIA_RELATIVE_DIR, chatUploadFolderName(sessionKey));
}

/**
 * Is this resolved path, seen from `sessionKey`'s chat, somebody else's upload:
 * anything under `media/inbound/` that is not under the chat's own folder?
 *
 * A segment rule, matched wherever `media/inbound` appears in the path, in any
 * letter case, for the reason the write-only rule is a basename rule: a jail can
 * have two mount roots, and a rule that has to be told the roots is a rule that
 * gets the second one wrong. `media/inbound` itself is not hidden: listing it
 * shows the chat its own folder and nothing else.
 */
export function isAnotherChatsUpload(resolvedPath: string | null | undefined, sessionKey: string): boolean {
  if (typeof resolvedPath !== "string") {
    return false;
  }
  const segments = resolvedPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  const own = chatUploadFolderName(sessionKey);
  for (let start = 0; start + INBOUND_SEGMENTS.length < segments.length; start++) {
    const inInbound = INBOUND_SEGMENTS.every((segment, offset) => segments[start + offset]?.toLowerCase() === segment);
    if (inInbound && segments[start + INBOUND_SEGMENTS.length]?.toLowerCase() !== own) {
      return true;
    }
  }
  return false;
}

/** The fs bridge of a jailed run, on which only the run's own chat's uploads exist. */
export function hideOtherChatsUploads(bridge: SandboxFsBridge, sessionKey: string): SandboxFsBridge {
  return hidePathsFromFsBridge(bridge, (resolved) =>
    [resolved.relativePath, resolved.containerPath, resolved.hostPath].some((candidate) =>
      isAnotherChatsUpload(candidate, sessionKey),
    ),
  );
}

/** Where a jailed chat's uploads go and what they are held to. */
export type JailedChatUploads = { relativeDir: string; limits: ChatUploadLimits };

/**
 * The per-chat folder and the agent's quota when `agentId` is jailed, or null
 * for every other agent, whose uploads keep the shared folder exactly as before.
 * An agent whose jail status cannot be read is treated as jailed
 * (`isAgentJailed`), so an unreadable registry fails closed.
 */
export function resolveJailedChatUploads(params: {
  cfg?: PlayerOneConfig;
  agentId: string;
  sessionKey: string;
}): JailedChatUploads | null {
  if (!isAgentJailed(params.agentId)) {
    return null;
  }
  return {
    relativeDir: chatUploadRelativeDir(params.sessionKey),
    limits: resolveChatUploadLimits(params.cfg, params.agentId),
  };
}
