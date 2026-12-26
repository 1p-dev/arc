/**
 * The files of an operator's reply in an Inbox entry, made ready for the agent as a chat message's are
 * (`server-methods/chat-queue.ts`), in safe order: every file the reply names, in its words or beside them, is checked
 * first on its original path; then, for a jailed agent, copied into the chat's own folder; then every resulting file is
 * checked again on the path the agent is told.
 *
 * This is the one place that decides which files a reply may carry. A reply with a file that doesn't pass is refused
 * whole, before anything is copied or queued.
 */

import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import {
  appendAttachmentManifestToText,
  type ChatAttachmentManifestRef,
  extractAttachmentManifestFromText,
  isVoiceRecording,
  liftAttachmentManifest,
} from "../sessions/chat-attachment-manifest-codec.js";
import { verifyWorkspaceFileForSession } from "../sessions/inbound-read-grants-resolve.js";
import type { InboundFileReadGrantRef } from "../sessions/inbound-read-grants.js";
import { placeJailedChatWebUploads } from "../sessions/jailed-chat-web-uploads.js";
import { getAgentWorkspaceIdSync } from "../workspaces/manager.js";

export type InboxReplyFiles =
  | {
      ok: true;
      /** Explicitly true when the reply carries checked files, never inferred by comparing strings. */
      hasFiles: boolean;
      /** The operator's words (with any stray manifest tags neutralized), then the checked files as a manifest. */
      text: string;
      /** The recordings the queue transcribes before the turn. Every other file goes by name, for the agent to open. */
      attachments: ChatAttachmentManifestRef[];
      /** Exact checked workspace files that travel with the queued turn for turn-scoped read grants. */
      readGrants: InboundFileReadGrantRef[];
    }
  | { ok: false; message: string };

/** What the person reads when a file doesn't pass. Their words and files go back in the box. */
export function replyFileRefusal(fileName: string): string {
  return `The agent can't open "${fileName}", so your reply wasn't sent.`;
}

/** What the person reads when a recording is empty, or lies where the queue does not read it from. */
export const REPLY_RECORDING_REFUSAL = "This voice note can't be turned into text here, so your reply wasn't sent.";

type CheckedOriginalReplyFiles =
  | { ok: true; hasFiles: false; text: string }
  | {
      ok: true;
      hasFiles: true;
      text: string;
      liftedCount: number;
      firstFileName: string;
      canonicalFiles: ChatAttachmentManifestRef[];
      ownWorkspaceId: string | null;
      jailed: boolean;
    }
  | { ok: false; message: string };

async function verifyOriginalInboxReplyFiles(params: {
  agentId: string;
  sessionKey?: string;
  projectId?: string;
  text: string;
  attachments: readonly ChatAttachmentManifestRef[];
  warn?: (message: string) => void;
}): Promise<CheckedOriginalReplyFiles> {
  const lifted = liftAttachmentManifest(params.text, params.attachments);
  if (lifted.attachments.length === 0) {
    return { ok: true, hasFiles: false, text: lifted.text };
  }
  const ownWorkspaceId = getAgentWorkspaceIdSync(params.agentId);
  const jailed = isAgentJailed(params.agentId, params.sessionKey ? { sessionKey: params.sessionKey } : undefined);

  // Phase 1: check every original file and recording BEFORE copying anything or creating a fresh chat.
  const canonicalFiles: ChatAttachmentManifestRef[] = [];
  for (const file of lifted.attachments) {
    try {
      const verified = await verifyWorkspaceFileForSession({
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        ...(params.projectId ? { projectId: params.projectId } : {}),
        agentId: params.agentId,
        jailed,
        ownWorkspaceId,
        workspaceId: file.workspaceId,
        rawPath: file.path,
        allowPendingJailedUpload: true,
      });
      // Normalize to the canonical DB workspace id so the manifest text and readGrants stay aligned across slug renames.
      canonicalFiles.push({ ...file, workspaceId: verified.workspaceId });
    } catch (error) {
      // The reason can name a path or a workspace, so only its kind is logged.
      params.warn?.(`inbox reply refused: a file did not pass (${error instanceof Error ? error.name : typeof error})`);
      return { ok: false, message: replyFileRefusal(file.fileName) };
    }
  }
  // The queue reads a recording from the agent's own workspace. Check before copying so a refused recording leaves no copy.
  const liftedRecordings = canonicalFiles.filter(isVoiceRecording);
  if (liftedRecordings.some((file) => file.workspaceId !== ownWorkspaceId || file.size <= 0)) {
    return { ok: false, message: REPLY_RECORDING_REFUSAL };
  }
  return {
    ok: true,
    hasFiles: true,
    text: lifted.text,
    liftedCount: lifted.attachments.length,
    firstFileName: lifted.attachments[0].fileName,
    canonicalFiles,
    ownWorkspaceId,
    jailed,
  };
}

/**
 * Read-only preflight run before creating a fresh reply session so a refused
 * file never leaves an empty chat behind.
 */
export async function preflightInboxReplyFiles(params: {
  agentId: string;
  projectId?: string;
  text: string;
  attachments: readonly ChatAttachmentManifestRef[];
  warn?: (message: string) => void;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const checked = await verifyOriginalInboxReplyFiles(params);
  return checked.ok ? { ok: true } : checked;
}

export async function prepareInboxReplyFiles(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  text: string;
  attachments: readonly ChatAttachmentManifestRef[];
  warn?: (message: string) => void;
}): Promise<InboxReplyFiles> {
  const { cfg, sessionKey } = params;
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const checked = await verifyOriginalInboxReplyFiles({
    agentId,
    sessionKey,
    text: params.text,
    attachments: params.attachments,
    warn: params.warn,
  });
  if (!checked.ok) {
    return checked;
  }
  if (!checked.hasFiles) {
    return { ok: true, hasFiles: false, text: checked.text, attachments: [], readGrants: [] };
  }
  const { canonicalFiles, ownWorkspaceId, jailed } = checked;

  // Phase 2: place copies for a jailed agent's chat.
  const text = await placeJailedChatWebUploads({
    cfg,
    sessionKey,
    message: appendAttachmentManifestToText(checked.text, canonicalFiles),
  });
  // What the agent will read is what is checked again.
  const files = extractAttachmentManifestFromText(text).attachments;
  if (files.length !== checked.liftedCount) {
    return { ok: false, message: replyFileRefusal(checked.firstFileName) };
  }

  // Phase 3: check every resulting file on the exact path the agent is told, and record its turn-scoped read grant.
  const readGrants: InboundFileReadGrantRef[] = [];
  for (const file of files) {
    try {
      const verified = await verifyWorkspaceFileForSession({
        sessionKey,
        agentId,
        jailed,
        ownWorkspaceId,
        workspaceId: file.workspaceId,
        rawPath: file.path,
        allowPendingJailedUpload: false,
      });
      readGrants.push({ workspaceId: verified.workspaceId, path: verified.relativePath });
    } catch (error) {
      params.warn?.(`inbox reply refused: a file did not pass (${error instanceof Error ? error.name : typeof error})`);
      return { ok: false, message: replyFileRefusal(file.fileName) };
    }
  }
  const recordings = files.filter(isVoiceRecording);
  if (recordings.some((file) => file.workspaceId !== ownWorkspaceId || file.size <= 0)) {
    return { ok: false, message: REPLY_RECORDING_REFUSAL };
  }
  return { ok: true, hasFiles: true, text, attachments: recordings, readGrants };
}
