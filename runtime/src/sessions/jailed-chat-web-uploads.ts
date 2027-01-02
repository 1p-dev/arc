import fs from "node:fs/promises";
import path from "node:path";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { resolveAgentWorkspaceDirSync } from "../agents/registry/agent-workspace.js";
import { hasNoLinkOnTheWay } from "../agents/sandbox/chat-folder-links.js";
import { chatOperatorCopiesRelativeDir } from "../agents/sandbox/chat-uploads.js";
import { placeInboundFile } from "../auto-reply/reply/inbound-media-placement.js";
import { relativeWithin } from "../canon/paths.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logVerbose } from "../globals.js";
import { getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import { containedPath } from "./chat-attachment-files.js";
import {
  appendAttachmentManifestToText,
  type ChatAttachmentManifestRef,
  extractAttachmentManifestFromText,
} from "./chat-attachment-manifest-codec.js";
import { WEB_CHAT_UPLOADS_DIR, webUploadOwnFolder } from "./inbound-media-dir.js";

/**
 * A file the operator attaches in the web chat with a JAILED agent goes to that
 * chat's own folder (A4 review, round 2).
 *
 * The browser uploads a chat attachment to the agent's workspace under
 * `attachments/<year>/<month>/<day>/<random>/` before the message is sent, and names it
 * in the message's `<chat-attachments>` manifest. A jailed agent's run never
 * sees `attachments/` (every chat of the agent shares one jail, and that folder
 * holds every web chat's files), so the agent could not open what the operator
 * attached. The browser cannot upload into the chat's own folder itself: only
 * the server can name it (`agents/sandbox/chat-folder-name.ts`). So when the
 * server accepts the message, each file the manifest names under `attachments/`
 * of the agent's own workspace is copied into the chat's folder, under its
 * operator subfolder, `media/inbound/<chat>/operator/<random>/`, and the manifest is
 * rewritten to name the copy: the agent reads it there, the web chat draws it
 * from there, and no other chat sees it. The original stays where the browser put it, so a bubble drawn
 * before the message came back still loads, and a retried send finds the same
 * copy (`placeInboundFile` reuses a file with the same content).
 *
 * WHO MAY ASK. Only the chat UI's own send calls this, at the three doors the
 * web chat sends through (`chat.appendMessage`, `agent`, `chat.send`), and the
 * operator's reply in an Inbox entry (`gateway/inbox-reply-files.ts`), and
 * never for a card press (A4 review, round 3): a channel's press reaches the
 * `agent` door with an operator client, and a press never carries an upload.
 * A manifest here is the browser's; a visitor's words never come through this,
 * so a manifest a visitor typed is never honoured. Only a regular file under
 * `attachments/` of the chat agent's own workspace is copied, and only while it
 * is still under it with every link resolved, and while neither `attachments/`
 * nor the chat's folder (or a folder on the way) is itself a link; anything
 * else in a manifest is left as it was. The operator's own copies are not
 * held to the visitors' upload quota, do not count toward it and are never
 * evicted, so the chat's history never shows a broken attachment; they go
 * only when the chat itself is deleted (`agents/sandbox/chat-upload-cleanup.ts`).
 * The original under `attachments/` stays.
 *
 * Every other agent's message is returned unchanged, as is a jailed chat's
 * when the instance cannot name the chat's folder (its files then stay hidden).
 */
export async function placeJailedChatWebUploads(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  message: string;
}): Promise<string> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey || !params.message.includes("<chat-attachments>")) {
    return params.message;
  }
  const agentId = resolveSessionAgentId({ sessionKey, config: params.cfg });
  if (!isAgentJailed(agentId, { sessionKey })) {
    return params.message;
  }
  const extracted = extractAttachmentManifestFromText(params.message);
  const chatDir = chatOperatorCopiesRelativeDir(sessionKey);
  const workspaceId = getAgentWorkspaceIdSync(agentId);
  if (extracted.attachments.length === 0 || !chatDir || !workspaceId) {
    return params.message;
  }
  const workspaceDir = resolveAgentWorkspaceDirSync(agentId, { config: params.cfg });
  const placedByPath = new Map<string, string | null>();
  let changed = false;
  const refs: ChatAttachmentManifestRef[] = [];
  for (const ref of extracted.attachments) {
    if (ref.workspaceId !== workspaceId) {
      refs.push(ref);
      continue;
    }
    const normalised = normalizeWebUploadPath(ref.path);
    if (!normalised) {
      refs.push(ref);
      continue;
    }
    let placed: string | null;
    if (placedByPath.has(normalised)) {
      placed = placedByPath.get(normalised) ?? null;
    } else {
      placed = await placeWebUpload(workspaceDir, chatDir, normalised);
      placedByPath.set(normalised, placed);
    }
    changed ||= placed !== null && placed !== ref.path;
    refs.push(placed ? { ...ref, path: placed } : ref);
  }
  return changed ? appendAttachmentManifestToText(extracted.text, refs) : params.message;
}

/** Normalised relative path under `attachments/`, or null when the reference does not name one. */
function normalizeWebUploadPath(refPath: string): string | null {
  const normalised = path.posix.normalize(refPath.replace(/\\/g, "/"));
  // How the reference is WRITTEN, not where it leads: a file under
  // `attachments/`, never the folder itself. Where it leads is judged below.
  if (path.posix.isAbsolute(normalised) || !relativeWithin(WEB_CHAT_UPLOADS_DIR, normalised, { realpath: false })) {
    return null;
  }
  return normalised;
}

/** The copy's workspace-relative path, or null when the reference is not a web upload this may move. */
async function placeWebUpload(workspaceDir: string, chatDir: string, normalised: string): Promise<string | null> {
  const source = containedPath(workspaceDir, normalised);
  const stat = source ? await fs.lstat(source).catch(() => null) : null;
  if (
    !source ||
    !stat?.isFile() ||
    !(await hasNoLinkOnTheWay(workspaceDir, WEB_CHAT_UPLOADS_DIR)) ||
    !(await isReallyUnder(path.join(workspaceDir, WEB_CHAT_UPLOADS_DIR), source))
  ) {
    return null;
  }
  // The copy keeps the upload's own random folder. Pasted pictures are all called image.png, and one folder takes only
  // so many files of one name (`MAX_NAME_ATTEMPTS` in `inbound-media-placement.ts`).
  const ownFolder = webUploadOwnFolder(path.posix.dirname(normalised));
  try {
    const placed = await placeInboundFile({
      source,
      workspaceDir,
      relativeDir: ownFolder ? path.posix.join(chatDir, ownFolder) : chatDir,
      maxBytes: stat.size,
      refuseLinkedFolders: true,
    });
    return placed.ok ? placed.relativePath : null;
  } catch (error) {
    // The path names the operator's file, so only the failure's code is logged.
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.name : "error");
    logVerbose(`jailed chat web upload: could not place a file in the chat's folder (${code})`);
    return null;
  }
}

/**
 * Is `file` inside `dir` once every link on the way is resolved? The copy
 * refuses a link as the file itself, but a directory link under `attachments/`
 * would otherwise carry a reference to a file somewhere else in the workspace
 * (A4 review, round 3).
 */
async function isReallyUnder(dir: string, file: string): Promise<boolean> {
  const [realDir, realFile] = await Promise.all([fs.realpath(dir), fs.realpath(file)]).catch(() => [null, null]);
  // Both sides already resolved: the comparison stays lexical, and the file
  // must be inside the folder, not the folder itself.
  return realDir !== null && realFile !== null && Boolean(relativeWithin(realDir, realFile, { realpath: false }));
}
