/**
 * Audio transcription for the agent RPC path.
 *
 * Separates audio attachments from non-audio, transcribes audio via Groq
 * Whisper, and prepends the transcript to the message text. Non-audio
 * attachments pass through untouched.
 *
 * Falls back gracefully: if GROQ_API_KEY is missing or transcription fails,
 * audio is silently dropped (same as current behaviour without this module).
 */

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
}

function asNormalized(att: ChatAttachmentLike): NormalizedAttachment | null {
  if (typeof att.content !== "string") {
    return null;
  }
  return { content: att.content, mimeType: att.mimeType, fileName: att.fileName };
}

export async function transcribeAudioAttachments(params: {
  message: string;
  attachments: ChatAttachmentLike[];
  log?: { info?: (msg: string) => void; warn?: (msg: string) => void };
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

  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) {
    params.log?.warn?.("audio: GROQ_API_KEY not set, cannot transcribe");
    return { message: params.message, nonAudioAttachments };
  }

  let message = params.message;

  for (const att of audioAttachments) {
    try {
      const buf = Buffer.from(att.content, "base64");
      const blob = new Blob([buf], { type: att.mimeType || "audio/webm" });
      const form = new FormData();
      form.append("file", blob, att.fileName || "recording.webm");
      form.append("model", "whisper-large-v3-turbo");

      const resp = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${groqKey}` },
        body: form,
      });

      if (resp.ok) {
        const data = (await resp.json()) as { text?: string };
        const transcript = data.text?.trim();
        if (transcript) {
          // Strip the "[Audio message]" placeholder the UI sends
          const cleaned = message.replace(/^\[Audio message\]\s*/i, "").trim();
          message = cleaned ? `${transcript}\n\n${cleaned}` : transcript;
          params.log?.info?.(
            `audio: transcribed ${buf.length} bytes -> ${transcript.length} chars`,
          );
        }
      } else {
        const errText = await resp.text().catch(() => "unknown");
        params.log?.warn?.(
          `audio: transcription failed (${resp.status}): ${errText.slice(0, 200)}`,
        );
      }
    } catch (err) {
      params.log?.warn?.(
        `audio: transcription error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { message, nonAudioAttachments };
}
