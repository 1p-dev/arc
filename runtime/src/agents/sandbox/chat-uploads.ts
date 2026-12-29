import path from "node:path";
import { A2A_TRANSFER_INBOX_FOLDER } from "../../a2a/files/transfer-inbox-folder.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { INBOUND_MEDIA_RELATIVE_DIR, WEB_CHAT_UPLOADS_DIR } from "../../sessions/inbound-media-dir.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { CHAT_OPERATOR_COPIES_FOLDER, chatUploadFolderName } from "./chat-folder-name.js";
import { resolveChatUploadLimits, type ChatUploadLimits } from "./chat-upload-quota.js";

export { chatUploadFolderName };

/**
 * A jailed agent's uploads: one folder per chat, and each chat sees only its own
 * (audit item A4, operator approval of 2026-10-20).
 *
 * THE DEFECT. Every file a visitor sent a public agent landed in one folder,
 * `<agent workspace>/media/inbound/`, and the whole workspace is mirrored into
 * the agent's jail, so the agent in visitor B's chat could list and read
 * visitor A's files with `read` and `sandbox_search`.
 *
 * THE LAYOUT. A chat's files go to `media/inbound/<folder>/`, and file sets a
 * paired instance sends it to `inbox/<folder>/<set>/`, where the folder is the
 * chat's own name (`./chat-folder-name.ts`).
 *
 * THE BOUNDARY. All of an agent's chats share one jail (`scope: "agent"`), so
 * every chat's folder is on the jail's disk; what keeps them apart is the fs
 * bridge, the only way a jailed agent reaches a file (it has no shell).
 * `hideOtherChatsUploads` (`./chat-uploads-bridge.ts`) wraps the bridge of a
 * jailed run so that, under
 * `media/inbound/`, only the run's own chat's folder exists. That also hides
 * the flat files the shared folder held before this change from every chat:
 * they stay on disk, untouched, and the owner still sees them, but no chat's
 * agent can list or read them.
 *
 * THE OPERATOR'S WEB UPLOADS. A file attached in the web chat lands under
 * `attachments/` of the agent's workspace (the browser picks
 * `attachments/<year>/<month>/<day>/<random>/`), and for a jailed agent that is the tree
 * its jail mirrors, holding every web chat's files. So `attachments/` is
 * hidden whole from every jailed run, with no exception for "files this
 * chat's manifest names" (a manifest is transcript text a channel visitor can
 * type). Instead, when the server accepts a web chat message for a jailed
 * agent, it copies each file the manifest names into the chat's own folder and
 * rewrites the manifest (`sessions/jailed-chat-web-uploads.ts`), and a long
 * voice-note transcript is saved there too, both under the chat's `operator/`
 * subfolder, which is never evicted nor counted toward the quota: the chat that
 * sent them reads them, no other chat sees them. This rule is anchored at the workspace root
 * (`attachments/` is a common folder name), which needs the mounts' roots,
 * asked of the bridge itself.
 *
 * WHAT THIS DOES NOT COVER, stated rather than implied. The jail is one Unix
 * user per agent, so code that escaped the tools into a shell as that user
 * could read every chat's folder; per-chat users or per-chat jails are a
 * different design. A symlink into another chat's folder is judged where it
 * leads (`hidden-paths-bridge.ts`), on every backend that can say.
 */

const INBOUND_SEGMENTS = INBOUND_MEDIA_RELATIVE_DIR.split("/");

/** `media/inbound/<folder>`: the workspace-relative folder one jailed chat's uploads go to. */
export function chatUploadRelativeDir(sessionKey: string): string | undefined {
  const folder = chatUploadFolderName(sessionKey);
  return folder ? path.posix.join(INBOUND_MEDIA_RELATIVE_DIR, folder) : undefined;
}

/**
 * `media/inbound/<folder>/operator`: where the operator's own copies in one
 * jailed chat go (`CHAT_OPERATOR_COPIES_FOLDER`), inside the chat's folder so
 * its run reads them and no other chat sees them.
 */
export function chatOperatorCopiesRelativeDir(sessionKey: string): string | undefined {
  const chatDir = chatUploadRelativeDir(sessionKey);
  return chatDir ? path.posix.join(chatDir, CHAT_OPERATOR_COPIES_FOLDER) : undefined;
}

/**
 * Is this resolved path, seen from the chat whose folder is `ownFolder`,
 * somebody else's upload: anything under `media/inbound/` that is not under
 * the chat's own folder? With no folder of its own, every upload is somebody
 * else's.
 *
 * A segment rule, matched wherever `media/inbound` appears in the path, in any
 * letter case, for the reason the write-only rule is a basename rule: a jail can
 * have two mount roots, and a rule that has to be told the roots is a rule that
 * gets the second one wrong. `media/inbound` itself is not hidden: listing it
 * shows the chat its own folder and nothing else.
 */
export function isAnotherChatsUpload(resolvedPath: string | null | undefined, ownFolder: string | undefined): boolean {
  if (typeof resolvedPath !== "string") {
    return false;
  }
  const segments = resolvedPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
  const own = ownFolder?.toLowerCase();
  for (let start = 0; start + INBOUND_SEGMENTS.length < segments.length; start++) {
    const inInbound = INBOUND_SEGMENTS.every((segment, offset) => segments[start + offset]?.toLowerCase() === segment);
    if (inInbound && segments[start + INBOUND_SEGMENTS.length]?.toLowerCase() !== own) {
      return true;
    }
  }
  return false;
}

/**
 * Is this workspace-relative path in an area the chat whose folder is
 * `ownFolder` never reads: the operator's web uploads, or another chat's
 * received file sets under `inbox/` (the sets that landed there before they
 * were kept per chat included)? The folders themselves are not hidden, only
 * what is in them.
 */
export function isOutsideJailedChatAreas(workspaceRelative: string | null, ownFolder: string | undefined): boolean {
  if (workspaceRelative === null) {
    return false;
  }
  const segments = workspaceRelative
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .map((segment) => segment.toLowerCase());
  if (segments.length < 2) {
    return false;
  }
  if (segments[0] === WEB_CHAT_UPLOADS_DIR) {
    return true;
  }
  return segments[0] === A2A_TRANSFER_INBOX_FOLDER && segments[1] !== ownFolder?.toLowerCase();
}

/**
 * Where a jailed chat's uploads go and what they are held to. `relativeDir` is
 * null when the instance cannot name the chat's folder: its files stay out.
 */
export type JailedChatUploads = { relativeDir: string | null; limits: ChatUploadLimits };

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
    relativeDir: chatUploadRelativeDir(params.sessionKey) ?? null,
    limits: resolveChatUploadLimits(params.cfg, params.agentId),
  };
}
