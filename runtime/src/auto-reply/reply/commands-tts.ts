import { logVerbose } from "../../globals.js";
import { type TurnUseContext, UNKNOWN_TURN_USE_CONTEXT } from "../../sessions/turn-use-context.js";
import { getSpeechProvider, normalizeSpeechProviderId } from "../../tts/provider-registry.js";
import {
  getLastTtsAttempt,
  getTtsMaxLength,
  getTtsProvider,
  placeSpeechProviderFirst,
  isSummarizationEnabled,
  isTtsEnabled,
  isTtsProviderConfigured,
  resolveTtsConfig,
  resolveTtsPrefsPath,
  setLastTtsAttempt,
  setSummarizationEnabled,
  setTtsEnabled,
  setTtsMaxLength,
  speechProviderConnectionStatus,
  textToSpeech,
} from "../../tts/tts.js";
import type { ReplyPayload } from "../types.js";
import { commandChatIsOutside, requireChannelOwnerCommand, requireDirectOwnerCommand } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import { commandFailureText } from "./failure-reply.js";
import { inboundTurnUseContext } from "./inbound-turn-use.js";

type ParsedTtsCommand = {
  action: string;
  args: string;
};

function parseTtsCommand(normalized: string): ParsedTtsCommand | null {
  // Accept `/tts` and `/tts <action> [args]` as a single control surface.
  if (normalized === "/tts") {
    return { action: "status", args: "" };
  }
  if (!normalized.startsWith("/tts ")) {
    return null;
  }
  const rest = normalized.slice(5).trim();
  if (!rest) {
    return { action: "status", args: "" };
  }
  const [action, ...tail] = rest.split(/\s+/);
  return { action: action.toLowerCase(), args: tail.join(" ").trim() };
}

function ttsUsage(): ReplyPayload {
  // Keep usage in one place so help/validation stays consistent.
  return {
    text:
      `🔊 **TTS (Text-to-Speech) Help**\n\n` +
      `**Commands:**\n` +
      `• /tts on — Enable automatic TTS for replies\n` +
      `• /tts off — Disable TTS\n` +
      `• /tts status — Show current settings\n` +
      `• /tts provider [name] — View/change provider\n` +
      `• /tts limit [number] — View/change text limit\n` +
      `• /tts summary [on|off] — View/change auto-summary\n` +
      `• /tts audio <text> — Generate audio from text\n\n` +
      `**Providers:**\n` +
      `• microsoft — Microsoft Edge-backed speech (default fallback)\n` +
      `• openai — High quality (speaks on the OpenAI connection, Admin → Accounts & Pools)\n` +
      `• elevenlabs — Premium voices (speaks on the ElevenLabs connection, Admin → Accounts & Pools)\n\n` +
      `**Text Limit (default: 1500, max: 4096):**\n` +
      `When text exceeds the limit:\n` +
      `• Summary ON: AI summarizes, then generates audio\n` +
      `• Summary OFF: Truncates text, then generates audio\n\n` +
      `**Examples:**\n` +
      `/tts provider microsoft\n` +
      `/tts limit 2000\n` +
      `/tts audio Hello, this is a test!`,
  };
}

export const handleTtsCommands: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const parsed = parseTtsCommand(params.command.commandBodyNormalized);
  if (!parsed) {
    return null;
  }

  if (!params.command.isAuthorizedSender) {
    logVerbose(`Ignoring TTS command from unauthorized sender: ${params.command.senderId || "<unknown>"}`);
    return { shouldContinue: false };
  }

  const config = resolveTtsConfig(params.cfg);
  const prefsPath = resolveTtsPrefsPath(config);
  const action = parsed.action;
  const args = parsed.args;

  if (action === "help") {
    return { shouldContinue: false, reply: ttsUsage() };
  }

  if (action !== "status") {
    const channelOwnerRefusal = requireChannelOwnerCommand(params, action === "provider" ? "/tts provider" : "/tts");
    if (channelOwnerRefusal) {
      return channelOwnerRefusal;
    }
  }

  if (action === "on") {
    setTtsEnabled(prefsPath, true);
    return { shouldContinue: false, reply: { text: "🔊 TTS enabled." } };
  }

  if (action === "off") {
    setTtsEnabled(prefsPath, false);
    return { shouldContinue: false, reply: { text: "🔇 TTS disabled." } };
  }

  if (action === "audio") {
    if (!args.trim()) {
      return {
        shouldContinue: false,
        reply: {
          text:
            `🎤 Generate audio from text.\n\n` +
            `Usage: /tts audio <text>\n` +
            `Example: /tts audio Hello, this is a test!`,
        },
      };
    }

    let turnContext: TurnUseContext;
    try {
      turnContext = inboundTurnUseContext({
        ctx: params.ctx,
        cfg: params.cfg,
        sessionKey: params.sessionKey,
      });
    } catch {
      turnContext = UNKNOWN_TURN_USE_CONTEXT;
    }

    const start = Date.now();
    const result = await textToSpeech({
      text: args,
      cfg: params.cfg,
      channel: params.command.channel,
      prefsPath,
      turnContext,
    });

    if (result.success && result.audioPath) {
      // Store last attempt for `/tts status`.
      setLastTtsAttempt({
        timestamp: Date.now(),
        success: true,
        textLength: args.length,
        summarized: false,
        provider: result.provider,
        latencyMs: result.latencyMs,
      });
      const payload: ReplyPayload = {
        mediaUrl: result.audioPath,
        audioAsVoice: result.voiceCompatible === true,
      };
      return { shouldContinue: false, reply: payload };
    }

    // Store failure details for `/tts status`.
    setLastTtsAttempt({
      timestamp: Date.now(),
      success: false,
      textLength: args.length,
      summarized: false,
      error: result.error,
      latencyMs: Date.now() - start,
    });
    const rawError = result.error ?? "unknown error";
    const shown = `❌ Error generating audio: ${rawError}`;
    return {
      shouldContinue: false,
      reply: {
        text: commandFailureText(params, {
          shown,
          reason: rawError,
          runId: params.opts?.runId,
        }),
      },
    };
  }

  if (action === "provider") {
    const ownerRefusal = requireDirectOwnerCommand(params, "/tts provider");
    if (ownerRefusal) {
      return ownerRefusal;
    }
    const currentProvider = getTtsProvider(params.cfg);
    if (!args.trim()) {
      const hasOpenAI = isTtsProviderConfigured(config, "openai", params.cfg);
      const hasElevenLabs = isTtsProviderConfigured(config, "elevenlabs", params.cfg);
      const hasMicrosoft = isTtsProviderConfigured(config, "microsoft", params.cfg);
      return {
        shouldContinue: false,
        reply: {
          text:
            `🎙️ TTS provider\n` +
            `First in the Spoken replies list: ${currentProvider}\n` +
            `OpenAI connected: ${hasOpenAI ? "✅" : "❌"}\n` +
            `ElevenLabs connected: ${hasElevenLabs ? "✅" : "❌"}\n` +
            `Microsoft enabled: ${hasMicrosoft ? "✅" : "❌"}\n` +
            `Usage: /tts provider openai | elevenlabs | microsoft`,
        },
      };
    }

    const requested = args.trim().toLowerCase();
    if (requested !== "edge" && !getSpeechProvider(requested, params.cfg)) {
      return { shouldContinue: false, reply: ttsUsage() };
    }

    const nextProvider = normalizeSpeechProviderId(requested) ?? requested;
    const placed = await placeSpeechProviderFirst(nextProvider, params.cfg);
    if (!placed.ok) {
      return { shouldContinue: false, reply: { text: `❌ ${placed.reason}` } };
    }
    return {
      shouldContinue: false,
      reply: {
        text: `✅ TTS provider set to ${nextProvider}: it is first in the Spoken replies list (Admin > Voice > Services).`,
      },
    };
  }

  if (action === "limit") {
    if (!args.trim()) {
      const currentLimit = getTtsMaxLength(prefsPath);
      return {
        shouldContinue: false,
        reply: {
          text:
            `📏 TTS limit: ${currentLimit} characters.\n\n` +
            `Text longer than this triggers summary (if enabled).\n` +
            `Range: 100-4096 chars (Telegram max).\n\n` +
            `To change: /tts limit <number>\n` +
            `Example: /tts limit 2000`,
        },
      };
    }
    const next = Number.parseInt(args.trim(), 10);
    if (!Number.isFinite(next) || next < 100 || next > 4096) {
      return {
        shouldContinue: false,
        reply: { text: "❌ Limit must be between 100 and 4096 characters." },
      };
    }
    setTtsMaxLength(prefsPath, next);
    return {
      shouldContinue: false,
      reply: { text: `✅ TTS limit set to ${next} characters.` },
    };
  }

  if (action === "summary") {
    if (!args.trim()) {
      const enabled = isSummarizationEnabled(prefsPath);
      const maxLen = getTtsMaxLength(prefsPath);
      return {
        shouldContinue: false,
        reply: {
          text:
            `📝 TTS auto-summary: ${enabled ? "on" : "off"}.\n\n` +
            `When text exceeds ${maxLen} chars:\n` +
            `• ON: summarizes text, then generates audio\n` +
            `• OFF: truncates text, then generates audio\n\n` +
            `To change: /tts summary on | off`,
        },
      };
    }
    const requested = args.trim().toLowerCase();
    if (requested !== "on" && requested !== "off") {
      return { shouldContinue: false, reply: ttsUsage() };
    }
    setSummarizationEnabled(prefsPath, requested === "on");
    return {
      shouldContinue: false,
      reply: {
        text: requested === "on" ? "✅ TTS auto-summary enabled." : "❌ TTS auto-summary disabled.",
      },
    };
  }

  if (action === "status") {
    const enabled = isTtsEnabled(config, prefsPath);
    const maxLength = getTtsMaxLength(prefsPath);
    const summarize = isSummarizationEnabled(prefsPath);
    if (commandChatIsOutside(params)) {
      return {
        shouldContinue: false,
        reply: {
          text: [
            "📊 TTS status",
            `State: ${enabled ? "✅ enabled" : "❌ disabled"}`,
            `Text limit: ${maxLength} chars`,
            `Auto-summary: ${summarize ? "on" : "off"}`,
          ].join("\n"),
        },
      };
    }
    const provider = getTtsProvider(params.cfg);
    const hasKey = isTtsProviderConfigured(config, provider, params.cfg);
    // A provider that speaks on a connection that cannot serve says why, with the way to the Accounts page.
    const connection = speechProviderConnectionStatus(provider, params.cfg);
    const last = getLastTtsAttempt();
    const lines = [
      "📊 TTS status",
      `State: ${enabled ? "✅ enabled" : "❌ disabled"}`,
      `Provider: ${provider} (${hasKey ? "✅ configured" : "❌ not configured"})`,
      ...(connection && !connection.connected ? [connection.message] : []),
      `Text limit: ${maxLength} chars`,
      `Auto-summary: ${summarize ? "on" : "off"}`,
    ];
    if (last) {
      const timeAgo = Math.round((Date.now() - last.timestamp) / 1000);
      lines.push("");
      lines.push(`Last attempt (${timeAgo}s ago): ${last.success ? "✅" : "❌"}`);
      lines.push(`Text: ${last.textLength} chars${last.summarized ? " (summarized)" : ""}`);
      if (last.success) {
        lines.push(`Provider: ${last.provider ?? "unknown"}`);
        lines.push(`Latency: ${last.latencyMs ?? 0}ms`);
      } else if (last.error) {
        lines.push(`Error: ${last.error}`);
      }
    }
    return { shouldContinue: false, reply: { text: lines.join("\n") } };
  }

  return { shouldContinue: false, reply: ttsUsage() };
};
