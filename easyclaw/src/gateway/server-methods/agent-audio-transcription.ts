/**
 * Audio transcription for the agent RPC path.
 *
 * Separates audio attachments from non-audio, transcribes audio through the
 * shared media-understanding runner, and prepends the transcript to the
 * message text. Non-audio attachments pass through untouched.
 *
 * The shared runner owns provider selection, stored credential resolution,
 * model configuration, limits, proxy support, and API-key rotation. This
 * wrapper only adapts base64 gateway attachments to its file-based contract.
 */

import fs from "node:fs/promises";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/config.js";
import { transcribeAudioFileWithProvider } from "../../media-understanding/runtime.js";
import { withTempDownloadPath } from "../../plugin-sdk/temp-path.js";

// Accept ChatAttachment-shaped input (content: unknown) and runtime-check
// each attachment for a string content before attempting transcription.
// This matches the actual upstream type at the agent RPC call site.
interface ChatAttachmentLike {
  content?: unknown;
  mimeType?: string;
  fileName?: string;
}

interface NormalizedAttachment {
  content: string;
  mimeType?: string;
  fileName?: string;
}

interface TranscribeResult {
  message: string;
  nonAudioAttachments: ChatAttachmentLike[];
  voiceTranscriptionFailed?: true;
}

type AudioFileTranscriber = typeof transcribeAudioFileWithProvider;

function asNormalized(att: ChatAttachmentLike): NormalizedAttachment | null {
  if (typeof att.content !== "string") {
    return null;
  }
  return { content: att.content, mimeType: att.mimeType, fileName: att.fileName };
}

export async function transcribeAudioAttachments(params: {
  message: string;
  attachments: ChatAttachmentLike[];
  cfg: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  log?: { info?: (msg: string) => void; warn?: (msg: string) => void };
  transcribeFile?: AudioFileTranscriber;
}): Promise<TranscribeResult> {
  const audioAttachments: NormalizedAttachment[] = [];
  const nonAudioAttachments: ChatAttachmentLike[] = [];

  for (const att of params.attachments) {
    if (att.mimeType && att.mimeType.startsWith("audio/")) {
      const normalized = asNormalized(att);
      if (normalized) {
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
  const transcripts: string[] = [];
  const agentDir =
    params.agentDir ?? (params.agentId ? resolveAgentDir(params.cfg, params.agentId) : undefined);

  for (const att of audioAttachments) {
    try {
      const buf = Buffer.from(att.content, "base64");
      const result = await withTempDownloadPath(
        {
          prefix: "webchat-voice",
          fileName: att.fileName || "recording.webm",
        },
        async (filePath) => {
          await fs.writeFile(filePath, buf);
          return await transcribeFile({
            filePath,
            cfg: params.cfg,
            agentDir,
            mime: att.mimeType || "audio/webm",
            provider: "groq",
            model: "whisper-large-v3-turbo",
          });
        },
      );
      const transcript = result.text?.trim();
      if (transcript) {
        transcripts.push(transcript);
        params.log?.info?.(`audio: transcribed ${buf.length} bytes -> ${transcript.length} chars`);
      }
    } catch (err) {
      params.log?.warn?.(
        `audio: transcription error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const cleanedMessage = params.message.replace(/^\[Audio message\]\s*/i, "").trim();
  if (transcripts.length === 0) {
    return {
      message: params.message,
      nonAudioAttachments,
      voiceTranscriptionFailed: true,
    };
  }
  const message = [transcripts.join("\n\n"), cleanedMessage].filter(Boolean).join("\n\n");
  return { message, nonAudioAttachments };
}
