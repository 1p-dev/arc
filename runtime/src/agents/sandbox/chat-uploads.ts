import path from "node:path";
import { A2A_TRANSFER_INBOX_FOLDER } from "../../a2a/files/transfer-inbox-folder.js";
import { a2aInstanceHmac, SANDBOX_CHAT_UPLOAD_HMAC_PURPOSE } from "../../a2a/instance-hmac.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { INBOUND_MEDIA_RELATIVE_DIR } from "../../sessions/inbound-media-dir.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { resolveChatUploadLimits, type ChatUploadLimits } from "./chat-upload-quota.js";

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
 * is 32 hex characters of an HMAC of the chat's session key under a key only
 * this instance holds (`a2aInstanceHmac`, derived from the instance identity):
 * never the key itself, which can carry a phone number, and not a bare hash of
 * it either, which a list of phone numbers would reverse. Stable for the
 * chat's life, so a retried turn and a later message find the same folder; it
 * changes only if the operator rotates the instance identity, after which each
 * chat starts a new folder and the old ones stay on disk, hidden.
 *
 * NO KEY, NO FOLDER. An instance whose identity file is missing or damaged
 * cannot name a folder. Its jailed chats then stage nothing (a received file
 * keeps its media-store path, as one over the quota does) and every chat folder
 * is hidden from every run: the failure closes.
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
 * THE OPERATOR'S WEB UPLOADS ARE NO VISITOR'S. A file attached in the web chat
 * lands under `attachments/` of the agent's workspace (the browser picks
 * `attachments/<year>/<month>/<day>/`), and for a jailed agent that is the
 * tree its jail mirrors. Only the operator writes there, so the whole of it is
 * hidden from every jailed run, with no exception for "files this chat's
 * manifest names": a manifest is text in the transcript, which a channel
 * visitor can type, and honouring it would mean re-reading the transcript on
 * every run. The cost: in the operator's own web chat with a public agent, a
 * document they attach cannot be opened by the agent's file tools (pictures
 * and voice notes still reach it, read on the host before the run). Placing a
 * web upload in the chat's own folder instead would need the browser to upload
 * into a folder only the server can name, a change to the upload protocol.
 * This rule is anchored at the workspace root (`attachments/` is a common
 * folder name), which needs the mounts' roots, asked of the bridge itself.
 *
 * WHAT THIS DOES NOT COVER, stated rather than implied. The jail is one Unix
 * user per agent, so code that escaped the tools into a shell as that user
 * could read every chat's folder; per-chat users or per-chat jails are a
 * different design. A symlink into another chat's folder is judged where it
 * leads (`hidden-paths-bridge.ts`), on every backend that can say.
 */

const INBOUND_SEGMENTS = INBOUND_MEDIA_RELATIVE_DIR.split("/");

/**
 * The name of one chat's own upload folder, or undefined when this instance
 * has no identity to key it with. Reads the identity file: callers name a
 * chat's folder once, never per path.
 */
export function chatUploadFolderName(sessionKey: string): string | undefined {
  const digest = a2aInstanceHmac(SANDBOX_CHAT_UPLOAD_HMAC_PURPOSE, sessionKey.trim().toLowerCase());
  return digest ? Buffer.from(digest, "base64url").toString("hex").slice(0, 32) : undefined;
}

/** `media/inbound/<folder>`: the workspace-relative folder one jailed chat's uploads go to. */
export function chatUploadRelativeDir(sessionKey: string): string | undefined {
  const folder = chatUploadFolderName(sessionKey);
  return folder ? path.posix.join(INBOUND_MEDIA_RELATIVE_DIR, folder) : undefined;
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

/** The operator's web-chat uploads (`attachments/`), hidden whole from a jailed run. */
const OPERATOR_UPLOADS_ROOT = "attachments";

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
  if (segments[0] === OPERATOR_UPLOADS_ROOT) {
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
