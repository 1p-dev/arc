import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import { withInboundTurnUseScope } from "player-one/plugin-sdk/reply-runtime";
import { logVerbose } from "player-one/plugin-sdk/runtime-env";

type DiscordAudioAttachment = {
  content_type?: string;
  url?: string;
};

function collectAudioAttachments(attachments: DiscordAudioAttachment[] | undefined): DiscordAudioAttachment[] {
  if (!Array.isArray(attachments)) {
    return [];
  }
  return attachments.filter((att) => att.content_type?.startsWith("audio/"));
}

export async function resolveDiscordPreflightAudioMentionContext(params: {
  message: {
    attachments?: DiscordAudioAttachment[];
    content?: string;
  };
  isDirectMessage: boolean;
  shouldRequireMention: boolean;
  mentionRegexes: RegExp[];
  cfg: PlayerOneConfig;
  /** The message's turn, as its run will read it (T-1207): the session it goes to and who sent it. */
  turn: { sessionKey: string; senderId: string };
  abortSignal?: AbortSignal;
}): Promise<{
  hasAudioAttachment: boolean;
  hasTypedText: boolean;
  transcript?: string;
}> {
  const audioAttachments = collectAudioAttachments(params.message.attachments);
  const hasAudioAttachment = audioAttachments.length > 0;
  const hasTypedText = Boolean(params.message.content?.trim());
  const needsPreflightTranscription =
    !params.isDirectMessage &&
    params.shouldRequireMention &&
    hasAudioAttachment &&
    // `baseText` includes media placeholders; gate on typed text only.
    !hasTypedText &&
    params.mentionRegexes.length > 0;

  let transcript: string | undefined;
  if (needsPreflightTranscription) {
    if (params.abortSignal?.aborted) {
      return {
        hasAudioAttachment,
        hasTypedText,
      };
    }
    try {
      const { transcribeFirstAudio } = await import("./preflight-audio.runtime.js");
      if (params.abortSignal?.aborted) {
        return {
          hasAudioAttachment,
          hasTypedText,
        };
      }
      const audioUrls = audioAttachments
        .map((att) => att.url)
        .filter((url): url is string => typeof url === "string" && url.length > 0);
      if (audioUrls.length > 0) {
        // Before the message's run, so outside its turn scope: the message's own turn, read by the core's reader as its
        // run will read it, judges the account that transcribes it (T-1207). A guild message is a shared chat's.
        const turnCtx = {
          Provider: "discord",
          Surface: "discord",
          ChatType: "channel",
          SessionKey: params.turn.sessionKey,
          SenderId: params.turn.senderId,
          From: `discord:${params.turn.senderId}`,
        };
        transcript = await withInboundTurnUseScope(
          { ctx: turnCtx, cfg: params.cfg, sessionKey: params.turn.sessionKey },
          () =>
            transcribeFirstAudio({
              ctx: {
                MediaUrls: audioUrls,
                MediaTypes: audioAttachments
                  .map((att) => att.content_type)
                  .filter((contentType): contentType is string => Boolean(contentType)),
              },
              cfg: params.cfg,
              agentDir: undefined,
            }),
        );
        if (params.abortSignal?.aborted) {
          transcript = undefined;
        }
      }
    } catch (err) {
      logVerbose(`discord: audio preflight transcription failed: ${String(err)}`);
    }
  }

  return {
    hasAudioAttachment,
    hasTypedText,
    transcript,
  };
}
