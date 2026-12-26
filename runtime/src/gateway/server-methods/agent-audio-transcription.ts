/**
 * Audio transcription for the agent RPC path.
 *
 * Separates audio attachments from non-audio, transcribes audio through the
 * shared media-understanding runner, and prepends the transcript to the
 * message text. Non-audio attachments pass through untouched.
 *
 * The shared runner owns provider selection, stored credential resolution,
 * model configuration, limits, proxy support, and API-key rotation. This
 * wrapper only adapts runtime attachments to its file-based contract, whether
 * they arrive as base64 or as a workspace reference.
 *
 * Decoding here, on the ordinary agent path, is what lets a voice note behave
 * like any other message: by the time it reaches the queue it is plain text, so
 * the existing rules decide whether it opens a new turn or steers the running
 * one. Nothing about the message has to declare which.
 */

import fs from "node:fs/promises";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { operatorLanguageForTurn } from "../../agents/prompt/operator-section.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { runForSandboxedReader, runInTurnUseScope } from "../../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { prepareAudioForTranscription } from "../../media-understanding/audio-silence.js";
import {
  emptyChainPoolRefusal,
  failedTranscriptionPoolRefusal,
} from "../../media-understanding/recording-pool-refusal.js";
import {
  RECORDING_TRANSCRIBER_REFUSAL,
  transcribeWithRecordingChain,
} from "../../media-understanding/recording-transcriber.js";
import { transcribeAudioFileWithProvider } from "../../media-understanding/runtime.js";
import { resolveWorkspaceAttachmentReference } from "../../media-understanding/workspace-attachment-preprocessor.js";
import { withTempDownloadPath } from "../../plugin-sdk/temp-path.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { transcriptionChain } from "../../voice/resolver/transcription.js";

// Accept ChatAttachment-shaped input (content: unknown) and runtime-check
// each attachment for a string content before attempting transcription.
// This matches the actual upstream type at the agent RPC call site.
interface ChatAttachmentLike {
  /** Raw RPC attachments carry this; the chat attachment shape does not. */
  type?: string;
  content?: unknown;
  mimeType?: string;
  fileName?: string;
  workspaceId?: unknown;
  path?: unknown;
  size?: unknown;
  origin?: unknown;
}

/**
 * Narrow browser attachments to what this surface is willing to transcribe.
 *
 * A microphone recording IS the message, so it must be decoded. Audio attached
 * with the paperclip is an ordinary file the operator may want converted,
 * analysed or merely stored, so transcribing it uninvited both guesses wrong
 * and bills for the guess.
 *
 * That policy previously lived only in the browser, which made it a convention
 * rather than a rule: any other caller forwarding a paperclip reference got it
 * transcribed regardless of intent. Enforcing it here makes it structural.
 *
 * Scoped deliberately to workspace references, which only the browser sends.
 * Inline base64 audio belongs to channels and extensions whose own surfaces
 * decide what to transcribe, and must keep working untouched.
 */
export function webchatTranscribableAttachments<T extends ChatAttachmentLike>(attachments: readonly T[]): T[] {
  return attachments.filter((attachment) => {
    if (typeof attachment?.mimeType !== "string") {
      return true;
    }
    if (!attachment.mimeType.startsWith("audio/")) {
      return true;
    }
    const isReference = typeof attachment.workspaceId === "string" && typeof attachment.path === "string";
    if (!isReference) {
      return true;
    }
    return attachment.origin === "voice-recorder";
  });
}

/**
 * Either the bytes inline, or a reference to a file already sitting in the
 * agent's workspace. A reference needs no temp copy: the file is already on
 * disk where the transcriber can read it.
 */
type NormalizedAttachment =
  | { kind: "inline"; content: string; mimeType?: string; fileName?: string }
  | {
      kind: "workspace";
      workspaceId: string;
      path: string;
      size: number;
      mimeType?: string;
      fileName?: string;
    };

interface TranscribeResult {
  message: string;
  nonAudioAttachments: ChatAttachmentLike[];
  voiceTranscriptionFailed?: true;
  /**
   * With `voiceTranscriptionFailed`, when the chat's pool is why (it holds no transcriber's account, or has transcription
   * switched off): what the sender is told instead of the generic failure, naming only the chat's own pool (for its own
   * person) and no account (`media-understanding/recording-pool-refusal.ts`).
   */
  refusal?: string;
}

type AudioFileTranscriber = typeof transcribeAudioFileWithProvider;

function asNormalized(att: ChatAttachmentLike): NormalizedAttachment | null {
  if (typeof att.content === "string") {
    return { kind: "inline", content: att.content, mimeType: att.mimeType, fileName: att.fileName };
  }
  if (
    typeof att.workspaceId === "string" &&
    att.workspaceId.trim() &&
    typeof att.path === "string" &&
    att.path.trim()
  ) {
    return {
      kind: "workspace",
      workspaceId: att.workspaceId,
      path: att.path,
      size: typeof att.size === "number" ? att.size : 0,
      mimeType: att.mimeType,
      fileName: att.fileName,
    };
  }
  return null;
}

/** What `transcribeAudioAttachments` is asked: the message, its clips, and the turn they are transcribed for. */
export type TranscribeAudioAttachmentsParams = {
  message: string;
  attachments: ChatAttachmentLike[];
  cfg: PlayerOneConfig;
  agentId?: string;
  /** The chat the audio was sent in: with the agent, who is speaking (`operatorLanguageForTurn`). */
  sessionKey?: string;
  agentDir?: string;
  /** Root for resolving workspace-reference audio. Without it, references are
   *  passed through untouched rather than guessed at. */
  workspaceRoot?: string;
  log?: { info?: (msg: string) => void; warn?: (msg: string) => void };
  transcribeFile?: AudioFileTranscriber;
  prepareAudio?: typeof prepareAudioForTranscription;
  /**
   * The turn the recording is transcribed for (T-1207): read at the door by the dictation rule
   * (`resolveDictationTurnUseContext`), so a transcriber account off for other people's use never hears an outsider's
   * recording, and the operator's own still does. Absent: judged an unknown turn (outside) at the key doors.
   */
  turnContext?: TurnUseContext;
};

export async function transcribeAudioAttachments(params: TranscribeAudioAttachmentsParams): Promise<TranscribeResult> {
  // A refusal is also saved in the chat, where its agent reads it: a sandboxed one is never told the pool's name.
  const transcribe = () =>
    sessionSandboxedOrUnknown({ cfg: params.cfg, sessionKey: params.sessionKey })
      ? runForSandboxedReader(() => transcribeAllAudio(params))
      : transcribeAllAudio(params);
  return params.turnContext ? await runInTurnUseScope(params.turnContext, transcribe) : await transcribe();
}

async function transcribeAllAudio(params: TranscribeAudioAttachmentsParams): Promise<TranscribeResult> {
  const audioAttachments: NormalizedAttachment[] = [];
  const nonAudioAttachments: ChatAttachmentLike[] = [];

  for (const att of params.attachments) {
    if (att.mimeType && att.mimeType.startsWith("audio/")) {
      const normalized = asNormalized(att);
      // A workspace reference is only usable when we know which root to resolve
      // it against. Without one, pass it through rather than guess at a path.
      if (normalized && (normalized.kind === "inline" || params.workspaceRoot)) {
        audioAttachments.push(normalized);
      } else {
        // Audio without a base64 string content -- pass through unchanged
        // so downstream code can decide what to do.
        nonAudioAttachments.push(att);
      }
    } else {
      nonAudioAttachments.push(att);
    }
  }

  if (audioAttachments.length === 0) {
    return { message: params.message, nonAudioAttachments: params.attachments };
  }

  const transcribeFile = params.transcribeFile ?? transcribeAudioFileWithProvider;
  const prepareAudio = params.prepareAudio ?? prepareAudioForTranscription;
  const transcripts: string[] = [];
  const agentDir = params.agentDir ?? (params.agentId ? resolveAgentDir(params.cfg, params.agentId) : undefined);
  // Every clip here is a recording that IS the message (the callers keep
  // paperclip audio out with `webchatTranscribableAttachments`), so it is in
  // the operator's language whenever the operator is the one speaking.
  const language = operatorLanguageForTurn({ agentId: params.agentId, sessionKey: params.sessionKey });
  const chain = transcriptionChain(params.cfg, params.agentId ? { agentId: params.agentId } : {});
  if (chain.length === 0) {
    params.log?.warn?.(`audio: ${RECORDING_TRANSCRIBER_REFUSAL}`);
    // Read in the recording's turn (`transcribeAudioAttachments` runs this in it), as the chain was.
    const refusal = emptyChainPoolRefusal(params.cfg);
    return {
      message: params.message,
      nonAudioAttachments,
      voiceTranscriptionFailed: true,
      ...(refusal ? { refusal } : {}),
    };
  }

  let refusal: string | undefined;
  for (const att of audioAttachments) {
    try {
      const mime = att.mimeType || "audio/webm";
      // Every provider in the chain gets the same hint; the next is tried only
      // when one cannot serve on its account (recording-transcriber.ts).
      const transcribeAt = (filePath: string, targetMime: string) =>
        transcribeWithRecordingChain(
          chain,
          (transcriber) =>
            transcribeFile({
              filePath,
              cfg: params.cfg,
              agentDir,
              mime: targetMime,
              ...transcriber,
              ...(language ? { language } : {}),
            }),
          params.log,
        );

      const transcribePrepared = async (
        sourcePath: string,
        fileName: string,
      ): Promise<{
        result?: Awaited<ReturnType<AudioFileTranscriber>>;
        trimmedMs: number;
        skippedNoSpeech?: true;
      }> => {
        const prepared = await prepareAudio({ filePath: sourcePath, fileName });
        if (prepared.kind === "silence") {
          return { trimmedMs: 0, skippedNoSpeech: true };
        }
        if (prepared.kind === "trimmed") {
          const trimmedResult = await withTempDownloadPath(
            { prefix: "webchat-voice-trim", fileName: prepared.fileName },
            async (trimmedPath) => {
              await fs.writeFile(trimmedPath, prepared.buffer);
              return await transcribeAt(trimmedPath, prepared.mime);
            },
          );
          return { result: trimmedResult, trimmedMs: prepared.trimmedMs };
        }
        return { result: await transcribeAt(sourcePath, mime), trimmedMs: 0 };
      };

      let outcome: {
        result?: Awaited<ReturnType<AudioFileTranscriber>>;
        trimmedMs: number;
        skippedNoSpeech?: true;
      };
      let sourceBytes: number;
      if (att.kind === "workspace") {
        // Already on disk in the agent's own workspace. Resolve it through the
        // shared safety check -- traversal, symlinks and identity -- rather
        // than joining paths here, then read it in place.
        const resolved = await resolveWorkspaceAttachmentReference({
          reference: {
            workspaceId: att.workspaceId,
            path: att.path,
            fileName: att.fileName || "recording.webm",
            mimeType: mime,
            size: att.size,
          },
          workspaceRoot: params.workspaceRoot!,
        });
        sourceBytes = resolved.size;
        outcome = await transcribePrepared(resolved.filePath, att.fileName || "recording.webm");
      } else {
        const buf = Buffer.from(att.content, "base64");
        sourceBytes = buf.length;
        outcome = await withTempDownloadPath(
          {
            prefix: "webchat-voice",
            fileName: att.fileName || "recording.webm",
          },
          async (filePath) => {
            await fs.writeFile(filePath, buf);
            return await transcribePrepared(filePath, att.fileName || "recording.webm");
          },
        );
      }

      if (outcome.skippedNoSpeech) {
        params.log?.info?.(`audio: ${sourceBytes} bytes skipped=no_speech`);
        continue;
      }
      const result = outcome.result;
      const transcript = result?.text?.trim();
      if (transcript) {
        transcripts.push(transcript);
        // Metadata only: who transcribed it and whether a language was sent, never the text.
        params.log?.info?.(
          `audio: transcribed ${sourceBytes} bytes -> ${transcript.length} chars (provider=${result?.provider ?? "?"} model=${result?.model ?? "?"} language=${language ?? "detected"} trimmedMs=${outcome.trimmedMs})`,
        );
      }
    } catch (err) {
      params.log?.warn?.(`audio: transcription error: ${err instanceof Error ? err.message : String(err)}`);
      refusal ??= failedTranscriptionPoolRefusal(err);
    }
  }

  const cleanedMessage = params.message.replace(/^\[Audio message\]\s*/i, "").trim();
  if (transcripts.length === 0) {
    return {
      message: params.message,
      nonAudioAttachments,
      voiceTranscriptionFailed: true,
      ...(refusal ? { refusal } : {}),
    };
  }
  const message = [transcripts.join("\n\n"), cleanedMessage].filter(Boolean).join("\n\n");
  return { message, nonAudioAttachments };
}
