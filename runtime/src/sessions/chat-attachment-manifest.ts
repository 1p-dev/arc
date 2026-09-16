/**
 * Helpers for the `chat.appendMessage` runtime path: locating/creating
 * the target session file, encoding/decoding the attachment manifest
 * embedded in the message text, and transcribing audio attachments through
 * Easy's shared media-understanding service.
 *
 * Moved out of `plugin/src/chat-attachments.ts` by plugin-migration chunk 09
 * series B. `ensureAppendableSession` lives in `chat-append-session.ts` and is
 * re-exported here so callers see one module: the seam the last plugin caller
 * uses must not drag the Workspace layer and the media runtime behind it.
 *
 * Bodies verbatim from the plugin module.
 */

import * as nodePath from "path";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { transcribeAudioFileWithProvider } from "../media-understanding/runtime.js";
import { requireWorkspaceFileAccess } from "../workspaces/access.js";
import { workspaceGet } from "../workspaces/manager.js";
import { APPENDED_WITHOUT_RUN_FIELD } from "./appended-without-run.js";

/** The session-file half, kept in its own module for the seam's sake; see there. */
export { ensureAppendableSession } from "./chat-append-session.js";

export type ChatAppendRole = "user" | "assistant";

export type ChatAttachmentManifestRef = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  origin?: "voice-recorder";
};

const CHAT_ATTACHMENT_MANIFEST_START = "<chat-attachments>";
const CHAT_ATTACHMENT_MANIFEST_END = "</chat-attachments>";

/**
 * Build the transcript row for the append-only half of `chat.appendMessage`
 * (`startTurn=false`). A user row built here is stamped
 * `openclawAppendedWithoutRun` because no run is being started for it: see
 * `sessions/appended-without-run.ts` for why the interrupted-turn closer must
 * be able to tell those rows apart from a real dangling turn. Assistant rows
 * carry no mark -- they are already a reply, so they never look dangling.
 */
export function buildAppendedTranscriptMessage(params: {
  role: ChatAppendRole;
  message: string;
  timestamp: number;
  idempotencyKey?: string;
}) {
  return {
    role: params.role,
    // pi's contract: an assistant row carries content blocks, a user row may
    // carry a bare string. A bare string on an assistant row made every replay
    // repair it and made compaction throw (canonicalizeAssistantContent).
    content: params.role === "assistant" ? [{ type: "text", text: params.message }] : params.message,
    timestamp: params.timestamp,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.role === "user" ? { [APPENDED_WITHOUT_RUN_FIELD]: true } : {}),
  };
}

export function appendAttachmentManifestToText(text: string, refs: readonly ChatAttachmentManifestRef[]): string {
  if (refs.length === 0) {
    return text;
  }
  const manifest = `${CHAT_ATTACHMENT_MANIFEST_START}${JSON.stringify(refs)}${CHAT_ATTACHMENT_MANIFEST_END}`;
  return text.trim().length > 0 ? `${text}\n\n${manifest}` : manifest;
}

export function extractAttachmentManifestFromText(text: string): {
  text: string;
  attachments: ChatAttachmentManifestRef[];
} {
  const attachments: ChatAttachmentManifestRef[] = [];
  let remaining = text;

  while (true) {
    const start = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_START);
    const end = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_END);
    if (start === -1 || end === -1 || end < start) {
      break;
    }

    const before = remaining.slice(0, start).replace(/\s+$/, "");
    const after = remaining.slice(end + CHAT_ATTACHMENT_MANIFEST_END.length).replace(/^\s+/, "");
    const body = remaining.slice(start + CHAT_ATTACHMENT_MANIFEST_START.length, end).trim();
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const ref = item as Partial<ChatAttachmentManifestRef>;
          if (
            typeof ref.workspaceId === "string" &&
            typeof ref.path === "string" &&
            typeof ref.fileName === "string" &&
            typeof ref.mimeType === "string" &&
            typeof ref.size === "number"
          ) {
            attachments.push({
              workspaceId: ref.workspaceId,
              path: ref.path,
              fileName: ref.fileName,
              mimeType: ref.mimeType,
              size: ref.size,
              ...(ref.origin === "voice-recorder" ? { origin: ref.origin } : {}),
            });
          }
        }
      }
    } catch {
      // Ignore malformed manifests and keep parsing remaining text.
    }
    remaining = [before, after].filter(Boolean).join("\n\n");
  }

  if (attachments.length === 0) {
    return { text, attachments: [] };
  }
  return { text: remaining, attachments };
}

export async function requireChatAttachmentRefsAccess(
  refs: readonly ChatAttachmentManifestRef[],
  options: { agentId: string; sessionKey: string },
): Promise<void> {
  for (const ref of refs) {
    await requireWorkspaceFileAccess(
      ref.workspaceId,
      undefined,
      ref.path,
      { agentId: options.agentId, sessionKey: options.sessionKey },
      "use",
    );
  }
}

export async function transcribeAudioAttachmentRefs(
  refs: readonly ChatAttachmentManifestRef[],
  options: {
    config: Parameters<typeof transcribeAudioFileWithProvider>[0]["cfg"];
    agentId: string;
    logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
  },
): Promise<string[]> {
  const transcripts: string[] = [];
  let agentDir: string | undefined;
  for (const ref of refs) {
    if (!ref.mimeType.startsWith("audio/")) {
      continue;
    }
    try {
      const workspace = await workspaceGet(ref.workspaceId);
      if (!workspace?.localPath) {
        continue;
      }

      const workspaceRoot = nodePath.resolve(workspace.localPath);
      const absolute = nodePath.resolve(workspaceRoot, ref.path);
      const inWorkspace = absolute === workspaceRoot || absolute.startsWith(`${workspaceRoot}${nodePath.sep}`);
      if (!inWorkspace) {
        options.logger?.warn?.(`chat.appendMessage: rejected out-of-workspace audio path (${ref.path})`);
        continue;
      }

      agentDir ??= resolveAgentDir(options.config, options.agentId);
      const result = await transcribeAudioFileWithProvider({
        filePath: absolute,
        cfg: options.config,
        agentDir,
        mime: ref.mimeType || "audio/webm",
        provider: "groq",
        model: "whisper-large-v3-turbo",
      });
      const transcript = result.text?.trim() ?? "";
      if (!transcript) {
        continue;
      }
      transcripts.push(transcript);
      options.logger?.info?.(
        `chat.appendMessage: transcribed audio attachment ${ref.fileName} -> ${transcript.length} chars`,
      );
    } catch (error) {
      options.logger?.warn?.(`chat.appendMessage: audio transcription error: ${String(error)}`);
    }
  }
  return transcripts;
}
