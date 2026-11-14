import { loadConfig } from "../../config/config.js";
import { getSpeechProvider, listSpeechProviders, normalizeSpeechProviderId } from "../../tts/provider-registry.js";
import {
  openaiTtsModels,
  openaiTtsVoices,
  getTtsProvider,
  isTtsEnabled,
  isTtsProviderConfigured,
  resolveTtsAutoMode,
  resolveTtsConfig,
  resolveTtsPrefsPath,
  placeSpeechProviderFirst,
  readSpeechOrder,
  setTtsEnabled,
  speechProviderConnectionStatus,
  textToSpeech,
} from "../../tts/tts.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

export const ttsHandlers: GatewayRequestHandlers = {
  "tts.status": async ({ respond }) => {
    try {
      const cfg = loadConfig();
      const config = resolveTtsConfig(cfg);
      const prefsPath = resolveTtsPrefsPath(config);
      // The Spoken replies list: the provider that speaks now, and the rows behind it that can serve.
      const provider = getTtsProvider(cfg);
      const autoMode = resolveTtsAutoMode({ config, prefsPath });
      const fallbackProviders = readSpeechOrder(cfg).candidates.filter((candidate) => candidate !== provider);
      respond(true, {
        enabled: isTtsEnabled(config, prefsPath),
        auto: autoMode,
        provider,
        fallbackProvider: fallbackProviders[0] ?? null,
        fallbackProviders,
        prefsPath,
        // The provider's connection when it speaks on one: connected, or the seam's
        // reason and the sentence naming the Providers page.
        connection: speechProviderConnectionStatus(provider, cfg) ?? null,
        // OpenAI and ElevenLabs speak on their connection (one-provider-connection, phase 6).
        hasOpenAIKey: isTtsProviderConfigured(config, "openai", cfg),
        hasElevenLabsKey: isTtsProviderConfigured(config, "elevenlabs", cfg),
        microsoftEnabled: isTtsProviderConfigured(config, "microsoft", cfg),
      });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "tts.enable": async ({ respond }) => {
    try {
      const cfg = loadConfig();
      const config = resolveTtsConfig(cfg);
      const prefsPath = resolveTtsPrefsPath(config);
      setTtsEnabled(prefsPath, true);
      respond(true, { enabled: true });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "tts.disable": async ({ respond }) => {
    try {
      const cfg = loadConfig();
      const config = resolveTtsConfig(cfg);
      const prefsPath = resolveTtsPrefsPath(config);
      setTtsEnabled(prefsPath, false);
      respond(true, { enabled: false });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "tts.convert": async ({ params, respond }) => {
    const text = typeof params.text === "string" ? params.text.trim() : "";
    if (!text) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "tts.convert requires text"));
      return;
    }
    try {
      const cfg = loadConfig();
      const channel = typeof params.channel === "string" ? params.channel.trim() : undefined;
      const result = await textToSpeech({ text, cfg, channel });
      if (result.success && result.audioPath) {
        respond(true, {
          audioPath: result.audioPath,
          provider: result.provider,
          outputFormat: result.outputFormat,
          voiceCompatible: result.voiceCompatible,
        });
        return;
      }
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, result.error ?? "TTS conversion failed"));
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "tts.setProvider": async ({ params, respond }) => {
    const provider = normalizeSpeechProviderId(typeof params.provider === "string" ? params.provider.trim() : "");
    const cfg = loadConfig();
    if (!provider || !getSpeechProvider(provider, cfg)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Invalid provider. Use a registered TTS provider id such as openai, elevenlabs, or microsoft.",
        ),
      );
      return;
    }
    try {
      // Choosing a provider puts it first in the Spoken replies list, unless it is kept out of it.
      const placed = await placeSpeechProviderFirst(provider, cfg);
      if (!placed.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, placed.reason));
        return;
      }
      respond(true, { provider });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "tts.providers": async ({ respond }) => {
    try {
      const cfg = loadConfig();
      const config = resolveTtsConfig(cfg);
      respond(true, {
        providers: listSpeechProviders(cfg).map((provider) => ({
          id: provider.id,
          name: provider.label,
          configured: isTtsProviderConfigured(config, provider.id, cfg),
          models:
            provider.id === "openai" && provider.models == null ? openaiTtsModels() : [...(provider.models ?? [])],
          voices:
            provider.id === "openai" && provider.voices == null ? openaiTtsVoices() : [...(provider.voices ?? [])],
        })),
        active: getTtsProvider(cfg),
      });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
};
