import { Type } from "@sinclair/typebox";
import { SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { textToSpeech } from "../../tts/tts.js";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";
import type { AnyAgentTool } from "./common.js";
import { readStringParam } from "./common.js";

const TtsToolSchema = Type.Object({
  text: Type.String({ description: "Text to convert to speech." }),
  channel: Type.Optional(Type.String({ description: "Optional channel id to pick output format (e.g. telegram)." })),
});

export function createTtsTool(opts?: {
  config?: PlayerOneConfig;
  agentChannel?: GatewayMessageChannel;
  agentId?: string;
}): AnyAgentTool {
  return {
    label: "TTS",
    name: "tts",
    description: `Convert text to speech. Audio is delivered automatically from the tool result — reply with ${SILENT_REPLY_TOKEN} after a successful call to avoid duplicate messages.`,
    parameters: TtsToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const text = readStringParam(params, "text", { required: true });
      const channel = readStringParam(params, "channel");
      const cfg = opts?.config ?? loadConfig();
      const result = await textToSpeech({
        text,
        cfg,
        channel: channel ?? opts?.agentChannel,
        // An agent with a voice of its own speaks on that voice's provider or not at all.
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      });

      if (result.success && result.audioPath) {
        return {
          // A later row of the Spoken replies list than the first spoke: the agent is told, to say so.
          content: [
            {
              type: "text",
              text: result.notice ? `Generated audio reply. ${result.notice}` : "Generated audio reply.",
            },
          ],
          details: {
            audioPath: result.audioPath,
            provider: result.provider,
            media: {
              mediaUrl: result.audioPath,
              ...(result.voiceCompatible ? { audioAsVoice: true } : {}),
            },
          },
        };
      }

      return {
        content: [
          {
            type: "text",
            text: [result.error ?? "TTS conversion failed", result.notSpokenNotice].filter(Boolean).join(" "),
          },
        ],
        details: { error: result.error },
      };
    },
  };
}
