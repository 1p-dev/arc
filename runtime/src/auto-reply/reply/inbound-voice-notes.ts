import type { EasyConfig } from "../../config/config.js";
import { logVerbose } from "../../globals.js";
import { extractMediaUserText } from "../../media-understanding/format.js";
import type { ChatAttachmentManifestRef } from "../../sessions/chat-attachment-manifest-codec.js";
import type { MsgContext } from "../templating.js";
import { finalizeInboundContext } from "./inbound-context.js";
import type { ImportedInboundMedia } from "./inbound-media-attachments.js";

type TranscribeAudioAttachments =
  typeof import("../../gateway/server-methods/agent-audio-transcription.js").transcribeAudioAttachments;

/**
 * Transcribe a channel message's voice notes through the web chat's own
 * voice-note step, the moment the message arrives, and make the transcript the
 * sender's words, exactly as a web voice note's is.
 *
 * Operator ruling, 2026-10-01: a voice note on Telegram, WhatsApp, Signal or
 * any channel goes through the same channel as a voice note recorded in the
 * web chat. So there is one owner, `transcribeAudioAttachments`
 * (`gateway/server-methods/agent-audio-transcription.ts`), the step the web
 * chat's voice notes take: the same transcriber chain and fallbacks
 * (`resolveRecordingTranscribers`), the same language hint, read from the
 * chat. The media understanding pass no longer transcribes audio on this path.
 *
 * The result has the web voice note's shape: the message is the transcript,
 * then the caption if there was one, and the recording rides the manifest as
 * an attachment of origin `voice-recorder`, which tells the model (the
 * `attachment` skill) that the transcript in front of it is that recording's.
 * The inbound media note leaves a transcribed voice note out, since a web
 * voice note has none. Runs before the message is read for commands, so a
 * spoken message is handled like a typed one, as it was.
 *
 * A recording that cannot be transcribed (no transcriber, an unsupported
 * codec, a file too large for the direct step) stays an ordinary audio
 * attachment the inbound media note names, so the agent still has it and can
 * say so; nothing is lost and nothing is invented.
 */
export async function transcribeInboundVoiceNotes(params: {
  ctx: MsgContext;
  cfg: EasyConfig;
  agentId: string;
  sessionKey?: string;
  imported: ImportedInboundMedia;
  /** Tests substitute the step; production loads the web chat's own. */
  transcribe?: TranscribeAudioAttachments;
}): Promise<ChatAttachmentManifestRef[]> {
  const { ctx, imported } = params;
  const refs = imported.files.map((file) => file.ref);
  const voiceNotes = imported.files.filter((file) => file.ref.mimeType.startsWith("audio/"));
  if (voiceNotes.length === 0 || !imported.workspaceDir) {
    return refs;
  }
  const transcribe =
    params.transcribe ??
    (await import("../../gateway/server-methods/agent-audio-transcription.js")).transcribeAudioAttachments;
  const result = await transcribe({
    message: "",
    attachments: voiceNotes.map(({ ref }) => ({ ...ref, origin: "voice-recorder" })),
    cfg: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    workspaceRoot: imported.workspaceDir,
    log: { warn: (message) => logVerbose(`inbound voice note: ${message}`) },
  });
  const transcript = result.message.trim();
  if (result.voiceTranscriptionFailed || !transcript) {
    return refs;
  }

  // The sender's own words, if any, without the channel's file placeholder
  // (`<media:audio>`), read as the media understanding pass reads them.
  const ownWords = [ctx.CommandBody, ctx.RawBody, ctx.Body]
    .map((value) => extractMediaUserText(value))
    .find((value) => Boolean(value));
  ctx.Body = [transcript, ownWords].filter(Boolean).join("\n\n");
  ctx.Transcript = transcript;
  ctx.CommandBody = ownWords ?? transcript;
  ctx.RawBody = ownWords ?? transcript;
  ctx.TranscribedVoiceNoteIndexes = voiceNotes.map((file) => file.index);
  finalizeInboundContext(ctx, { forceBodyForAgent: true, forceBodyForCommands: true });

  const audioCfg = params.cfg.tools?.media?.audio;
  if (audioCfg?.echoTranscript) {
    const { DEFAULT_ECHO_TRANSCRIPT_FORMAT, sendTranscriptEcho } =
      await import("../../media-understanding/echo-transcript.js");
    await sendTranscriptEcho({
      ctx,
      cfg: params.cfg,
      transcript,
      format: audioCfg.echoFormat ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT,
    });
  }

  const transcribed = new Set(voiceNotes.map((file) => file.ref));
  return refs.map((ref) => (transcribed.has(ref) ? { ...ref, origin: "voice-recorder" as const } : ref));
}
