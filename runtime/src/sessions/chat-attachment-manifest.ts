/**
 * Helpers for the `chat.appendMessage` runtime path: locating/creating
 * the target session file, encoding/decoding the attachment manifest
 * embedded in the message text, and transcribing audio attachments through
 * Player One's shared media-understanding service.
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
import { operatorLanguageForTurn } from "../agents/prompt/operator-section.js";
import {
  emptyChainPoolRefusal,
  failedTranscriptionPoolRefusal,
} from "../media-understanding/recording-pool-refusal.js";
import {
  RECORDING_TRANSCRIBER_REFUSAL,
  type RecordingTranscriber,
  transcribeWithRecordingChain,
} from "../media-understanding/recording-transcriber.js";
import { transcribeAudioFileWithProvider } from "../media-understanding/runtime.js";
import { transcriptionChain } from "../voice/resolver/transcription.js";
import { requireWorkspaceFileAccess } from "../workspaces/access.js";
import { workspaceGet } from "../workspaces/manager.js";
import { APPENDED_WITHOUT_RUN_FIELD } from "./appended-without-run.js";
import type { ChatAttachmentManifestRef } from "./chat-attachment-manifest-codec.js";

/** The session-file half, kept in its own module for the seam's sake; see there. */
export { ensureAppendableSession } from "./chat-append-session.js";

/** The pure text codec, kept out of this module's Workspace and media graph; see there. */
export { appendAttachmentManifestToText, extractAttachmentManifestFromText } from "./chat-attachment-manifest-codec.js";
export type { ChatAttachmentManifestRef };

export type ChatAppendRole = "user" | "assistant";

/**
 * Build the transcript row for the append-only half of `chat.appendMessage`
 * (`startTurn=false`). A user row built here is stamped
 * `playerOneAppendedWithoutRun` because no run is being started for it: see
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
    /** The chat the audio was sent in: with the agent, who is speaking (`operatorLanguageForTurn`). */
    sessionKey: string;
    logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
    /** Told what to say to the sender each time the chat's account pool is why a recording was not transcribed. */
    onPoolRefusal?: (refusal: string) => void;
  },
): Promise<string[]> {
  const reportPoolRefusal = (refusal: string | undefined) => {
    if (refusal) {
      options.onPoolRefusal?.(refusal);
    }
  };
  const transcripts: string[] = [];
  let agentDir: string | undefined;
  // A voice recording is the operator speaking in their own chat; an uploaded
  // audio file can be anybody in any language, so it is left to detection.
  const voiceLanguage = operatorLanguageForTurn({ agentId: options.agentId, sessionKey: options.sessionKey });
  // Who transcribes, in order, read once, at the first audio attachment.
  let chain: RecordingTranscriber[] | null = null;
  for (const ref of refs) {
    if (!ref.mimeType.startsWith("audio/")) {
      continue;
    }
    if (chain === null) {
      chain = transcriptionChain(options.config);
      if (chain.length === 0) {
        options.logger?.warn?.(`chat.appendMessage: ${RECORDING_TRANSCRIBER_REFUSAL}`);
        reportPoolRefusal(emptyChainPoolRefusal(options.config));
      }
    }
    if (chain.length === 0) {
      break;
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
      const language = voiceLanguage && ref.origin === "voice-recorder" ? voiceLanguage : undefined;
      const resolvedAgentDir = agentDir;
      const result = await transcribeWithRecordingChain(
        chain,
        (transcriber) =>
          transcribeAudioFileWithProvider({
            filePath: absolute,
            cfg: options.config,
            agentDir: resolvedAgentDir,
            mime: ref.mimeType || "audio/webm",
            ...transcriber,
            ...(language ? { language } : {}),
          }),
        options.logger,
      );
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
      reportPoolRefusal(failedTranscriptionPoolRefusal(error));
    }
  }
  return transcripts;
}
